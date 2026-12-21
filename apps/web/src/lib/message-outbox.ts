/**
 * Web 端消息 outbox
 *
 * 断线时发送的消息不能凭空消失。这里维护一个按会话划分的待发送队列：
 *
 * 1. `sendMessage` 先把消息写进 outbox（sessionStorage，刷新后仍在）；
 * 2. 连接可用时立刻发送，并把本地状态标为 `queued`；
 * 3. Relay 回 `MSG_ACCEPTED` 后改 `accepted`，并记下服务端 `seq`；
 * 4. 对端回 `MSG_DELIVERY_RECEIPT` 后改 `delivered`；
 * 5. 重连时 `flushOutbox` 按顺序重发仍为 `queued` 的条目——幂等键保证服务端
 *    只会落库一次，重发不会产生重复消息。
 *
 * 只存文本消息。文件消息的恢复走 `upload-resume-store`（重传整个文件，而不是
 * 重放一条消息）。
 */
import type { MessageDeliveryState } from '@remotebridge/shared';
import { logger } from './logger';

const STORAGE_KEY = 'rb-message-outbox';
/** 未确认的消息保留 24 小时：再久就没有重发意义（会话可能已吊销） */
export const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;
/** 单个会话最多保留的待发条目，防止离线期间无限增长 */
export const MAX_OUTBOX_ENTRIES = 100;

export interface OutboxEntry {
  /** 幂等键，同时作为本地消息 id */
  id: string;
  sessionId: string;
  content: string;
  /** 首次发送时间（毫秒）；重发时不变，接收端据此展示原始时刻 */
  createdAt: number;
  state: MessageDeliveryState;
  /** 服务端分配的会话序号（收到 MSG_ACCEPTED 后写入） */
  seq?: number;
  /** 已重发次数；超过上限标记 failed，避免无限重试 */
  attempts: number;
  lastAttemptAt?: number;
}

/** 重发上限：指数退避期间累计 5 次仍失败视为不可达 */
export const MAX_SEND_ATTEMPTS = 5;

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isOutboxEntry(value: unknown): value is OutboxEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.sessionId === 'string' &&
    typeof v.content === 'string' &&
    typeof v.createdAt === 'number' &&
    typeof v.state === 'string' &&
    typeof v.attempts === 'number'
  );
}

function readAll(): OutboxEntry[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isOutboxEntry);
  } catch {
    return [];
  }
}

function writeAll(entries: OutboxEntry[]): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (entries.length === 0) {
      storage.removeItem(STORAGE_KEY);
      return;
    }
    storage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // 配额/隐私模式失败不影响本次发送
  }
}

function pruneExpired(entries: OutboxEntry[], now: number): OutboxEntry[] {
  // 已终态（delivered/failed）的条目只用于展示，超过 TTL 即清理
  return entries.filter((entry) => now - entry.createdAt <= OUTBOX_TTL_MS);
}

/** 写入一条待发送消息；同 id 覆盖（重试时更新状态而非新增） */
export function putOutboxEntry(entry: OutboxEntry): void {
  const now = Date.now();
  const entries = pruneExpired(readAll(), now).filter((e) => e.id !== entry.id);
  entries.push(entry);
  // 超限时优先丢弃已终态的旧条目，其次丢最旧的
  while (entries.length > MAX_OUTBOX_ENTRIES) {
    const terminalIndex = entries.findIndex(
      (e) => e.state === 'delivered' || e.state === 'failed',
    );
    entries.splice(terminalIndex >= 0 ? terminalIndex : 0, 1);
  }
  writeAll(entries);
}

export function getOutboxEntry(id: string): OutboxEntry | null {
  return readAll().find((entry) => entry.id === id) ?? null;
}

export function listOutboxEntries(sessionId: string): OutboxEntry[] {
  return pruneExpired(readAll(), Date.now())
    .filter((entry) => entry.sessionId === sessionId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** 仍需要重发的条目：queued（从未确认）或重发次数未超限的 accepted */
export function listPendingOutboxEntries(sessionId: string): OutboxEntry[] {
  return listOutboxEntries(sessionId).filter(
    (entry) => entry.state === 'queued' && entry.attempts < MAX_SEND_ATTEMPTS,
  );
}

/**
 * 需要补投给 Host 的条目。
 *
 * `accepted` 只说明 Relay 已落库，并不代表 Host 收到了：Host 离线时 Relay
 * 照样回 `MSG_ACCEPTED`，随后 `relayMessage` 才因房间为空失败（发送端只会
 * 收到一条 `PEER_OFFLINE`）。这类消息在 Host 重新上线后必须再投一次，
 * 否则它会永远停在「已保存」。重发是安全的——Relay 按幂等键命中已有行，
 * 不产生重复记录。
 */
export function listUndeliveredOutboxEntries(sessionId: string): OutboxEntry[] {
  return listOutboxEntries(sessionId).filter(
    (entry) =>
      (entry.state === 'queued' || entry.state === 'accepted') &&
      entry.attempts < MAX_SEND_ATTEMPTS,
  );
}

export function updateOutboxEntry(
  id: string,
  updates: Partial<Pick<OutboxEntry, 'state' | 'seq' | 'attempts' | 'lastAttemptAt'>>,
): OutboxEntry | null {
  const entries = readAll();
  const index = entries.findIndex((entry) => entry.id === id);
  if (index < 0) return null;
  entries[index] = { ...entries[index], ...updates };
  writeAll(entries);
  return entries[index];
}

/**
 * 记录一次重发尝试；返回是否仍可继续重试。
 *
 * 只累计次数、不改状态：`accepted` 的补投同样要计次，否则 Host 反复掉线时
 * 会无限重发；把它降级成 `queued` 又会让 UI 回退到「待发送」，与实际不符。
 */
export function noteSendAttempt(id: string, now: number = Date.now()): boolean {
  const entry = getOutboxEntry(id);
  if (!entry) return false;
  const attempts = entry.attempts + 1;
  if (attempts >= MAX_SEND_ATTEMPTS) {
    updateOutboxEntry(id, { attempts, lastAttemptAt: now, state: 'failed' });
    return false;
  }
  updateOutboxEntry(id, { attempts, lastAttemptAt: now });
  return true;
}

export function removeOutboxEntry(id: string): void {
  writeAll(readAll().filter((entry) => entry.id !== id));
}

export function clearOutbox(sessionId?: string): void {
  if (!sessionId) {
    writeAll([]);
    return;
  }
  writeAll(readAll().filter((entry) => entry.sessionId !== sessionId));
}

/**
 * 计算下一次重发延迟（指数退避，上限 30 秒）。
 *
 * 首次重连立即重发，之后按 attempts 退避，避免服务端不可用时刷屏。
 */
export function nextRetryDelayMs(attempts: number): number {
  if (attempts <= 0) return 0;
  return Math.min(30_000, 1000 * 2 ** (attempts - 1));
}

/** 供测试与诊断：当前存储的条目数 */
export function outboxSizeForTests(): number {
  return readAll().length;
}

/** 测试用：清空并恢复默认存储 */
export function resetOutboxForTests(): void {
  try {
    getStorage()?.removeItem(STORAGE_KEY);
  } catch {
    logger.info('清理 outbox 测试存储失败');
  }
}
