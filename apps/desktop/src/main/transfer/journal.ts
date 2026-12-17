/**
 * Host 传输 Journal（SQLite）
 *
 * 记录“哪些字节真正落盘并 fsync 过”，是唯一可跨进程/断电续传的恢复点：
 * - `receivedOffset`：已按序写入写入流的字节（内存态，进程崩溃即失效）
 * - `durableOffset`：已 fsync 且本表事务提交的字节（可用于续传）
 *
 * 设计取舍（见 docs/Upgrade_Docs/03 §7）：不为每个小 chunk 写库，调用方按
 * 4 MiB / 1–3 秒做一次检查点；过期清理只删除终态或超过 TTL 的记录。
 */
import type Database from 'better-sqlite3';
import { TransferState, type TransferDirection } from '@remotebridge/shared';
import { CREATE_TRANSFERS as CREATE_TRANSFERS_TABLE, CREATE_TRANSFERS_INDEXES } from '../db/schema';

export interface TransferJournalRecord {
  transferId: string;
  sessionId: string;
  ownerDeviceId: string;
  direction: TransferDirection;
  fileName: string;
  mimeType: string;
  totalSize: number;
  expectedSha256?: string | null;
  sourceFingerprint: string;
  tempPath?: string | null;
  finalPath?: string | null;
  state: TransferState;
  receivedOffset: number;
  durableOffset: number;
  nextExpectedSeq: number;
  lastAttemptId?: string | null;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  errorCode?: string | null;
}

export interface TransferJournalProgress {
  state?: TransferState;
  receivedOffset?: number;
  durableOffset?: number;
  nextExpectedSeq?: number;
  lastAttemptId?: string | null;
  finalPath?: string | null;
  errorCode?: string | null;
  updatedAt?: number;
}

const TERMINAL_STATES: readonly string[] = [
  TransferState.COMPLETED,
  TransferState.FAILED,
  TransferState.CANCELLED,
];

export class TransferJournal {
  private readonly db: Database.Database;
  private readonly now: () => number;

  constructor(db: Database.Database, options: { now?: () => number } = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.db.exec(CREATE_TRANSFERS_TABLE);
    this.db.exec(CREATE_TRANSFERS_INDEXES);
  }

  /** 登记一次传输尝试；同 transferId 已存在时不覆盖既有进度。 */
  begin(record: TransferJournalRecord): void {
    this.db.prepare(`
      INSERT INTO transfers (
        transfer_id, session_id, owner_device_id, direction, file_name, mime_type,
        total_size, expected_sha256, source_fingerprint, temp_path, final_path,
        state, received_offset, durable_offset, next_expected_seq, last_attempt_id,
        expires_at, created_at, updated_at, error_code
      ) VALUES (
        @transferId, @sessionId, @ownerDeviceId, @direction, @fileName, @mimeType,
        @totalSize, @expectedSha256, @sourceFingerprint, @tempPath, @finalPath,
        @state, @receivedOffset, @durableOffset, @nextExpectedSeq, @lastAttemptId,
        @expiresAt, @createdAt, @updatedAt, @errorCode
      )
      ON CONFLICT(transfer_id) DO NOTHING
    `).run({
      transferId: record.transferId,
      sessionId: record.sessionId,
      ownerDeviceId: record.ownerDeviceId,
      direction: record.direction,
      fileName: record.fileName,
      mimeType: record.mimeType,
      totalSize: record.totalSize,
      expectedSha256: record.expectedSha256 ?? null,
      sourceFingerprint: record.sourceFingerprint,
      tempPath: record.tempPath ?? null,
      finalPath: record.finalPath ?? null,
      state: record.state,
      receivedOffset: record.receivedOffset,
      durableOffset: record.durableOffset,
      nextExpectedSeq: record.nextExpectedSeq,
      lastAttemptId: record.lastAttemptId ?? null,
      expiresAt: record.expiresAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      errorCode: record.errorCode ?? null,
    });
  }

