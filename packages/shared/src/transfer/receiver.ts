/**
 * Transfer Protocol v2 — 接收端状态机（browser-neutral）
 *
 * 负责把“收到的帧”翻译成“可以应用/需要 ACK/必须拒绝”的判定，统一了
 * P2P、WSS Relay 与 HTTP Range 三条路径共同需要的语义：
 *
 * - 帧身份（transferId / attemptId / peerGeneration）必须匹配当前 attempt，
 *   否则拒绝（迟到帧、旧 Peer 帧、串号帧）；
 * - chunkSeq 与 offset 双重校验：完全重复的 chunk 幂等 ACK 且不重复追加，
 *   部分重叠或跳号一律拒绝；
 * - offset + payloadLength 不得越过 totalSize；
 * - ACK 分三级：received（入队）、written（已写入流）、checkpointed（已
 *   fsync + Journal 持久化）。只有 checkpointed 的 durableOffset 能用于续传。
 *
 * 本模块不接触文件系统：调用方在写入/fsync/Journal 成功后分别调用
 * `markWritten` / `markCheckpointed`，再取 `nextAck()` 回给发送端。
 */

import {
  buildTransferAckV2,
  type TransferAckKind,
  type TransferAckV2,
  type TransferIdentityV2,
  type TransferV2ErrorCode,
} from './identity';
import { checkFrameV2Identity, type TransferDataFrameV2 } from './frame-v2';

export interface TransferReceiverV2Options {
  identity: TransferIdentityV2;
  totalSize: number;
  /** 初始已持久化的 offset（断点续传时来自 Journal） */
  durableOffset?: number;
  /** 初始期望的 chunk 序号（续传时来自 Journal 的 nextExpectedSeq） */
  nextExpectedSeq?: number;
  now?: () => number;
}

export type FrameAcceptance =
  | { accepted: true; duplicate: false; frame: TransferDataFrameV2 }
  | { accepted: true; duplicate: true; frame: TransferDataFrameV2 }
  | { accepted: false; code: TransferV2ErrorCode; message: string };

export class TransferReceiverV2 {
  private readonly identity: TransferIdentityV2;
  private readonly totalSize: number;
  private readonly now: () => number;
  private expectedSeq: number;
  private receivedOffset: number;
  private durableOffset: number;
  private writtenOffset: number;
  private eofSeen = false;

  constructor(options: TransferReceiverV2Options) {
    if (options.totalSize < 0 || !Number.isSafeInteger(options.totalSize)) {
      throw new Error('TransferReceiverV2: totalSize must be a non-negative safe integer');
    }
    this.identity = options.identity;
    this.totalSize = options.totalSize;
    this.now = options.now ?? Date.now;
    this.expectedSeq = options.nextExpectedSeq ?? 0;
    this.durableOffset = options.durableOffset ?? 0;
    this.receivedOffset = this.durableOffset;
    this.writtenOffset = this.durableOffset;
    if (this.durableOffset > this.totalSize) {
      throw new Error('TransferReceiverV2: durableOffset exceeds totalSize');
    }
  }

  get state(): {
    expectedSeq: number;
    receivedOffset: number;
    writtenOffset: number;
    durableOffset: number;
    eofSeen: boolean;
  } {
    return {
      expectedSeq: this.expectedSeq,
      receivedOffset: this.receivedOffset,
      writtenOffset: this.writtenOffset,
      durableOffset: this.durableOffset,
      eofSeen: this.eofSeen,
    };
  }

  /**
   * 校验并接受一个数据帧。
   * 接受后调用方负责按 `frame.payload` 顺序写入；重复帧返回 duplicate=true，
   * 调用方不得再次 append。
   */
  accept(frame: TransferDataFrameV2): FrameAcceptance {
    const identityError = checkFrameV2Identity(frame, this.identity);
    if (identityError) {
      return { accepted: false, code: identityError, message: '帧身份与当前传输不匹配' };
    }
    if (frame.offset + frame.payload.byteLength > this.totalSize) {
      return { accepted: false, code: 'OFFSET_OUT_OF_RANGE', message: '帧越过文件总长度' };
    }
    if (frame.payload.byteLength === 0 && !frame.eof) {
      return { accepted: false, code: 'FRAME_TRUNCATED', message: '空帧必须带 eof' };
    }

    if (frame.chunkSeq < this.expectedSeq) {
      // 完全重复：整段必须落在已接收范围内才允许幂等 ACK；否则说明发送端
      // 的序号与偏移已经不一致，直接拒绝而不是静默忽略。
      const end = frame.offset + frame.payload.byteLength;
      if (frame.offset < 0 || end > this.receivedOffset) {
        return { accepted: false, code: 'FRAME_OVERLAP', message: '重复帧与已接收范围不一致' };
      }
      return { accepted: true, duplicate: true, frame };
    }

    if (frame.chunkSeq !== this.expectedSeq) {
      return { accepted: false, code: 'FRAME_OUT_OF_ORDER', message: '帧序号跳号' };
    }
    if (frame.offset !== this.receivedOffset) {
      return { accepted: false, code: 'FRAME_OVERLAP', message: '帧偏移与已接收字节不一致' };
    }
    if (this.eofSeen) {
      return { accepted: false, code: 'FRAME_OUT_OF_ORDER', message: 'eof 之后仍有数据帧' };
    }

    // 先完成全部校验再推进状态：被拒绝的 eof 帧不能把接收器留在
    // 「已收到 eof / 序号已前进」但实际未接受的状态。
    const nextReceivedOffset = this.receivedOffset + frame.payload.byteLength;
    if (frame.eof && nextReceivedOffset !== this.totalSize) {
      return { accepted: false, code: 'OFFSET_OUT_OF_RANGE', message: 'eof 时字节数与总长度不一致' };
    }

    this.expectedSeq += 1;
    this.receivedOffset = nextReceivedOffset;
    if (frame.eof) this.eofSeen = true;
    return { accepted: true, duplicate: false, frame };
  }

  /** 数据已按序写入目标流（但不保证落盘） */
  markWritten(bytes: number): void {
    const next = this.writtenOffset + bytes;
    if (next > this.receivedOffset) {
      throw new Error('TransferReceiverV2: writtenOffset cannot exceed receivedOffset');
    }
    this.writtenOffset = next;
  }

  /** 数据已 fsync 且 Journal 事务提交；这是唯一可续传的 offset */
  markCheckpointed(durableOffset: number): void {
    if (durableOffset > this.writtenOffset) {
      throw new Error('TransferReceiverV2: durableOffset cannot exceed writtenOffset');
    }
    if (durableOffset < this.durableOffset) {
      throw new Error('TransferReceiverV2: durableOffset must not move backwards');
    }
    this.durableOffset = durableOffset;
  }

  /** 生成当前状态的 ACK；发送端只应信任 checkpointed 的 durableOffset */
  nextAck(ackKind: TransferAckKind = 'received'): TransferAckV2 {
    if (ackKind === 'checkpointed' && this.durableOffset > this.writtenOffset) {
      throw new Error('TransferReceiverV2: cannot checkpoint beyond written bytes');
    }
    return buildTransferAckV2({
      identity: this.identity,
      ackKind,
      nextExpectedSeq: this.expectedSeq,
      receivedOffset: this.receivedOffset,
      durableOffset: ackKind === 'received' ? 0 : this.durableOffset,
      updatedAt: this.now(),
    });
  }

  /** 是否已收到 eof 且全部字节均已写入 */
  isFullyWritten(): boolean {
    return this.eofSeen && this.writtenOffset === this.totalSize;
  }
}
