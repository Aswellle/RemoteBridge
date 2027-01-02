/**
 * 上传应用层 ACK 跟踪（Web 端）
 *
 * 浏览器的 `WebSocket.send()` 返回只代表“写进了发送缓冲”，不代表 Host 已写入
 * 磁盘。Host 现在每写一块回 `RESP_P2P_TRANSFER_ACK`（written/checkpointed），
 * 这里据此限制未确认的在途字节：
 *
 * - 发送前等待窗口（默认 8 MiB），窗口满就暂停发送；
 * - 只有身份匹配（transferId/attemptId/peerGeneration）且 receivedOffset
 *   不倒退的 ACK 才推进进度；
 * - ACK 超时视为对端停滞，调用方应把上传置为暂停而不是当成成功。
 */
import { RELAY_UPLOAD_BUFFER_LIMIT, type RespP2pTransferAckPayload } from '@remotebridge/shared';

/**
 * 未确认在途字节上限。
 *
 * 必须显著小于 `RELAY_UPLOAD_BUFFER_LIMIT`：客户端发出的字节先堆在 Relay 的
 * Host 出站缓冲里，等 Host 写入并回 ACK 后才释放。窗口若与 Relay 上限相等，
 * 缓冲会在窗口填满的同一刻越界，Relay 直接以 4009 断开连接——实测上传必在
 * 11 MB 附近中断。取一半留出整整一个窗口的余量，让流控先于杀开关生效。
 */
export const DEFAULT_ACK_WINDOW_BYTES = RELAY_UPLOAD_BUFFER_LIMIT / 2;
export const DEFAULT_ACK_TIMEOUT_MS = 30_000;
const ACK_POLL_MS = 25;

export type AckWindowResult = 'ready' | 'timeout' | 'aborted';

export class UploadAckTracker {
  private readonly transferId: string;
  private readonly maxInFlight: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private sentOffset: number;
  private ackedOffset: number;
  private durableOffset = 0;
  private lastAckAt: number;

  constructor(params: {
    transferId: string;
    startOffset?: number;
    maxInFlight?: number;
    timeoutMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  }) {
    this.transferId = params.transferId;
    this.sentOffset = params.startOffset ?? 0;
    this.ackedOffset = this.sentOffset;
    this.maxInFlight = params.maxInFlight ?? DEFAULT_ACK_WINDOW_BYTES;
    this.timeoutMs = params.timeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.now = params.now ?? Date.now;
    this.sleep = params.sleep
      ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.lastAckAt = this.now();
  }

  get inFlightBytes(): number {
    return this.sentOffset - this.ackedOffset;
  }

  get offsets(): { sent: number; acked: number; durable: number } {
    return { sent: this.sentOffset, acked: this.ackedOffset, durable: this.durableOffset };
  }

  /** 记录已交给 socket 的字节 */
  recordSent(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.sentOffset += bytes;
  }

  /**
   * 应用一条 ACK。返回 false 表示被忽略（串号/迟到/倒退），调用方无需处理。
   */
  applyAck(payload: RespP2pTransferAckPayload): boolean {
    if (payload.transferId !== this.transferId) return false;
    if (payload.receivedOffset < this.ackedOffset) return false;
    if (payload.receivedOffset > this.sentOffset) return false;
    this.ackedOffset = payload.receivedOffset;
    if (payload.ackKind === 'checkpointed') {
      this.durableOffset = Math.max(this.durableOffset, payload.durableOffset);
    }
    this.lastAckAt = this.now();
    return true;
  }

  /**
   * 等待在途字节降到窗口内。窗口内有未确认字节且超过 timeoutMs 没有新 ACK
   * 时返回 timeout —— 说明 Host 已停止写入，继续发送只会把数据堆在内存里。
   */
  async waitForWindow(signal?: AbortSignal): Promise<AckWindowResult> {
    if (signal?.aborted) return 'aborted';
    if (this.inFlightBytes < this.maxInFlight) return 'ready';

    while (this.inFlightBytes >= this.maxInFlight) {
      if (signal?.aborted) return 'aborted';
      if (this.now() - this.lastAckAt >= this.timeoutMs) return 'timeout';
      await this.sleep(ACK_POLL_MS);
    }
    return signal?.aborted ? 'aborted' : 'ready';
  }
}

const trackers = new Map<string, UploadAckTracker>();

export function getUploadAckTracker(
  uploadId: string,
  startOffset = 0,
): UploadAckTracker {
  let tracker = trackers.get(uploadId);
  if (!tracker) {
    tracker = new UploadAckTracker({ transferId: uploadId, startOffset });
    trackers.set(uploadId, tracker);
  }
  return tracker;
}

export function releaseUploadAckTracker(uploadId: string): void {
  trackers.delete(uploadId);
}

/**
 * 为一次新的上传尝试创建全新的 ACK 跟踪器（重置 offset 基准）。
 * 重连续传时旧的 streamUpload 循环可能仍在等待窗口，不能复用旧 tracker
 * 的 sent/acked 计数，否则新起点会被旧 ACK 账本污染。
 */
export function startUploadAttemptTracker(
  uploadId: string,
  startOffset = 0,
): UploadAckTracker {
  const tracker = new UploadAckTracker({ transferId: uploadId, startOffset });
  trackers.set(uploadId, tracker);
  return tracker;
}

/** WS 消息入口调用；返回 false 表示没有对应的活跃上传 */
export function resolveUploadAck(payload: RespP2pTransferAckPayload): boolean {
  const tracker = trackers.get(payload.transferId);
  if (!tracker) return false;
  return tracker.applyAck(payload);
}

/** 仅测试使用 */
export function resetUploadAckTrackersForTests(): void {
  trackers.clear();
}
