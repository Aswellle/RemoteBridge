/**
 * 消息 outbox：先持久化，再投递。
 *
 * 阶段 6 之前，`MSG_TEXT` 的落库是 fire-and-forget，中继路径不等待写库结果：
 * 一旦进程在写库前退出，消息已经送到对端却不在历史里，重连后拉不到。
 * 这里把顺序反过来——
 *
 * 1. 用事务写库并分配会话内单调 `seq`（同一 `idempotencyKey` 重复写入直接复用原行）；
 * 2. 写库成功后才交给 `relayMessage` 投递；
 * 3. 给发送端回 `MSG_ACCEPTED`（带 `seq`），发送端据此把本地状态从 queued 改成 accepted。
 *
 * 单实例内 better-sqlite3 是同步 API，事务内 `MAX(seq)+1` 不会与其他写入交错；
 * 多实例部署下同一会话的消息只会由一个实例接收（房间状态在内存，ADR-005），
 * 因此序号仍单调。
 */
import { sqlite } from '../db/client';
import { logger } from '../utils/logger';

export interface OutboxInsertInput {
  id: string;
  sessionId: string;
  direction: 'host_to_client' | 'client_to_host';
  content: string;
  type?: 'text' | 'system' | 'notification' | 'file';
  /** 发送端幂等键；为空时退化为按 id 去重 */
  idempotencyKey?: string;
  createdAtSec?: number;
}

export interface OutboxRecord {
  id: string;
  seq: number;
  acceptedAt: number;
  /** true 表示本次调用确实写入了新行；false 表示命中已有记录（重复发送） */
  inserted: boolean;
}

/**
 * 写入一条消息并返回其会话内序号。
 *
 * 幂等键重复时返回已有行的 `seq`，不产生新行——发送端重连重试因此安全。
 */
export function insertMessageRecord(input: OutboxInsertInput): OutboxRecord {
  const nowMs = Date.now();
  const createdAt = input.createdAtSec ?? Math.floor(nowMs / 1000);
  const type = input.type ?? 'text';

  const tx = sqlite.transaction((): OutboxRecord => {
    // 幂等命中：直接复用已有行，不分配新序号
    if (input.idempotencyKey) {
      const existing = sqlite.prepare(
        'SELECT id, seq, accepted_at FROM messages WHERE session_id = ? AND idempotency_key = ?'
      ).get(input.sessionId, input.idempotencyKey) as
        | { id: string; seq: number | null; accepted_at: number | null }
        | undefined;
      if (existing) {
        return {
          id: existing.id,
          seq: existing.seq ?? 0,
          acceptedAt: existing.accepted_at ?? nowMs,
          inserted: false,
        };
      }
    } else {
      // 无幂等键时按主键去重（relay 注入的 messageId 本身稳定）
      const existing = sqlite.prepare(
        'SELECT id, seq, accepted_at FROM messages WHERE id = ?'
      ).get(input.id) as
        | { id: string; seq: number | null; accepted_at: number | null }
        | undefined;
      if (existing) {
        return {
          id: existing.id,
          seq: existing.seq ?? 0,
          acceptedAt: existing.accepted_at ?? nowMs,
          inserted: false,
        };
      }
    }

    const row = sqlite.prepare(
      'SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages WHERE session_id = ?'
    ).get(input.sessionId) as { maxSeq: number };
    const seq = (row?.maxSeq ?? 0) + 1;

    sqlite.prepare(
      'INSERT INTO messages (id, session_id, direction, content, type, created_at, seq, idempotency_key, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      input.id,
      input.sessionId,
      input.direction,
      input.content,
      type,
      createdAt,
      seq,
      input.idempotencyKey ?? null,
      nowMs,
    );

    return { id: input.id, seq, acceptedAt: nowMs, inserted: true };
  });

  try {
    return tx();
  } catch (err) {
    // 唯一索引冲突（并发重复写）按“已存在”处理，读回原行
    logger.warn({ err }, '消息 outbox 写入冲突，回读已有记录');
    const existing = sqlite.prepare(
      input.idempotencyKey
        ? 'SELECT id, seq, accepted_at FROM messages WHERE session_id = ? AND idempotency_key = ?'
        : 'SELECT id, seq, accepted_at FROM messages WHERE id = ?'
    ).get(
      ...(input.idempotencyKey
        ? [input.sessionId, input.idempotencyKey]
        : [input.id]),
    ) as { id: string; seq: number | null; accepted_at: number | null } | undefined;
    if (!existing) throw err;
    return {
      id: existing.id,
      seq: existing.seq ?? 0,
      acceptedAt: existing.accepted_at ?? nowMs,
      inserted: false,
    };
  }
}

/** 标记消息已读（客户端打开会话时调用）；返回受影响行数 */
export function markSessionMessagesRead(sessionId: string, nowMs: number = Date.now()): number {
  const result = sqlite.prepare(
    'UPDATE messages SET read_at = ? WHERE session_id = ? AND read_at IS NULL AND direction = ?'
  ).run(Math.floor(nowMs / 1000), sessionId, 'host_to_client');
  return result.changes;
}

/** 会话内当前最大序号，作为接收端的 cursor 起点 */
export function getSessionMessageCursor(sessionId: string): number {
  const row = sqlite.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages WHERE session_id = ?'
  ).get(sessionId) as { maxSeq: number } | undefined;
  return row?.maxSeq ?? 0;
}
