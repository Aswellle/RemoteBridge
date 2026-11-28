/**
 * V2 Transfer Engine — reference TransferManager implementation.
 *
 * Platform-agnostic core logic. Concrete implementations (server, desktop, web)
 * extend this class and wire up transport-specific behavior via hooks.
 */

import {
  ITransferManager,
  TransferRecord,
  TransferEvent,
  TransferEventHandler,
  TransferState,
  DEFAULT_TRANSFER_IDLE_TIMEOUT_MS,
  isTerminalTransferState,
  type CmdCancelTransferPayload,
} from './model';

export interface TransferManagerOptions {
  idleTimeoutMs?: number;
  maxConcurrent?: number;
  /** 终态记录保留上限；超过后按完成顺序淘汰，避免长期运行累积 */
  maxRetainedTerminal?: number;
  /** Called when a transfer times out */
  onTimeout?: (transferId: string, record: TransferRecord) => void;
}

export class BaseTransferManager implements ITransferManager {
  protected transfers = new Map<string, TransferRecord>();
  protected handlers = new Array<TransferEventHandler>();
  protected readonly idleTimeoutMs: number;
  protected readonly maxConcurrent: number;
  protected readonly maxRetainedTerminal: number;
  protected readonly onTimeout?: (transferId: string, record: TransferRecord) => void;
  /** 终态记录的完成顺序，用于有界淘汰 */
  private terminalOrder: string[] = [];

  constructor(options: TransferManagerOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_TRANSFER_IDLE_TIMEOUT_MS;
    this.maxConcurrent = options.maxConcurrent ?? 10;
    this.maxRetainedTerminal = options.maxRetainedTerminal ?? 1000;
    this.onTimeout = options.onTimeout;
  }

  begin(
    record: Omit<TransferRecord, 'createdAt' | 'lastActivityAt' | 'transferredBytes' | 'state'> & { state?: TransferState }
  ): string {
    // 复用同一个 transferId 不能覆盖已有状态（尤其是终态）
    const existing = this.transfers.get(record.transferId);
    if (existing) {
      return existing.transferId;
    }
    const now = Date.now();
    const full: TransferRecord = {
      ...record,
      state: record.state ?? TransferState.PENDING,
      transferredBytes: 0,
      createdAt: now,
      lastActivityAt: now,
    };
    this.transfers.set(full.transferId, full);
    this.emit({ type: 'state', transferId: full.transferId, state: full.state, previous: full.state });
    return full.transferId;
  }

  get(transferId: string): TransferRecord | undefined {
    return this.transfers.get(transferId);
  }

  getActive(): TransferRecord[] {
    return [...this.transfers.values()].filter((t) => !isTerminalTransferState(t.state));
  }

  getBySession(sessionId: string): TransferRecord[] {
    return [...this.transfers.values()].filter((t) => t.sessionId === sessionId);
  }

  recordBytes(transferId: string, byteCount: number): void {
    const t = this.transfers.get(transferId);
    if (!t || isTerminalTransferState(t.state)) return;
    if (!Number.isFinite(byteCount) || byteCount <= 0) return;
    t.transferredBytes += byteCount;
    t.lastActivityAt = Date.now();
    this.emit({ type: 'progress', transferId, transferredBytes: t.transferredBytes, totalBytes: t.totalBytes });
  }

  markStreaming(transferId: string): void {
    const t = this.transfers.get(transferId);
    if (!t || isTerminalTransferState(t.state) || t.state === TransferState.STREAMING) return;
    const prev = t.state;
    t.state = TransferState.STREAMING;
    t.lastActivityAt = Date.now();
    this.emit({ type: 'state', transferId, state: t.state, previous: prev });
  }

  complete(transferId: string): void {
    const t = this.transfers.get(transferId);
    if (!t || isTerminalTransferState(t.state)) return;
    const prev = t.state;
    t.state = TransferState.COMPLETED;
    t.lastActivityAt = Date.now();
    this.rememberTerminal(transferId);
    this.emit({ type: 'state', transferId, state: t.state, previous: prev });
    this.emit({ type: 'complete', transferId });
  }

  fail(transferId: string, error: string, code?: string): void {
    const t = this.transfers.get(transferId);
    if (!t || isTerminalTransferState(t.state)) return;
    const prev = t.state;
    t.state = TransferState.FAILED;
    t.errorMessage = error;
    t.errorCode = code;
    t.lastActivityAt = Date.now();
    this.rememberTerminal(transferId);
    this.emit({ type: 'state', transferId, state: t.state, previous: prev });
    this.emit({ type: 'error', transferId, error, code });
  }

  cancel(transferId: string, reason?: CmdCancelTransferPayload['reason']): boolean {
    const t = this.transfers.get(transferId);
    if (!t) return false;
    if (isTerminalTransferState(t.state)) {
      return false;
    }
    const prev = t.state;
    t.state = TransferState.CANCELLED;
    t.cancelReason = reason;
    t.lastActivityAt = Date.now();
    this.rememberTerminal(transferId);
    this.emit({ type: 'state', transferId, state: t.state, previous: prev });
    return true;
  }

  cancelSession(sessionId: string, reason?: CmdCancelTransferPayload['reason']): number {
    let count = 0;
    for (const [id, t] of this.transfers) {
      if (t.sessionId === sessionId) {
        if (this.cancel(id, reason)) count++;
      }
    }
    return count;
  }

  on(handler: TransferEventHandler): void {
    this.handlers.push(handler);
  }

  off(handler: TransferEventHandler): void {
    const idx = this.handlers.indexOf(handler);
    if (idx >= 0) this.handlers.splice(idx, 1);
  }

  activeCount(): number {
    return this.getActive().length;
  }

  /** 清空全部记录（测试/重启用） */
  clear(): void {
    this.transfers.clear();
    this.terminalOrder = [];
  }

  /** 终态记录数（测试/观测用；受 maxRetainedTerminal 限制） */
  retainedTerminalCount(): number {
    return this.terminalOrder.length;
  }

  private rememberTerminal(transferId: string): void {
    this.terminalOrder.push(transferId);
    while (this.terminalOrder.length > this.maxRetainedTerminal) {
      const oldest = this.terminalOrder.shift();
      if (oldest) this.transfers.delete(oldest);
    }
  }

  protected emit(event: TransferEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch {
        // handlers must not throw
      }
    }
  }
}