  /**
   * 更新进度。durableOffset 只能单调前进，且不得超过 receivedOffset；
   * 任何倒退写入都直接抛错，避免把不可信数值写进恢复点。
   */
  updateProgress(transferId: string, progress: TransferJournalProgress): void {
    const current = this.get(transferId);
    if (!current) {
      throw new Error(`TransferJournal: unknown transfer ${transferId}`);
    }
    const receivedOffset = progress.receivedOffset ?? current.receivedOffset;
    const durableOffset = progress.durableOffset ?? current.durableOffset;
    if (durableOffset < current.durableOffset) {
      throw new Error('TransferJournal: durableOffset must not move backwards');
    }
    if (durableOffset > receivedOffset) {
      throw new Error('TransferJournal: durableOffset cannot exceed receivedOffset');
    }
    if (receivedOffset > current.totalSize) {
      throw new Error('TransferJournal: receivedOffset exceeds totalSize');
    }

    this.db.prepare(`
      UPDATE transfers SET
        state = @state,
        received_offset = @receivedOffset,
        durable_offset = @durableOffset,
        next_expected_seq = @nextExpectedSeq,
        last_attempt_id = @lastAttemptId,
        final_path = @finalPath,
        error_code = @errorCode,
        updated_at = @updatedAt
      WHERE transfer_id = @transferId
    `).run({
      transferId,
      state: progress.state ?? current.state,
      receivedOffset,
      durableOffset,
      nextExpectedSeq: progress.nextExpectedSeq ?? current.nextExpectedSeq,
      lastAttemptId: progress.lastAttemptId === undefined
        ? current.lastAttemptId
        : progress.lastAttemptId,
      finalPath: progress.finalPath === undefined ? current.finalPath : progress.finalPath,
      errorCode: progress.errorCode === undefined ? current.errorCode : progress.errorCode,
      updatedAt: progress.updatedAt ?? this.now(),
    });
  }

  /** 在同一事务里记录“已 fsync 到 durableOffset”。 */
  commitCheckpoint(
    transferId: string,
    checkpoint: { receivedOffset: number; durableOffset: number; nextExpectedSeq: number },
  ): void {
    const run = this.db.transaction(() => {
      this.updateProgress(transferId, {
        receivedOffset: checkpoint.receivedOffset,
        durableOffset: checkpoint.durableOffset,
        nextExpectedSeq: checkpoint.nextExpectedSeq,
        state: TransferState.STREAMING,
      });
    });
    run();
  }

  get(transferId: string): TransferJournalRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM transfers WHERE transfer_id = ?',
    ).get(transferId) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** 可续传的记录：未到终态、未过期、且已有持久化字节 */
  listResumable(ownerDeviceId?: string, at: number = this.now()): TransferJournalRecord[] {
    const terminal = TERMINAL_STATES.map((s) => `'${s}'`).join(',');
    const rows = ownerDeviceId
      ? this.db.prepare(`
          SELECT * FROM transfers
          WHERE owner_device_id = ? AND expires_at > ?
            AND state NOT IN (${terminal})
          ORDER BY updated_at ASC
        `).all(ownerDeviceId, at)
      : this.db.prepare(`
          SELECT * FROM transfers
          WHERE expires_at > ? AND state NOT IN (${terminal})
          ORDER BY updated_at ASC
        `).all(at);
    return (rows as Array<Record<string, unknown>>).map(rowToRecord);
  }

  /** 删除过期或终态且已过 TTL 的记录；返回删除条数 */
  purgeExpired(at: number = this.now()): number {
    const terminal = TERMINAL_STATES.map((s) => `'${s}'`).join(',');
    const result = this.db.prepare(`
      DELETE FROM transfers
      WHERE expires_at <= ?
        OR (state IN (${terminal}) AND updated_at <= ?)
    `).run(at, at - 24 * 60 * 60 * 1000);
    return result.changes;
  }

  delete(transferId: string): boolean {
    return this.db.prepare('DELETE FROM transfers WHERE transfer_id = ?').run(transferId).changes > 0;
  }

  isTerminal(transferId: string): boolean {
    const record = this.get(transferId);
    return record ? TERMINAL_STATES.includes(record.state) : false;
  }
}

function rowToRecord(row: Record<string, unknown>): TransferJournalRecord {
  return {
    transferId: String(row.transfer_id),
    sessionId: String(row.session_id),
    ownerDeviceId: String(row.owner_device_id),
    direction: row.direction as TransferDirection,
    fileName: String(row.file_name),
    mimeType: String(row.mime_type),
    totalSize: Number(row.total_size),
    expectedSha256: (row.expected_sha256 as string | null) ?? null,
    sourceFingerprint: String(row.source_fingerprint),
    tempPath: (row.temp_path as string | null) ?? null,
    finalPath: (row.final_path as string | null) ?? null,
    state: row.state as TransferState,
    receivedOffset: Number(row.received_offset),
    durableOffset: Number(row.durable_offset),
    nextExpectedSeq: Number(row.next_expected_seq),
    lastAttemptId: (row.last_attempt_id as string | null) ?? null,
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    errorCode: (row.error_code as string | null) ?? null,
  };
}
