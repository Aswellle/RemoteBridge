/**
 * Transfer Transport contract（下一代传输边界）
 *
 * 把“文件二进制分块走哪条链路”从传输生命周期状态机中分离出来：
 * - ControlChannel（现有 Relay WebSocket）继续负责认证、目录、会话、进度与取消；
 * - TransferTransport 只负责发送/接收二进制帧，不持有路径、权限或业务状态。
 *
 * 本文件只定义与平台无关的类型与基础实现，不依赖 Node Buffer、fs 或 Electron，
 * 浏览器与 Desktop 主进程均可使用。当前只实现 websocket-relay 适配器；
 * webrtc-direct / webrtc-turn 需由后续能力协商接入。
 */

export type TransferTransportKind =
  | 'websocket-relay'
  | 'webrtc-direct'
  | 'webrtc-turn';

export interface TransferTransportInfo {
  kind: TransferTransportKind;
  /** 未来 WebRTC peer 的标识；WebSocket Relay 不设置 */
  peerId?: string;
  /**
   * 该 transport 绑定的 session。
   * Legacy WS Relay 由连接本身确定房间，Host 侧下载隧道载荷不携带 sessionId，
   * 此场景实现方可用空字符串表示“由连接绑定”。
   */
  sessionId: string;
  /** 单帧最大字节数；发送方不得构造更大的帧 */
  maxMessageSize: number;
  ordered: boolean;
  reliable: boolean;
}

export interface TransferTransport {
  readonly info: TransferTransportInfo;
  isOpen(): boolean;
  getBufferedAmount(): number;
  /**
   * 等待发送缓冲降到安全水位。
   * 必须在关闭、AbortSignal 触发或超时时退出等待，不得无限挂起。
   * 失败通过 TransferTransportError 表达（closed / capacity-timeout / aborted）。
   */
  waitForCapacity(requiredBytes: number, signal?: AbortSignal): Promise<void>;
  /**
   * 发送一个完整的二进制帧。实现方可先等待容量再发送；
   * 帧超过 info.maxMessageSize 时必须拒绝。
   */
  sendFrame(frame: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** 订阅入站二进制帧；返回取消订阅函数 */
  onFrame(handler: (frame: Uint8Array) => void): () => void;
  /** 订阅 transport 关闭；返回取消订阅函数 */
  onClose(handler: (reason?: Error) => void): () => void;
  /** 幂等关闭。共享控制连接的适配器只解除订阅，不关闭控制连接本身 */
  close(reason?: string): Promise<void>;
}

export type TransferTransportErrorCode =
  | 'closed'
  | 'capacity-timeout'
  | 'frame-too-large'
  | 'aborted';

export class TransferTransportError extends Error {
  readonly code: TransferTransportErrorCode;

  constructor(code: TransferTransportErrorCode, message: string) {
    super(message);
    this.name = 'TransferTransportError';
    this.code = code;
  }
}

/**
 * Transport 实现的公共基类：统一管理帧/关闭订阅、关闭幂等与关闭后事件丢弃。
 * 子类负责底层连接状态、容量等待与真实发送，并在底层断开时调用 emitClose()。
 */
export abstract class BaseTransferTransport implements TransferTransport {
  abstract readonly info: TransferTransportInfo;

  private frameHandlers = new Set<(frame: Uint8Array) => void>();
  private closeHandlers = new Set<(reason?: Error) => void>();
  private closeError: Error | null = null;

  abstract isOpen(): boolean;
  abstract getBufferedAmount(): number;
  abstract waitForCapacity(requiredBytes: number, signal?: AbortSignal): Promise<void>;
  abstract sendFrame(frame: Uint8Array, signal?: AbortSignal): Promise<void>;

  /** 底层收到二进制帧时调用；关闭后的事件直接丢弃 */
  protected emitFrame(frame: Uint8Array): void {
    if (this.closeError) return;
    for (const handler of [...this.frameHandlers]) {
      try {
        handler(frame);
      } catch {
        // 单个订阅者异常不影响其他订阅者
      }
    }
  }

  /** 底层连接关闭/主动关闭时调用；重复调用只生效一次 */
  protected emitClose(reason?: Error): void {
    if (this.closeError) return;
    this.closeError = reason ?? new TransferTransportError('closed', '传输已关闭');
    const handlers = [...this.closeHandlers];
    this.closeHandlers.clear();
    this.frameHandlers.clear();
    for (const handler of handlers) {
      try {
        handler(this.closeError);
      } catch {
        // 关闭回调异常不阻止其他回调
      }
    }
  }

  protected get isClosed(): boolean {
    return this.closeError !== null;
  }

  /** 子类在首次关闭时解除底层订阅；不要在这里关闭共享控制连接 */
  protected onCloseTransport(_reason?: string): void | Promise<void> {
    // 默认无资源需要释放
  }

  onFrame(handler: (frame: Uint8Array) => void): () => void {
    if (this.closeError) return () => {};
    this.frameHandlers.add(handler);
    return () => {
      this.frameHandlers.delete(handler);
    };
  }

  onClose(handler: (reason?: Error) => void): () => void {
    if (this.closeError) {
      const reason = this.closeError;
      void Promise.resolve().then(() => handler(reason));
      return () => {};
    }
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  async close(reason?: string): Promise<void> {
    const firstClose = !this.closeError;
    this.emitClose(new TransferTransportError('closed', reason ?? '传输已关闭'));
    if (firstClose) {
      await this.onCloseTransport(reason);
    }
  }
}
