/**
 * 统一 Transfer State Machine（跨传输路径）
 *
 * P2P DataChannel、WSS Relay 与 HTTP Range 三条路径共用同一套状态与恢复点
 * 语义，避免各端各写一套“什么时候算开始/算完成/能否续传”：
 *
 *   PENDING → ACCEPTED → STREAMING → COMPLETED
 *                            ↘ PAUSED → STREAMING
 *                            ↘ FAILED / CANCELLED
 *
 * 关键约束：
 * - 终态不可再转移，重复到达的终态事件被忽略（幂等）；
 * - 只有 STREAMING 才允许记录进度；
 * - 续传点只来自接收端确认的 durableOffset，与路径无关；
 * - 记录当前路径（transport）与 fallback 次数，便于诊断与灰度。
 */
import { TransferState } from '../ws-types';
import { isTerminalTransferState } from './model';
import type { TransferTransportKind } from './transport';

export type TransferPath = TransferTransportKind | 'http-range';

export interface TransferSessionInit {
  transferId: string;
  direction: 'download' | 'upload' | 'preview';
  path: TransferPath;
  totalBytes?: number;
  sessionId?: string;
  clientId?: string;
  now?: () => number;
}

export interface TransferSessionSnapshot {
  transferId: string;
  direction: 'download' | 'upload' | 'preview';
  state: TransferState;
  path: TransferPath;
  totalBytes: number;
  receivedOffset: number;
  durableOffset: number;
  fallbackCount: number;
  errorCode?: string;
  updatedAt: number;
}

const ALLOWED_TRANSITIONS: Record<TransferState, readonly TransferState[]> = {
  [TransferState.PENDING]: [TransferState.ACCEPTED, TransferState.CANCELLED, TransferState.FAILED],
  [TransferState.ACCEPTED]: [TransferState.STREAMING, TransferState.CANCELLED, TransferState.FAILED],
  [TransferState.STREAMING]: [
    TransferState.PAUSED,
    TransferState.COMPLETED,
    TransferState.CANCELLED,
    TransferState.FAILED,
  ],
  [TransferState.PAUSED]: [TransferState.STREAMING, TransferState.CANCELLED, TransferState.FAILED],
  [TransferState.COMPLETED]: [],
  [TransferState.FAILED]: [],
  [TransferState.CANCELLED]: [],
};

/** 状态转移是否合法（终态幂等由 `transition` 单独处理） */
export function canTransition(from: TransferState, to: TransferState): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export class TransferSession {
  private stateValue: TransferState = TransferState.PENDING;
  private readonly init: { transferId: string; direction: TransferSessionInit['direction']; path: TransferPath };
  private readonly now: () => number;
  private readonly sessionId?: string;
  private readonly clientId?: string;
  private totalBytes: number;
  private receivedOffset = 0;
  private durableOffset = 0;
  private fallbackCount = 0;
  private errorCode?: string;
  private updatedAt: number;

  constructor(init: TransferSessionInit) {
    this.init = {
      transferId: init.transferId,
      direction: init.direction,
      path: init.path,
    };
    this.now = init.now ?? Date.now;
    this.sessionId = init.sessionId;
    this.clientId = init.clientId;
    this.totalBytes = init.totalBytes ?? 0;
    this.updatedAt = this.now();
  }

  get state(): TransferState {
    return this.stateValue;
  }

  get path(): TransferPath {
    return this.init.path;
  }

  get isTerminal(): boolean {
    return isTerminalTransferState(this.stateValue);
  }

  /** 状态转移；非法转移抛错，终态上的重复终态事件返回 false 表示忽略 */
  transition(to: TransferState, options: { errorCode?: string } = {}): boolean {
    const from = this.stateValue;
    if (from === to) return false;
    if (isTerminalTransferState(from)) {
      if (isTerminalTransferState(to)) return false;
      throw new Error(`TransferSession: ${from} 是终态，不能转移到 ${to}`);
    }
    if (!canTransition(from, to)) {
      throw new Error(`TransferSession: 非法状态转移 ${from} → ${to}`);
    }
    this.stateValue = to;
    if (options.errorCode !== undefined) this.errorCode = options.errorCode;
    this.updatedAt = this.now();
    return true;
  }

  /** 记录进度；durableOffset 只能单调前进，且不得超过 receivedOffset */
  recordProgress(receivedOffset: number, durableOffset?: number): void {
    if (this.stateValue !== TransferState.STREAMING) {
      throw new Error('TransferSession: 只有 STREAMING 状态可以记录进度');
    }
    if (!Number.isSafeInteger(receivedOffset) || receivedOffset < this.receivedOffset) {
      throw new Error('TransferSession: receivedOffset 必须单调前进');
    }
    if (this.totalBytes > 0 && receivedOffset > this.totalBytes) {
      throw new Error('TransferSession: receivedOffset 超过 totalBytes');
    }
    this.receivedOffset = receivedOffset;
    if (durableOffset !== undefined) {
      if (!Number.isSafeInteger(durableOffset) || durableOffset < this.durableOffset) {
        throw new Error('TransferSession: durableOffset 必须单调前进');
      }
      if (durableOffset > receivedOffset) {
        throw new Error('TransferSession: durableOffset 不得超过 receivedOffset');
      }
      this.durableOffset = durableOffset;
    }
    this.updatedAt = this.now();
  }

  /**
   * 切换到另一条数据路径（P2P 失败回退 WSS / HTTP Range）。
   * 状态回到 STREAMING，已确认的 durableOffset 必须原样保留 ——
   * 这是“任一路径 fallback 不丢已确认 offset”的落点。
   */
  switchPath(path: TransferPath, options: { reason?: string } = {}): void {
    if (this.isTerminal) {
      throw new Error('TransferSession: 终态不能切换传输路径');
    }
    if (path === this.init.path) return;
    this.init.path = path;
    this.fallbackCount += 1;
    if (options.reason !== undefined) this.errorCode = options.reason;
    if (this.stateValue !== TransferState.STREAMING) {
      this.stateValue = TransferState.STREAMING;
    }
    this.updatedAt = this.now();
  }

  /** 续传起点：只取 durableOffset，receivedOffset 只用于进度显示 */
  resumeOffset(): number {
    return this.durableOffset;
  }

  snapshot(): TransferSessionSnapshot & { sessionId?: string; clientId?: string } {
    return {
      transferId: this.init.transferId,
      direction: this.init.direction,
      state: this.stateValue,
      path: this.init.path,
      totalBytes: this.totalBytes,
      receivedOffset: this.receivedOffset,
      durableOffset: this.durableOffset,
      fallbackCount: this.fallbackCount,
      ...(this.errorCode ? { errorCode: this.errorCode } : {}),
      updatedAt: this.updatedAt,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    };
  }
}
