/**
 * 跨实例 Host 归属表（M8）。
 *
 * 多实例部署时，某个 Host 的 WS 连接只落在其中一个实例上。代理下载/预览、
 * 上传分块转发等操作都需要知道「这个 Host 现在在哪个实例」，否则只能靠
 * 「本地找不到就当成离线」误报，或者静默丢弃二进制帧。
 *
 * 设计取舍：
 * - 这里只记录归属，不转发文件内容。二进制帧仍然只走本地 socket
 *   （见 ws/relay.ts 的 relayBinaryToHost），避免把文件字节复制进 Redis。
 * - 总线未启用（单实例）时全部为本地命中，行为与之前完全一致。
 * - 归属表是缓存性质：条目带 TTL，Host 断开时删除。查询失败或过期时
 *   返回「未知归属」，调用方按不可达处理并给出明确错误码，不静默失败。
 */

import { CLUSTER_INSTANCE_ID } from './cluster-bus';
import { logger } from '../utils/logger';

/** 归属条目的存活时间；Host 心跳远快于该值，超时即视为陈旧。 */
export const HOST_OWNER_TTL_MS = 90_000;

/** Redis 键前缀；按 hostId 存实例 ID。 */
const KEY_PREFIX = 'rb:host-owner:';

export interface HostOwnerRecord {
  hostId: string;
  instanceId: string;
  /** 记录写入时间（epoch ms） */
  updatedAt: number;
}

/**
 * 归属存储的最小接口。默认实现用 Redis；单实例模式用内存实现，
 * 测试可注入自己的实现。
 */
export interface HostOwnerStore {
  readonly enabled: boolean;
  set(hostId: string, instanceId: string, ttlMs: number): Promise<void> | void;
  get(hostId: string): Promise<HostOwnerRecord | null> | HostOwnerRecord | null;
  delete(hostId: string): Promise<void> | void;
  /**
   * 仅当当前归属仍属于 instanceId 时才删除（compare-and-delete）。
   * 防止旧实例退出时把新实例刚写入的归属删掉。
   */
  deleteIfOwner?(hostId: string, instanceId: string): Promise<boolean> | boolean;
  close(): Promise<void> | void;
}

/** 单实例实现：只记录本进程的 Host。 */
export class LocalHostOwnerStore implements HostOwnerStore {
  readonly enabled = false;
  private readonly owners = new Map<string, HostOwnerRecord>();

  set(hostId: string, instanceId: string): void {
    this.owners.set(hostId, { hostId, instanceId, updatedAt: Date.now() });
  }

  get(hostId: string): HostOwnerRecord | null {
    return this.owners.get(hostId) ?? null;
  }

  delete(hostId: string): void {
    this.owners.delete(hostId);
  }

  deleteIfOwner(hostId: string, instanceId: string): boolean {
    const current = this.owners.get(hostId);
    if (!current || current.instanceId !== instanceId) return false;
    this.owners.delete(hostId);
    return true;
  }

  close(): void {
    this.owners.clear();
  }
}

