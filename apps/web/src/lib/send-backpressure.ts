/**
 * Client-side WS send backpressure.
 *
 * 浏览器 WebSocket 没有 drain 事件；持续 send 会把数据堆在 bufferedAmount 里。
 * 大文件上传时按高水位等待，避免慢连接下整份文件堆进浏览器内存。
 *
 * 实际等待逻辑在 shared 的 `BufferedAmountGate`：这里只保留历史上的
 * “结果枚举”接口，避免调用方各写一套水位判断。
 */

import { BufferedAmountGate, TransferTransportError } from '@remotebridge/shared';

export const SEND_BUFFER_HIGH_WATER = 4 * 1024 * 1024;
export const SEND_BUFFER_POLL_MS = 50;
export const SEND_BUFFER_TIMEOUT_MS = 30_000;

export type SendCapacityResult = 'ready' | 'closed' | 'timeout' | 'aborted';

export async function waitForSendCapacity(params: {
  getBufferedAmount: () => number;
  isOpen: () => boolean;
  signal?: AbortSignal;
  highWater?: number;
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<SendCapacityResult> {
  if (params.signal?.aborted) return 'aborted';

  const gate = new BufferedAmountGate({
    getBufferedAmount: params.getBufferedAmount,
    highWater: params.highWater ?? SEND_BUFFER_HIGH_WATER,
    pollMs: params.pollMs ?? SEND_BUFFER_POLL_MS,
    timeoutMs: params.timeoutMs ?? SEND_BUFFER_TIMEOUT_MS,
    isOpen: params.isOpen,
    ...(params.now ? { now: params.now } : {}),
    ...(params.sleep ? { sleep: params.sleep } : {}),
  });

  try {
    await gate.waitForCapacity(0, params.signal);
    return 'ready';
  } catch (err) {
    if (err instanceof TransferTransportError) {
      if (err.code === 'aborted') return 'aborted';
      if (err.code === 'capacity-timeout') return 'timeout';
      return 'closed';
    }
    throw err;
  } finally {
    gate.dispose();
  }
}
