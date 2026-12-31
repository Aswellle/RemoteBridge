/**
 * RTC 信令 Broker（session-scoped）
 *
 * 只转发 Host ↔ Client 的 offer/answer/candidate 控制消息，不承载文件数据。
 * 路由目标完全由已认证连接的 ConnectionMeta 推导，不信任 payload 中的 hostId；
 * 信令不落库、不写普通访问日志，日志只记录 kind/方向/拒绝原因与会话哈希。
 */
import { createHash, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  WSMessageType,
  type RtcSignalPayload,
} from '@remotebridge/shared';
import { sendWSMessage } from './relay';
import { publishClusterDeliver } from '../cluster/cluster-bus';
import { recordSignaling } from '../rtc/metrics';
import {
  getClientHost,
  getClientSocket,
  getConnMeta,
  getHostSocket,
  type ConnectionMeta,
} from './connection-registry';
import { isSessionRevoked } from '../db/client';
import { MessageTokenBucket } from './message-rate-limit';
import { logger } from '../utils/logger';
import { getRolloutOptions, resolveRollout } from '../rtc/rollout';

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** 默认关闭：未部署信令/ICE 服务时不改变现有行为。 */
export const RTC_SIGNALING_ENABLED =
  process.env.RTC_SIGNALING_ENABLED === 'true' ||
  process.env.RTC_SIGNALING_ENABLED === '1';
export const RTC_SIGNAL_RATE_PER_MIN = positiveInt(process.env.RTC_SIGNAL_RATE_PER_MIN, 120);
export const RTC_SIGNAL_BURST = positiveInt(process.env.RTC_SIGNAL_BURST, 30);
export const RTC_SIGNAL_MAX_CANDIDATES_PER_SESSION = positiveInt(
  process.env.RTC_SIGNAL_MAX_CANDIDATES_PER_SESSION,
  64,
);

const SEEN_TTL_MS = 60_000;
const SEEN_MAX_ENTRIES = 2048;
const CANDIDATE_WINDOW_MS = 60_000;
const RTC_SIGNAL_MAX_CANDIDATE_SESSIONS = 256;

/**
 * 信令层灰度门禁：与 /network/ice-config 使用同一身份分桶
 * (`${role}:${identity}`)，服务端作为权威开关，即使客户端拿不到
 * ICE 配置或忽略 p2pEnabled，也不能绕过 kill switch / rollout。
 */
export function isRtcRolloutEnabled(
  role: 'host' | 'client',
  identity: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveRollout(`${role}:${identity}`, getRolloutOptions(env)).enabled;
}

interface SignalingState {
  bucket: MessageTokenBucket;
  /** signalId -> 过期时间；短窗口去重，避免同一信令重复转发 */
  seen: Map<string, number>;
  /** sessionId -> 本窗口 candidate 计数 */
  candidates: Map<string, { count: number; windowStart: number }>;
}

const states = new WeakMap<object, SignalingState>();

function getState(socket: object): SignalingState {
  let state = states.get(socket);
  if (!state) {
    state = {
      bucket: new MessageTokenBucket(RTC_SIGNAL_BURST, RTC_SIGNAL_RATE_PER_MIN),
      seen: new Map(),
      candidates: new Map(),
    };
    states.set(socket, state);
  }
  return state;
}

function pruneSeen(state: SignalingState, now: number): void {
  for (const [signalId, expiresAt] of state.seen) {
    if (expiresAt <= now) state.seen.delete(signalId);
  }
  if (state.seen.size > SEEN_MAX_ENTRIES) {
    // 洪泛下的兜底：清空去重窗口比无界增长更安全
    state.seen.clear();
  }
}

function takeCandidateSlot(state: SignalingState, sessionId: string, now: number): boolean {
  const existing = state.candidates.get(sessionId);
  if (!existing || now - existing.windowStart >= CANDIDATE_WINDOW_MS) {
    // 单连接可能参与多个会话：清理过期窗口，仍超上限时淘汰最旧条目，
    // 防止 candidates Map 随会话数无界增长。
    if (!existing && state.candidates.size >= RTC_SIGNAL_MAX_CANDIDATE_SESSIONS) {
      for (const [sid, rec] of state.candidates) {
        if (now - rec.windowStart >= CANDIDATE_WINDOW_MS) state.candidates.delete(sid);
      }
      while (state.candidates.size >= RTC_SIGNAL_MAX_CANDIDATE_SESSIONS) {
        const oldest = state.candidates.keys().next().value;
        if (oldest === undefined) break;
        state.candidates.delete(oldest);
      }
    }
    state.candidates.set(sessionId, { count: 1, windowStart: now });
    return true;
  }
  if (existing.count >= RTC_SIGNAL_MAX_CANDIDATES_PER_SESSION) {
    return false;
  }
  existing.count += 1;
  return true;
}

