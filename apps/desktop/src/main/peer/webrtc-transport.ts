/**
 * WebRtcDataChannelTransport（Desktop Host）
 *
 * 把 node-datachannel 的 DataChannel 包装为统一 TransferTransport：
 * 可靠有序二进制帧、bufferedAmount 背压、AbortSignal、幂等 close。
 * 只负责字节收发，路径/权限/文件 I/O 由调用方处理。
 */
import {
  BaseTransferTransport,
  BufferedAmountGate,
  TransferTransportError,
  type TransferTransportInfo,
} from '@remotebridge/shared';
import type { NativeDataChannel } from './peer-manager';

const DEFAULT_HIGH_WATER = 4 * 1024 * 1024;
const DEFAULT_POLL_MS = 25;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface WebRtcTransportOptions {
  sessionId: string;
  highWater?: number;
  pollMs?: number;
  timeoutMs?: number;
  /**
   * 是否在 transport.close() 时关闭底层 DataChannel。
   * 同一 session 的 DataChannel 由 PeerManager 持有并被多个 transfer 共享，
   * 默认只标记关闭、不关闭通道。
   */
  closeChannel?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class WebRtcDataChannelTransport extends BaseTransferTransport {
  readonly info: TransferTransportInfo;

  private readonly channel: NativeDataChannel;
  private readonly highWater: number;
  private readonly closeChannel: boolean;
  private readonly gate: BufferedAmountGate;
  /** 观测到的最大缓冲字节数（诊断/调优用，不记录内容） */
  private bufferedAmountMaxObserved = 0;

  private readonly handleMessage = (msg: string | ArrayBuffer | Uint8Array): void => {
    if (typeof msg === 'string') return; // P2P 只承载二进制帧
    if (msg instanceof ArrayBuffer) {
      this.emitFrame(new Uint8Array(msg));
      return;
    }
    this.emitFrame(
      msg instanceof Uint8Array ? msg : new Uint8Array(msg),
    );
  };

  private readonly handleClosed = (): void => {
    // 走 close() 以便解除订阅；共享通道由 PeerManager 持有
    void this.close('DataChannel 已关闭');
  };

  constructor(channel: NativeDataChannel, options: WebRtcTransportOptions) {
    super();
    this.channel = channel;
    this.info = {
      kind: 'webrtc-direct',
      sessionId: options.sessionId,
      maxMessageSize: Math.max(1024, channel.maxMessageSize()),
      ordered: true,
      reliable: true,
    };
    this.highWater = options.highWater ?? DEFAULT_HIGH_WATER;
    this.closeChannel = options.closeChannel === true;
    const gate = new BufferedAmountGate({
      getBufferedAmount: () => channel.bufferedAmount(),
      highWater: this.highWater,
      pollMs: options.pollMs ?? DEFAULT_POLL_MS,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      isOpen: () => this.isOpen(),
      onLowWatermark: (handler) => {
        channel.onBufferedAmountLow(handler);
        return () => channel.onBufferedAmountLow(() => {});
      },
      ...(options.now ? { now: options.now } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
    this.gate = gate;

    channel.setBufferedAmountLowThreshold(gate.lowWater);
    channel.onMessage(this.handleMessage);
    channel.onClosed(this.handleClosed);
    channel.onError(() => {
      void this.close('DataChannel 错误');
    });
  }

  isOpen(): boolean {
    return !this.isClosed && this.channel.isOpen();
  }

  getBufferedAmount(): number {
    return this.channel.bufferedAmount();
  }

  getBufferedAmountMaxObserved(): number {
    return this.bufferedAmountMaxObserved;
  }

  private sampleBufferedAmount(): number {
    const amount = this.channel.bufferedAmount();
    if (amount > this.bufferedAmountMaxObserved) this.bufferedAmountMaxObserved = amount;
    return amount;
  }

  async waitForCapacity(requiredBytes: number, signal?: AbortSignal): Promise<void> {
    await this.gate.waitForCapacity(requiredBytes, signal);
    this.sampleBufferedAmount();
  }

  async sendFrame(frame: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (frame.byteLength > this.info.maxMessageSize) {
      throw new TransferTransportError('frame-too-large', '帧超过 DataChannel 最大长度');
    }
    await this.waitForCapacity(frame.byteLength, signal);
    if (!this.isOpen()) {
      throw new TransferTransportError('closed', 'DataChannel 已关闭');
    }
    if (!this.channel.sendMessageBinary(frame)) {
      throw new TransferTransportError('closed', 'DataChannel 发送失败');
    }
    this.sampleBufferedAmount();
  }

  protected onCloseTransport(): void {
    this.gate.dispose();
    if (!this.closeChannel) return;
    try {
      this.channel.close();
    } catch {
      // ignore
    }
  }
}
