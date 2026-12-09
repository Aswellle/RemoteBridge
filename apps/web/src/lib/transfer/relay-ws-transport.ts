/**
 * RelayWsTransferTransport（Web）
 *
 * 把现有控制 WebSocket 上的二进制帧发送包装成统一 TransferTransport：
 * - 只负责二进制帧与发送容量，不解析业务消息；
 * - 与控制通道共享同一条 WS，close() 只解除订阅，不关闭控制连接；
 * - 底层 WS 关闭时通过 onClose 通知调用方。
 *
 * 当前 M1 仅用于上传分块；下载仍由 lib/download-manager.ts 走 HTTP Proxy。
 */
import {
  BaseTransferTransport,
  TransferTransportError,
  type TransferTransportInfo,
} from '@remotebridge/shared';
import {
  SEND_BUFFER_HIGH_WATER,
  SEND_BUFFER_POLL_MS,
  SEND_BUFFER_TIMEOUT_MS,
  waitForSendCapacity,
} from '../send-backpressure';

export interface RelayWsTransportOptions {
  sessionId: string;
  /** 单帧上限；默认与 Relay WS maxPayload 一致（1 MiB） */
  maxMessageSize?: number;
  highWater?: number;
  pollMs?: number;
  timeoutMs?: number;
  /**
   * 连接是否仍是当前活动控制通道。
   * 重连后旧 socket 可能短暂保持 OPEN，靠该回调及时让等待退出。
   */
  isActive?: () => boolean;
  /** 测试注入 */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class RelayWsTransferTransport extends BaseTransferTransport {
  readonly info: TransferTransportInfo;

  private readonly socket: WebSocket;
  private readonly highWater: number;
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  private readonly isActive?: () => boolean;
  private readonly now?: () => number;
  private readonly sleep?: (ms: number) => Promise<void>;

  private readonly handleMessage = (event: MessageEvent): void => {
    const data = event.data;
    if (data instanceof ArrayBuffer) {
      this.emitFrame(new Uint8Array(data));
      return;
    }
    // Blob 形态（部分浏览器 binaryType 默认值）异步转成 Uint8Array；
    // 字符串控制消息不属于 transport，直接忽略。
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      void data
        .arrayBuffer()
        .then((buffer) => this.emitFrame(new Uint8Array(buffer)))
        .catch(() => {});
    }
  };

  private readonly handleClose = (): void => {
    // 走 close() 以便 onCloseTransport 解除监听；重复关闭是幂等的。
    void this.close('控制连接已关闭');
  };

  constructor(socket: WebSocket, options: RelayWsTransportOptions) {
    super();
    this.socket = socket;
    this.info = {
      kind: 'websocket-relay',
      sessionId: options.sessionId,
      maxMessageSize: options.maxMessageSize ?? 1024 * 1024,
      ordered: true,
      reliable: true,
    };
    this.highWater = options.highWater ?? SEND_BUFFER_HIGH_WATER;
    this.pollMs = options.pollMs ?? SEND_BUFFER_POLL_MS;
    this.timeoutMs = options.timeoutMs ?? SEND_BUFFER_TIMEOUT_MS;
    this.isActive = options.isActive;
    this.now = options.now;
    this.sleep = options.sleep;

    if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
      // 已经关闭的连接无需挂监听，直接以关闭态对外
      this.emitClose(new TransferTransportError('closed', '控制连接已关闭'));
      return;
    }
    // OPEN/CONNECTING 都挂监听；调用方应确保控制通道已连接后再发送。
    socket.addEventListener('message', this.handleMessage);
    socket.addEventListener('close', this.handleClose);
  }

  isOpen(): boolean {
    if (this.isClosed || this.socket.readyState !== WebSocket.OPEN) return false;
    return this.isActive ? this.isActive() : true;
  }

  getBufferedAmount(): number {
    return this.socket.bufferedAmount;
  }

  async waitForCapacity(_requiredBytes: number, signal?: AbortSignal): Promise<void> {
    const result = await waitForSendCapacity({
      getBufferedAmount: () => this.socket.bufferedAmount,
      isOpen: () => this.isOpen(),
      signal,
      highWater: this.highWater,
      pollMs: this.pollMs,
      timeoutMs: this.timeoutMs,
      now: this.now,
      sleep: this.sleep,
    });
    if (result === 'ready') return;
    if (result === 'aborted') {
      throw new TransferTransportError('aborted', '等待发送容量已中止');
    }
    if (result === 'timeout') {
      throw new TransferTransportError('capacity-timeout', '发送缓冲区长时间未释放');
    }
    throw new TransferTransportError('closed', '控制连接已关闭');
  }

  async sendFrame(frame: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (frame.byteLength > this.info.maxMessageSize) {
      throw new TransferTransportError('frame-too-large', '二进制帧超过最大长度');
    }
    // sendFrame 自身保证容量；调用方若已等待过容量，这里会立即通过。
    await this.waitForCapacity(frame.byteLength, signal);
    if (!this.isOpen()) {
      throw new TransferTransportError('closed', '控制连接已关闭');
    }
    // 契约允许 ArrayBufferLike；WebSocket.send 要求 ArrayBuffer-backed 视图。
    // 上传帧由 new Uint8Array 构造，通常可直接窄化；SharedArrayBuffer 视图则复制。
    const payload = frame.buffer instanceof ArrayBuffer
      ? (frame as Uint8Array<ArrayBuffer>)
      : new Uint8Array(frame);
    this.socket.send(payload);
  }

  protected onCloseTransport(): void {
    this.socket.removeEventListener('message', this.handleMessage);
    this.socket.removeEventListener('close', this.handleClose);
  }
}
