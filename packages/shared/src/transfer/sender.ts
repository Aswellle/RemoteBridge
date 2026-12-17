/**
 * Transfer Protocol v2 — 发送端状态机（browser-neutral）
 *
 * 与接收端对称：把“要发下一个 chunk”翻译成明确的帧参数，并保证：
 * - chunkSeq 单调递增、offset 严格等于已发送字节；
 * - 只有收到接收端 ACK 才推进 in-flight 窗口，绝不把 `send()` 当成功；
 * - 窗口按 creditBytes（接收端公布的剩余可接收字节）与 maxInFlightBytes 双重限制；
 * - 迟到/旧 attempt/旧 generation 的 ACK 被忽略，不会污染当前进度。
 */

import {
  type TransferAckV2,
  type TransferIdentityV2,
  type TransferV2ErrorCode,
} from './identity';
import type { TransferDataFrameV2 } from './frame-v2';

export interface TransferSenderV2Options {
  identity: TransferIdentityV2;
  totalSize: number;
  /** 单块大小（字节） */
  chunkSize: number;
  /** 同时最多在途的字节数，默认 4 MiB，钳制 256 KiB–64 MiB */
  maxInFlightBytes?: number;
  /** 起始 offset（续传时来自接收端 checkpoint） */
  startOffset?: number;
  /** 起始 chunk 序号（与 startOffset 对应） */
  startChunkSeq?: number;
  /** 起始 attemptSeq（同一 attempt 内递增的“发送轮次”计数） */
  startAttemptSeq?: number;
  now?: () => number;
}

export const DEFAULT_MAX_IN_FLIGHT_BYTES = 4 * 1024 * 1024;
const MIN_IN_FLIGHT_BYTES = 256 * 1024;
const MAX_IN_FLIGHT_BYTES = 64 * 1024 * 1024;

export type SenderFrameResult =
  | { ok: true; frame: TransferDataFrameV2; eof: boolean }
  | { ok: false; code: 'SEND_WINDOW_FULL'; message: string }
  | { ok: false; code: TransferV2ErrorCode; message: string };

export class TransferSenderV2 {
  private readonly identity: TransferIdentityV2;
  private readonly totalSize: number;
  private readonly chunkSize: number;
  private readonly maxInFlightBytes: number;
  private readonly now: () => number;
  private chunkSeq: number;
  private attemptSeq: number;
  private offset: number;
  private ackedOffset: number;
  private inFlightBytes = 0;
  private creditBytes: number;
  private eofSent = false;
  private lastAckAt = 0;

