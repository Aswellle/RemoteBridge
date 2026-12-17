/**
 * Transfer 发送窗口 / 水位控制（browser-neutral）
 *
 * 各 transport（WebRTC DataChannel、WSS Relay）都要回答同一个问题：
 * “现在还能不能再塞一帧进发送缓冲？” 以前每个适配器各写一份轮询循环，
 * 轮询间隔和超时语义不一致，也容易在低水位时继续高频空转。
 *
 * 这里的 gate 统一语义：
 * - 高水位：`bufferedAmount + requiredBytes > highWater` 时暂停发送；
 * - 低水位：默认 `highWater / 2`，底层支持 low-watermark 回调时由事件唤醒，
 *   否则用 pollMs 轮询兜底；
 * - 关闭、AbortSignal、超时必须退出等待，绝不无限挂起。
 */

import { TransferTransportError } from './transport';

export interface BufferedAmountGateOptions {
  /** 读取当前发送缓冲字节数 */
  getBufferedAmount: () => number;
  /** 高水位（字节）；超过即暂停 */
  highWater: number;
  /** 低水位（字节），默认 highWater / 2 */
  lowWater?: number;
  /** 轮询间隔；底层支持低水位回调时仅作兜底 */
  pollMs?: number;
  /** 等待容量上限，默认 30s */
  timeoutMs?: number;
  /** 底层连接是否仍可用 */
  isOpen: () => boolean;
  /**
   * 订阅底层低水位事件（RTCDataChannel.bufferedamountlow /
   * node-datachannel onBufferedAmountLow）。返回取消订阅函数。
   */
  onLowWatermark?: (handler: () => void) => () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_FLOW_HIGH_WATER = 4 * 1024 * 1024;
export const DEFAULT_FLOW_POLL_MS = 25;
export const DEFAULT_FLOW_TIMEOUT_MS = 30_000;

export class BufferedAmountGate {
  readonly highWater: number;
  readonly lowWater: number;

  private readonly options: BufferedAmountGateOptions;
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private lowHandlers = new Set<() => void>();
  private unsubscribeLow: (() => void) | null = null;
  private disposed = false;
  constructor(options: BufferedAmountGateOptions) {
    this.options = options;
    this.highWater = options.highWater;
    this.lowWater = options.lowWater ?? Math.floor(options.highWater / 2);
    this.pollMs = options.pollMs ?? DEFAULT_FLOW_POLL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep
      ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /** 当前缓冲是否已超过高水位（含即将发送的 requiredBytes）。 */
  hasCapacity(requiredBytes = 0): boolean {
    return this.options.getBufferedAmount() + Math.max(0, requiredBytes) <= this.highWater;
  }

  /**
   * 等待到可以再发送 requiredBytes 字节。
   * 失败抛 TransferTransportError（closed / capacity-timeout / aborted）。
   */
  async waitForCapacity(requiredBytes = 0, signal?: AbortSignal): Promise<void> {
    if (this.disposed) {
      throw new TransferTransportError('closed', '传输已关闭');
    }
    if (signal?.aborted) {
      throw new TransferTransportError('aborted', '等待发送容量已中止');
    }
    if (this.hasCapacity(requiredBytes)) {
      if (!this.options.isOpen()) {
        throw new TransferTransportError('closed', 'DataChannel 已关闭');
      }
      return;
    }

    const startedAt = this.now();
    this.subscribeLowWatermark();

    try {
      while (!this.hasCapacity(requiredBytes)) {
        if (this.disposed) {
          throw new TransferTransportError('closed', '传输已关闭');
        }
        if (signal?.aborted) {
          throw new TransferTransportError('aborted', '等待发送容量已中止');
        }
        if (!this.options.isOpen()) {
          throw new TransferTransportError('closed', 'DataChannel 已关闭');
        }
        if (this.now() - startedAt >= this.timeoutMs) {
          throw new TransferTransportError('capacity-timeout', 'DataChannel 发送缓冲长时间未释放');
        }
        await this.waitForWakeup(signal);
      }
    } finally {
      this.unsubscribeLowWatermark();
    }

    if (signal?.aborted) {
      throw new TransferTransportError('aborted', '等待发送容量已中止');
    }
    if (!this.options.isOpen()) {
      throw new TransferTransportError('closed', 'DataChannel 已关闭');
    }
  }

  /**
   * 释放底层订阅（transport.close 时调用）。
   * 正在等待容量的调用方立即以 closed 失败，避免 close 后仍挂起到超时。
   */
  dispose(): void {
    this.disposed = true;
    this.unsubscribeLowWatermark();
    const handlers = [...this.lowHandlers];
    this.lowHandlers.clear();
    for (const handler of handlers) {
      try {
        handler();
      } catch {
        // ignore
      }
    }
  }

  private subscribeLowWatermark(): void {
    if (this.unsubscribeLow || !this.options.onLowWatermark) return;
    this.unsubscribeLow = this.options.onLowWatermark(() => {
      for (const handler of [...this.lowHandlers]) {
        try {
          handler();
        } catch {
          // 单个等待者异常不影响其他等待者
        }
      }
    });
  }

  private unsubscribeLowWatermark(): void {
    this.unsubscribeLow?.();
    this.unsubscribeLow = null;
  }

  /** 低水位事件或 pollMs 轮询，先到者唤醒 */
  private waitForWakeup(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        this.lowHandlers.delete(onLow);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onLow = () => finish(resolve);
      const onAbort = () => finish(() => reject(
        new TransferTransportError('aborted', '等待发送容量已中止'),
      ));

      this.lowHandlers.add(onLow);
      signal?.addEventListener('abort', onAbort, { once: true });
      void this.sleep(this.pollMs).then(() => finish(resolve));
    });
  }
}
