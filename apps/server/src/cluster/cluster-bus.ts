/**
 * 跨实例控制面消息总线（M8）
 *
 * 单实例部署（未设置 RB_REDIS_URL）时不启用，行为与之前完全一致。
 * 设置 RB_REDIS_URL 后通过 Redis Pub/Sub 在实例之间转发控制面消息：
 * RTC 信令、控制消息与 session revoke 广播。二进制文件块不经过总线
 * （上传二进制帧仍要求同一 Host/Client 会话的 WS 连接落在同一实例 / sticky）。
 */
import { randomUUID } from 'node:crypto';
import type { WSMessage } from '@remotebridge/shared';
import { logger } from '../utils/logger';

export type ClusterTarget =
  | { kind: 'host'; hostId: string }
  | { kind: 'client'; clientId: string };

export interface ClusterDeliverEnvelope {
  kind: 'deliver';
  target: ClusterTarget;
  /** client 目标所属 Host（接收实例复核归属） */
  hostId?: string;
  /** client 目标绑定的 session（接收实例复核归属） */
  sessionId?: string;
  message: WSMessage;
}

export interface ClusterSessionRevokeEnvelope {
  kind: 'session-revoke';
  sessionId: string;
}

export type ClusterEnvelope = ClusterDeliverEnvelope | ClusterSessionRevokeEnvelope;

export interface ClusterWireMessage {
  origin: string;
  envelope: ClusterEnvelope;
}

export interface ClusterBus {
  readonly enabled: boolean;
  publish(wire: ClusterWireMessage): void;
  subscribe(listener: (wire: ClusterWireMessage) => void): () => void;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 解析并校验总线上的 JSON 消息；畸形输入返回 null（fail closed）。 */
export function parseClusterWireMessage(raw: string): ClusterWireMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.origin !== 'string' || !parsed.origin) return null;
  const envelope = parsed.envelope;
  if (!isRecord(envelope) || typeof envelope.kind !== 'string') return null;

  if (envelope.kind === 'session-revoke') {
    if (typeof envelope.sessionId !== 'string' || !envelope.sessionId) return null;
    return {
      origin: parsed.origin,
      envelope: { kind: 'session-revoke', sessionId: envelope.sessionId },
    };
  }

  if (envelope.kind !== 'deliver') return null;
  const target = envelope.target;
  if (!isRecord(target)) return null;
  let parsedTarget: ClusterTarget;
  if (target.kind === 'host' && typeof target.hostId === 'string' && target.hostId) {
    parsedTarget = { kind: 'host', hostId: target.hostId };
  } else if (target.kind === 'client' && typeof target.clientId === 'string' && target.clientId) {
    parsedTarget = { kind: 'client', clientId: target.clientId };
  } else {
    return null;
  }

  const message = envelope.message;
  if (!isRecord(message) || typeof message.type !== 'string' || typeof message.timestamp !== 'number') {
    return null;
  }
  if (envelope.hostId !== undefined && typeof envelope.hostId !== 'string') return null;
  if (envelope.sessionId !== undefined && typeof envelope.sessionId !== 'string') return null;

  return {
    origin: parsed.origin,
    envelope: {
      kind: 'deliver',
      target: parsedTarget,
      hostId: envelope.hostId as string | undefined,
      sessionId: envelope.sessionId as string | undefined,
      message: message as unknown as WSMessage,
    },
  };
}

export class NullClusterBus implements ClusterBus {
  readonly enabled = false;
  publish(): void {
    // 单实例模式：不发送跨实例消息
  }
  subscribe(): () => void {
    return () => {};
  }
  async close(): Promise<void> {
    // nothing to close
  }
}

/** 内存总线：用于测试中模拟两个实例共享同一 Pub/Sub。 */
export class InMemoryClusterBus implements ClusterBus {
  readonly enabled = true;
  private readonly listeners = new Set<(wire: ClusterWireMessage) => void>();

  publish(wire: ClusterWireMessage): void {
    const copy = [...this.listeners];
    queueMicrotask(() => {
      for (const listener of copy) listener(wire);
    });
  }

