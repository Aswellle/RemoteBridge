/**
 * WebRtcDataChannelTransport（Browser）
 *
 * 把原生 RTCDataChannel 包装为统一 TransferTransport：
 * binaryType=arraybuffer、bufferedAmount 背压、AbortSignal、幂等 close。
 * 同一 session 的 DataChannel 由 PeerManager 持有，默认 close 不关闭底层通道。
 */
import {
  BaseTransferTransport,
  TransferTransportError,
  type TransferTransportInfo,
} from '@remotebridge/shared';

const DEFAULT_MAX_MESSAGE_SIZE = 64 * 1024;
const DEFAULT_HIGH_WATER = 4 * 1024 * 1024;
const DEFAULT_POLL_MS = 25;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface DataChannelTransportOptions {
  sessionId: string;
  maxMessageSize?: number;
  highWater?: number;
  pollMs?: number;
  timeoutMs?: number;
  /** 是否在 close() 时关闭底层 DataChannel（共享通道默认 false） */
  closeChannel?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class DataChannelTransport extends BaseTransferTransport {
  readonly info: TransferTransportInfo;

  private readonly channel: RTCDataChannel;
  private readonly highWater: number;
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  private readonly closeChannel: boolean;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** 观测到的最大缓冲字节数（诊断/调优用，不记录内容） */
  private bufferedAmountMaxObserved = 0;

  private readonly handleMessage = (event: MessageEvent): void => {
    const data = event.data;
    if (data instanceof ArrayBuffer) {
      this.emitFrame(new Uint8Array(data));
      return;
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      void data.arrayBuffer()
        .then((buffer) => this.emitFrame(new Uint8Array(buffer)))
        .catch(() => {});
    }
  };

  private readonly handleClose = (): void => {
    // 走 close() 以便 onCloseTransport 解除监听；共享通道不会被关闭
    void this.close('DataChannel 已关闭');
  };

  constructor(channel: RTCDataChannel, options: DataChannelTransportOptions) {
    super();
    this.channel = channel;
    this.info = {
      kind: 'webrtc-direct',
      sessionId: options.sessionId,
      maxMessageSize: Math.max(1024, options.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE),
      ordered: true,
      reliable: true,
    };
    this.highWater = options.highWater ?? DEFAULT_HIGH_WATER;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.closeChannel = options.closeChannel === true;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep
      ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = Math.floor(this.highWater / 2);
    channel.addEventListener('message', this.handleMessage);
    channel.addEventListener('close', this.handleClose);
    channel.addEventListener('error', this.handleClose);
  }

  isOpen(): boolean {
    return !this.isClosed && this.channel.readyState === 'open';
  }

  getBufferedAmount(): number {
    return this.channel.bufferedAmount;
  }

  getBufferedAmountMaxObserved(): number {
    return this.bufferedAmountMaxObserved;
  }

  private sampleBufferedAmount(): number {
    const amount = this.channel.bufferedAmount;
    if (amount > this.bufferedAmountMaxObserved) this.bufferedAmountMaxObserved = amount;
    return amount;
  }

  async waitForCapacity(_requiredBytes: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new TransferTransportError('aborted', '等待发送容量已中止');
    }
    const startedAt = this.now();
    while (this.sampleBufferedAmount() > this.highWater) {
      if (signal?.aborted) {
        throw new TransferTransportError('aborted', '等待发送容量已中止');
      }
      if (!this.isOpen()) {
        throw new TransferTransportError('closed', 'DataChannel 已关闭');
      }
      if (this.now() - startedAt >= this.timeoutMs) {
        throw new TransferTransportError('capacity-timeout', 'DataChannel 发送缓冲长时间未释放');
      }
      await this.sleep(this.pollMs);
    }
    if (signal?.aborted) {
      throw new TransferTransportError('aborted', '等待发送容量已中止');
    }
    if (!this.isOpen()) {
      throw new TransferTransportError('closed', 'DataChannel 已关闭');
    }
  }

  async sendFrame(frame: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (frame.byteLength > this.info.maxMessageSize) {
      throw new TransferTransportError('frame-too-large', '帧超过 DataChannel 最大长度');
    }
    await this.waitForCapacity(frame.byteLength, signal);
    if (!this.isOpen()) {
      throw new TransferTransportError('closed', 'DataChannel 已关闭');
    }
    const payload = frame.buffer instanceof ArrayBuffer
      ? (frame as Uint8Array<ArrayBuffer>)
      : new Uint8Array(frame);
    this.channel.send(payload);
    this.sampleBufferedAmount();
  }

  protected onCloseTransport(): void {
    this.channel.removeEventListener('message', this.handleMessage);
    this.channel.removeEventListener('close', this.handleClose);
    this.channel.removeEventListener('error', this.handleClose);
    if (this.closeChannel) {
      try {
        this.channel.close();
      } catch {
        // ignore
      }
    }
  }
}