function sessionTag(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

function reject(
  socket: WebSocket,
  meta: ConnectionMeta,
  kind: string,
  code: string,
  reason: string,
  sessionId?: string,
): void {
  recordSignaling('rejected', code);
  sendWSMessage(socket, {
    type: WSMessageType.ERROR,
    payload: { code, message: 'RTC 信令被拒绝' },
    timestamp: Date.now(),
  });
  logger.warn(
    {
      signalKind: kind,
      direction: meta.type === 'client' ? 'client->host' : 'host->client',
      session: sessionId ? sessionTag(sessionId) : undefined,
      code,
      reason,
    },
    'RTC 信令被拒绝',
  );
}

/**
 * 处理一条已通过 schema 校验的 RTC_SIGNAL。
 * 只做路由与配额检查，不解析 SDP/candidate 内容，也不持久化。
 */
export function handleRtcSignal(
  socket: WebSocket,
  meta: ConnectionMeta,
  payload: RtcSignalPayload,
): void {
  if (!RTC_SIGNALING_ENABLED) {
    reject(socket, meta, payload.kind, 'RTC_DISABLED', 'signaling disabled', payload.sessionId);
    return;
  }

  if (!isRtcRolloutEnabled(meta.type === 'host' ? 'host' : 'client', meta.id)) {
    reject(socket, meta, payload.kind, 'RTC_DISABLED', 'rollout disabled', payload.sessionId);
    return;
  }

  const now = Date.now();
  const state = getState(socket);
  if (!state.bucket.take(now)) {
    reject(socket, meta, payload.kind, 'RTC_RATE_LIMITED', 'rate limited', payload.sessionId);
    return;
  }

  pruneSeen(state, now);
  if (state.seen.has(payload.signalId)) {
    // 重复的 signalId 静默丢弃（幂等）
    logger.debug(
      { signalKind: payload.kind, session: sessionTag(payload.sessionId) },
      'RTC 信令重复，已忽略',
    );
    return;
  }

  if (meta.type === 'client') {
    const sessionId = meta.sessionId;
    if (!sessionId || payload.sessionId !== sessionId) {
      reject(socket, meta, payload.kind, 'RTC_SESSION_MISMATCH', 'session binding mismatch', payload.sessionId);
      return;
    }
    if (isSessionRevoked(sessionId)) {
      reject(socket, meta, payload.kind, 'RTC_SESSION_REVOKED', 'session revoked', sessionId);
      return;
    }

    const hostId = meta.hostId || getClientHost(meta.id);
    if (!hostId) {
      reject(socket, meta, payload.kind, 'RTC_TARGET_UNAVAILABLE', 'host offline', sessionId);
      return;
    }
    if (payload.kind === 'ice-candidate' && !takeCandidateSlot(state, sessionId, now)) {
      reject(socket, meta, payload.kind, 'RTC_CANDIDATE_LIMIT', 'candidate limit', sessionId);
      return;
    }

    // Client → Host：目标由连接元数据推导；clientId 由 Relay 注入，覆盖 payload 自报值
    const forwarded = {
      type: WSMessageType.RTC_SIGNAL,
      payload: { ...payload, sessionId, clientId: meta.id },
      sessionId,
      timestamp: now,
    };
    const hostWs = getHostSocket(hostId);
    if (hostWs && hostWs.readyState === WebSocket.OPEN) {
      sendWSMessage(hostWs, forwarded);
    } else if (!publishClusterDeliver({
      target: { kind: 'host', hostId },
      sessionId,
      message: { id: randomUUID(), ...forwarded },
    })) {
      reject(socket, meta, payload.kind, 'RTC_TARGET_UNAVAILABLE', 'host offline', sessionId);
      return;
    }
    state.seen.set(payload.signalId, now + SEEN_TTL_MS);
    recordSignaling('forwarded');
    logger.debug(
      {
        signalKind: payload.kind,
        direction: 'client->host',
        session: sessionTag(sessionId),
        sdpBytes: payload.description?.sdp.length,
        candidateBytes: payload.candidate?.candidate.length,
      },
      'RTC 信令已转发',
    );
    return;
  }

  // Host → Client：必须显式指定同 Host 同 session 的 clientId
  const clientId = payload.clientId;
  if (!clientId) {
    reject(socket, meta, payload.kind, 'RTC_TARGET_REQUIRED', 'missing clientId', payload.sessionId);
    return;
  }

  const sessionId = payload.sessionId;
  if (isSessionRevoked(sessionId)) {
    reject(socket, meta, payload.kind, 'RTC_SESSION_REVOKED', 'session revoked', sessionId);
    return;
  }

  const clientWs = getClientSocket(clientId);
  const clientMeta = clientWs ? getConnMeta(clientWs) : undefined;
  if (clientWs) {
    if (
      clientWs.readyState !== WebSocket.OPEN ||
      !clientMeta ||
      clientMeta.type !== 'client' ||
      clientMeta.hostId !== meta.id ||
      clientMeta.sessionId !== sessionId
    ) {
      // 统一返回 target unavailable，不泄露其他 Host/Client 是否存在
      reject(socket, meta, payload.kind, 'RTC_TARGET_UNAVAILABLE', 'target unavailable', sessionId);
      return;
    }
  }
  if (payload.kind === 'ice-candidate' && !takeCandidateSlot(state, sessionId, now)) {
    reject(socket, meta, payload.kind, 'RTC_CANDIDATE_LIMIT', 'candidate limit', sessionId);
    return;
  }

  const forwarded = {
    type: WSMessageType.RTC_SIGNAL,
    payload: { ...payload, sessionId, clientId },
    sessionId,
    timestamp: now,
  };
  if (clientWs) {
    sendWSMessage(clientWs, forwarded);
  } else if (!publishClusterDeliver({
    target: { kind: 'client', clientId },
    hostId: meta.id,
    sessionId,
    message: { id: randomUUID(), ...forwarded },
  })) {
    // 本地无连接且集群总线未启用：拒绝
    reject(socket, meta, payload.kind, 'RTC_TARGET_UNAVAILABLE', 'target unavailable', sessionId);
    return;
  }
  state.seen.set(payload.signalId, now + SEEN_TTL_MS);
  recordSignaling('forwarded');
  logger.debug(
    {
      signalKind: payload.kind,
      direction: 'host->client',
      session: sessionTag(sessionId),
      sdpBytes: payload.description?.sdp.length,
      candidateBytes: payload.candidate?.candidate.length,
    },
    'RTC 信令已转发',
  );
}