  subscribe(listener: (wire: ClusterWireMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

interface RedisClientLike {
  publish(channel: string, message: string): Promise<number> | number;
  subscribe(channel: string): Promise<unknown> | unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  disconnect(): void;
}

export interface RedisClusterBusOptions {
  url: string;
  channel?: string;
  /** 测试注入的客户端工厂；默认使用 ioredis */
  createClient?: (url: string) => RedisClientLike;
}

function defaultCreateRedisClient(url: string): RedisClientLike {
  const RedisModule = require('ioredis');
  const RedisCtor = RedisModule.default ?? RedisModule;
  return new RedisCtor(url);
}

/** Redis Pub/Sub 适配器：单频道广播 JSON 信封，订阅端丢弃自身 origin 的消息。 */
export class RedisClusterBus implements ClusterBus {
  readonly enabled = true;
  private readonly channel: string;
  private readonly pub: RedisClientLike;
  private readonly sub: RedisClientLike;
  private readonly listeners = new Set<(wire: ClusterWireMessage) => void>();
  private closed = false;

  constructor(options: RedisClusterBusOptions) {
    this.channel = options.channel?.trim() || 'rb:cluster';
    const createClient = options.createClient ?? defaultCreateRedisClient;
    this.pub = createClient(options.url);
    this.sub = createClient(options.url);
    this.pub.on('error', (err: unknown) => logger.warn({ err }, '集群总线 Redis 发布连接错误'));
    this.sub.on('error', (err: unknown) => logger.warn({ err }, '集群总线 Redis 订阅连接错误'));
    this.sub.on('message', (channel: string, raw: string) => {
      if (channel !== this.channel) return;
      const wire = parseClusterWireMessage(raw);
      if (!wire) {
        logger.warn('集群总线收到格式错误的消息，已丢弃');
        return;
      }
      for (const listener of this.listeners) listener(wire);
    });
    try {
      void Promise.resolve(this.sub.subscribe(this.channel)).catch((err: unknown) => {
        logger.warn({ err }, '集群总线订阅失败');
      });
    } catch (err) {
      logger.warn({ err }, '集群总线订阅失败');
    }
  }

  publish(wire: ClusterWireMessage): void {
    if (this.closed) return;
    try {
      void Promise.resolve(this.pub.publish(this.channel, JSON.stringify(wire))).catch((err: unknown) => {
        logger.warn({ err }, '集群总线发布失败');
      });
    } catch (err) {
      logger.warn({ err }, '集群总线发布失败');
    }
  }

  subscribe(listener: (wire: ClusterWireMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    try {
      this.sub.disconnect();
    } catch {
      // ignore
    }
    try {
      this.pub.disconnect();
    } catch {
      // ignore
    }
  }
}

/** 本实例标识：用于过滤自己发布的消息（Redis 会回送给自己订阅的连接）。 */
export const CLUSTER_INSTANCE_ID = process.env.RB_INSTANCE_ID?.trim() || randomUUID();

let activeBus: ClusterBus = new NullClusterBus();

export function getClusterBus(): ClusterBus {
  return activeBus;
}

/** 测试用：替换当前总线。 */
export function setClusterBusForTests(bus: ClusterBus): void {
  activeBus = bus;
}

export function resetClusterBusForTests(): void {
  activeBus = new NullClusterBus();
}

/**
 * 按环境变量初始化总线：未设置 RB_REDIS_URL 时保持单实例 NullClusterBus。
 * 仅加载 ioredis 当且仅当启用了跨实例模式。
 */
export async function initClusterBus(env: NodeJS.ProcessEnv = process.env): Promise<ClusterBus> {
  const url = env.RB_REDIS_URL?.trim();
  if (!url) {
    activeBus = new NullClusterBus();
    return activeBus;
  }
  const channel = env.RB_CLUSTER_CHANNEL?.trim() || 'rb:cluster';
  activeBus = new RedisClusterBus({ url, channel });
  logger.info({ channel }, '跨实例控制面消息总线已启用 (Redis Pub/Sub)');
  return activeBus;
}

export async function closeClusterBus(): Promise<void> {
  const bus = activeBus;
  activeBus = new NullClusterBus();
  await bus.close();
}

/** 向其他实例发布一条投递消息；总线未启用时返回 false。 */
export function publishClusterDeliver(params: Omit<ClusterDeliverEnvelope, 'kind'>): boolean {
  if (!activeBus.enabled) return false;
  activeBus.publish({
    origin: CLUSTER_INSTANCE_ID,
    envelope: { kind: 'deliver', ...params },
  });
  return true;
}

/** 向其他实例广播 session revoke；总线未启用时返回 false。 */
export function publishClusterSessionRevoke(sessionId: string): boolean {
  if (!activeBus.enabled) return false;
  activeBus.publish({
    origin: CLUSTER_INSTANCE_ID,
    envelope: { kind: 'session-revoke', sessionId },
  });
  return true;
}
