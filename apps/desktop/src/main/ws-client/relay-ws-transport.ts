/**
 * RelayWsTransferTransport（Desktop Host）
 *
 * 把 RelayClient 的 sendRaw/onBinary/bufferedAmount 包装成统一 TransferTransport，
 * 供 Host 侧文件数据通道使用。当前仅 Legacy WS Relay；后续 DataChannel 适配器
 * 复用同一契约，不改动文件读取/写入业务。
 *
 * 该适配器共享控制连接：close() 只解除订阅，不调用 RelayClient.disconnect()。
 */
import {
  BaseTransferTransport,
  BufferedAmountGate,
  TransferTransportError,
  type TransferTransportInfo,
} from '@remotebridge/shared';
import type { RelayClient } from './client';

const DEFAULT_HIGH_WATER = 4 * 1024 * 1024;
const DEFAULT_POLL_MS = 50;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_MESSAGE_SIZE = 1024 * 1024;

export interface RelayWsTransportOptions {
  /** Host 下载隧道的载荷不携带 sessionId；由连接房间绑定时可为空 */
  sessionId: string;
  maxMessageSize?: number;
  highWater?: number;
  pollMs?: number;
  timeoutMs?: number;
  /** 测试注入 */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class RelayWsTransferTransport extends BaseTransferTransport {
  readonly info: TransferTransportInfo;

  private readonly client: RelayClient;
  private readonly gate: BufferedAmountGate;
  private readonly unsubscribeClose: () => void;

  private readonly handleBinary = (data: Buffer): void => {
    this.emitFrame(new Uint8Array(data));
  };

  constructor(client: RelayClient, options: RelayWsTransportOptions) {
    super();
    this.client = client;
    this.info = {
      kind: 'websocket-relay',
      sessionId: options.sessionId,
      maxMessageSize: options.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE,
      ordered: true,
      reliable: true,
    };
    this.gate = new BufferedAmountGate({
      getBufferedAmount: () => client.getBufferedAmount(),
      highWater: options.highWater ?? DEFAULT_HIGH_WATER,
      pollMs: options.pollMs ?? DEFAULT_POLL_MS,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      isOpen: () => this.isOpen(),
      ...(options.now ? { now: options.now } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });

    client.onBinary(this.handleBinary);
    this.unsubscribeClose = client.onConnectionClose((error) => {
      // 走 close() 以便解除 onBinary/关闭订阅；重复关闭是幂等的。
      void this.close(error?.message || '控制连接已关闭');
    });
  }

  isOpen(): boolean {
    return !this.isClosed && this.client.isConnected();
  }

  getBufferedAmount(): number {
    return this.client.getBufferedAmount();
  }

  async waitForCapacity(requiredBytes: number, signal?: AbortSignal): Promise<void> {
    await this.gate.waitForCapacity(requiredBytes, signal);
  }

  async sendFrame(frame: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (frame.byteLength > this.info.maxMessageSize) {
      throw new TransferTransportError('frame-too-large', '二进制帧超过最大长度');
    }
    await this.waitForCapacity(frame.byteLength, signal);
    if (!this.isOpen()) {
      throw new TransferTransportError('closed', '控制连接已关闭');
    }
    // ws 的 Buffer 载荷自动按二进制帧发送；发送失败说明连接已不可用
    if (!this.client.sendRaw(Buffer.from(frame))) {
      throw new TransferTransportError('closed', '控制连接已关闭');
    }
  }

  protected onCloseTransport(): void {
    this.gate.dispose();
    this.client.offBinary(this.handleBinary);
    this.unsubscribeClose();
  }
}