  constructor(options: TransferSenderV2Options) {
    if (!Number.isSafeInteger(options.totalSize) || options.totalSize < 0) {
      throw new Error('TransferSenderV2: totalSize must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(options.chunkSize) || options.chunkSize <= 0) {
      throw new Error('TransferSenderV2: chunkSize must be a positive safe integer');
    }
    this.identity = options.identity;
    this.totalSize = options.totalSize;
    this.chunkSize = options.chunkSize;
    const requested = options.maxInFlightBytes ?? DEFAULT_MAX_IN_FLIGHT_BYTES;
    this.maxInFlightBytes = Math.min(
      MAX_IN_FLIGHT_BYTES,
      Math.max(MIN_IN_FLIGHT_BYTES, requested),
    );
    this.now = options.now ?? Date.now;
    this.offset = options.startOffset ?? 0;
    this.ackedOffset = this.offset;
    this.chunkSeq = options.startChunkSeq ?? 0;
    this.attemptSeq = options.startAttemptSeq ?? 0;
    this.creditBytes = this.maxInFlightBytes;
    if (this.offset > this.totalSize) {
      throw new Error('TransferSenderV2: startOffset exceeds totalSize');
    }
  }

  get state(): {
    chunkSeq: number;
    offset: number;
    ackedOffset: number;
    inFlightBytes: number;
    creditBytes: number;
    eofSent: boolean;
  } {
    return {
      chunkSeq: this.chunkSeq,
      offset: this.offset,
      ackedOffset: this.ackedOffset,
      inFlightBytes: this.inFlightBytes,
      creditBytes: this.creditBytes,
      eofSent: this.eofSent,
    };
  }

  /** 是否还有未发送字节（含需要发送的末尾空 eof 帧） */
  get hasPendingBytes(): boolean {
    return this.offset < this.totalSize;
  }

  /** 所有字节已发送且已全部被接收端确认 */
  isFullyAcked(): boolean {
    return this.eofSent && this.ackedOffset === this.totalSize && this.inFlightBytes === 0;
  }

  /**
   * 构造下一个数据帧。
   * 返回 SEND_WINDOW_FULL 表示需要等待 ACK，调用方不得重试发同一帧。
   */
  nextFrame(payload: Uint8Array): SenderFrameResult {
    if (this.eofSent) {
      return { ok: false, code: 'FRAME_OUT_OF_ORDER', message: 'eof 之后不能再发送数据帧' };
    }
    if (payload.byteLength > this.chunkSize) {
      return { ok: false, code: 'FRAME_TOO_LARGE', message: '数据块超过协商的单块大小' };
    }
    if (this.offset + payload.byteLength > this.totalSize) {
      return { ok: false, code: 'OFFSET_OUT_OF_RANGE', message: '数据块越过文件总长度' };
    }
    if (payload.byteLength === 0 && this.totalSize !== 0 && this.offset !== this.totalSize) {
      return { ok: false, code: 'FRAME_TRUNCATED', message: '空数据块只能出现在文件末尾' };
    }
    if (this.inFlightBytes + payload.byteLength > this.maxInFlightBytes
      || payload.byteLength > this.creditBytes) {
      return { ok: false, code: 'SEND_WINDOW_FULL', message: '发送窗口已满，需等待接收端 ACK' };
    }

    const eof = this.offset + payload.byteLength === this.totalSize;
    const frame: TransferDataFrameV2 = {
      kind: 'data',
      transferId: this.identity.transferId,
      attemptId: this.identity.attemptId,
      peerGeneration: this.identity.peerGeneration,
      attemptSeq: this.attemptSeq,
      chunkSeq: this.chunkSeq,
      offset: this.offset,
      eof,
      payload,
    };
    this.chunkSeq += 1;
    this.attemptSeq += 1;
    this.offset += payload.byteLength;
    this.inFlightBytes += payload.byteLength;
    this.creditBytes = Math.max(0, this.creditBytes - payload.byteLength);
    if (eof) this.eofSent = true;
    return { ok: true, frame, eof };
  }

  /**
   * 应用接收端 ACK。
   * 只有 identity 匹配、且 ack 的 receivedOffset 不倒退时才推进进度；
   * 返回被确认的新字节数（0 表示迟到/重复 ACK）。
   */
  applyAck(ack: TransferAckV2): { accepted: boolean; ackedBytes: number; durableOffset: number } {
    if (ack.transferId !== this.identity.transferId
      || ack.attemptId !== this.identity.attemptId
      || ack.peerGeneration !== this.identity.peerGeneration) {
      return { accepted: false, ackedBytes: 0, durableOffset: this.ackedOffset };
    }
    if (ack.receivedOffset < this.ackedOffset) {
      return { accepted: false, ackedBytes: 0, durableOffset: this.ackedOffset };
    }
    const ackedBytes = ack.receivedOffset - this.ackedOffset;
    if (ackedBytes > this.inFlightBytes) {
      // 接收端确认了尚未发送的字节：说明对端状态已错乱，必须中止而不是继续
      throw new Error('TransferSenderV2: ack exceeds in-flight bytes');
    }
    this.ackedOffset = ack.receivedOffset;
    this.inFlightBytes -= ackedBytes;
    this.creditBytes = Math.min(
      this.maxInFlightBytes,
      this.creditBytes + ackedBytes,
    );
    this.lastAckAt = this.now();
    return { accepted: true, ackedBytes, durableOffset: ack.durableOffset };
  }

  /** 接收端显式公布的 credit（可选；不会超过 maxInFlightBytes） */
  setCredit(creditBytes: number): void {
    if (!Number.isFinite(creditBytes) || creditBytes < 0) return;
    this.creditBytes = Math.min(this.maxInFlightBytes, Math.floor(creditBytes));
  }

  get lastAckTime(): number {
    return this.lastAckAt;
  }
}
