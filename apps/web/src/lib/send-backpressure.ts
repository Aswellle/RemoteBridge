/**
 * Client-side WS send backpressure.
 *
 * 浏览器 WebSocket 没有 drain 事件；持续 send 会把数据堆在 bufferedAmount 里。
 * 大文件上传时按高水位等待，避免慢连接下整份文件堆进浏览器内存。
 */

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
  const highWater = params.highWater ?? SEND_BUFFER_HIGH_WATER;
  const pollMs = params.pollMs ?? SEND_BUFFER_POLL_MS;
  const timeoutMs = params.timeoutMs ?? SEND_BUFFER_TIMEOUT_MS;
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();

  if (params.signal?.aborted) return 'aborted';

  while (params.getBufferedAmount() > highWater) {
    if (params.signal?.aborted) return 'aborted';
    if (!params.isOpen()) return 'closed';
    if (now() - startedAt >= timeoutMs) return 'timeout';
    await sleep(pollMs);
  }
  if (params.signal?.aborted) return 'aborted';
  return params.isOpen() ? 'ready' : 'closed';
}