/** Redis 命令子集；测试可注入同形状的假客户端。 */
interface RedisOwnerClient {
  set(key: string, value: string, ...args: unknown[]): Promise<unknown> | unknown;
  get(key: string): Promise<string | null> | string | null;
  del(key: string): Promise<number> | number;
  eval?(script: string, numKeys: number, ...args: unknown[]): Promise<unknown> | unknown;
  disconnect(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

const DELETE_IF_OWNER_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, rec = pcall(cjson.decode, raw)
if not ok or type(rec) ~= 'table' or rec.instanceId ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
`;

function defaultCreateRedisClient(url: string): RedisOwnerClient {
  const RedisModule = require('ioredis');
  const RedisCtor = RedisModule.default ?? RedisModule;
  return new RedisCtor(url);
}

export class RedisHostOwnerStore implements HostOwnerStore {
  readonly enabled = true;
  private readonly client: RedisOwnerClient;

  constructor(url: string, createClient: (url: string) => RedisOwnerClient = defaultCreateRedisClient) {
    this.client = createClient(url);
    this.client.on('error', (err: unknown) => logger.warn({ err }, 'Host 归属表 Redis 连接错误'));
  }

  async set(hostId: string, instanceId: string, ttlMs: number): Promise<void> {
    const record: HostOwnerRecord = { hostId, instanceId, updatedAt: Date.now() };
    // PX 以毫秒设置过期；条目过期后 get 返回 null，调用方按未知归属处理
    await this.client.set(KEY_PREFIX + hostId, JSON.stringify(record), 'PX', ttlMs);
  }

  async get(hostId: string): Promise<HostOwnerRecord | null> {
    const raw = await this.client.get(KEY_PREFIX + hostId);
    if (typeof raw !== 'string' || !raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as HostOwnerRecord).hostId !== 'string' ||
        typeof (parsed as HostOwnerRecord).instanceId !== 'string'
      ) {
        return null;
      }
      return parsed as HostOwnerRecord;
    } catch {
      return null;
    }
  }

  async delete(hostId: string): Promise<void> {
    await this.client.del(KEY_PREFIX + hostId);
  }

  async deleteIfOwner(hostId: string, instanceId: string): Promise<boolean> {
    if (typeof this.client.eval === 'function') {
      const result = await this.client.eval(DELETE_IF_OWNER_LUA, 1, KEY_PREFIX + hostId, instanceId);
      return Number(result) > 0;
    }
    // 极简测试替身未实现 EVAL：退化为先读后删（真实 ioredis 始终有 eval）
    const current = await this.get(hostId);
    if (!current || current.instanceId !== instanceId) return false;
    return Number(await this.client.del(KEY_PREFIX + hostId)) > 0;
  }

  async close(): Promise<void> {
    try {
      this.client.disconnect();
    } catch {
      // ignore
    }
  }
}

let activeStore: HostOwnerStore = new LocalHostOwnerStore();
/** 本进程持有的 Host 集合；查询时优先命中，避免一次 Redis 往返。 */
const localHosts = new Set<string>();

/** 按环境初始化归属表：未设置 RB_REDIS_URL 时保持本地实现。 */
export function initHostOwnerStore(env: NodeJS.ProcessEnv = process.env): HostOwnerStore {
  const url = env.RB_REDIS_URL?.trim();
  if (!url) {
    activeStore = new LocalHostOwnerStore();
    return activeStore;
  }
  activeStore = new RedisHostOwnerStore(url);
  logger.info('Host 归属表已启用 (Redis)');
  return activeStore;
}

export async function closeHostOwnerStore(): Promise<void> {
  const store = activeStore;
  activeStore = new LocalHostOwnerStore();
  localHosts.clear();
  await store.close();
}

export function getHostOwnerStore(): HostOwnerStore {
  return activeStore;
}

export function setHostOwnerStoreForTests(store: HostOwnerStore): void {
  activeStore = store;
}

/** 记录 Host 归属到本实例。Host 注册 WS 后调用。 */
export async function claimHostOwner(hostId: string, ttlMs = HOST_OWNER_TTL_MS): Promise<void> {
  localHosts.add(hostId);
  try {
    await activeStore.set(hostId, CLUSTER_INSTANCE_ID, ttlMs);
  } catch (err) {
    // 归属表写入失败不应阻断 Host 上线：退化为「未知归属」
    logger.warn({ err, hostId }, '写入 Host 归属失败');
  }
}

/** 清除 Host 归属。Host 断开时调用；只删除仍属于本实例的条目。 */
export async function releaseHostOwner(hostId: string): Promise<void> {
  localHosts.delete(hostId);
  try {
    if (typeof activeStore.deleteIfOwner === 'function') {
      await activeStore.deleteIfOwner(hostId, CLUSTER_INSTANCE_ID);
    } else {
      await activeStore.delete(hostId);
    }
  } catch (err) {
    logger.warn({ err, hostId }, '清除 Host 归属失败');
  }
}

export function isHostLocal(hostId: string): boolean {
  return localHosts.has(hostId);
}

/**
 * 查询 Host 归属实例。
 * - 返回本实例 ID：可直接用本地 socket
 * - 返回其他实例 ID：调用方应返回「Host 在另一实例」的明确错误
 * - 返回 null：未知归属（条目过期或 Redis 不可用）
 */
export async function lookupHostOwner(hostId: string): Promise<string | null> {
  if (localHosts.has(hostId)) return CLUSTER_INSTANCE_ID;
  try {
    const record = await activeStore.get(hostId);
    return record?.instanceId ?? null;
  } catch (err) {
    logger.warn({ err, hostId }, '查询 Host 归属失败');
    return null;
  }
}

/** 判断归属是否指向本实例。 */
export function isLocalInstance(instanceId: string | null): boolean {
  return instanceId === CLUSTER_INSTANCE_ID;
}

/** 供测试重置本地 Host 集合。 */
export function resetLocalHostsForTests(): void {
  localHosts.clear();
}
