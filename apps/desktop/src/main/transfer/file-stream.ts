/**
 * Host 文件范围读取服务（transport-neutral）
 *
 * Legacy WS 隧道与后续 WebRTC DataChannel 共用同一套：
 * - 按固定分块大小顺序读取 FileHandle（不含路径校验/令牌逻辑，安全边界仍在调用方）；
 * - 每块发送前可等待发送容量；
 * - 支持 AbortSignal 中止；
 * - 计算 seq / eof / 已发送字节，供调用方编码具体传输帧。
 *
 * 本模块不接触网络 API，也不把整个文件读入内存。
 */
import type { FileHandle } from 'node:fs/promises';

export interface StreamFileRangeParams {
  handle: FileHandle;
  /** 起始偏移（含） */
  start: number;
  /** 结束偏移（含） */
  end: number;
  chunkSize: number;
  signal: AbortSignal;
  /**
   * 发送一块数据。返回 false 表示发送端已不可用，停止继续读盘。
   */
  sendChunk: (
    chunk: Buffer,
    meta: { seq: number; eof: boolean; sentBytes: number },
  ) => Promise<boolean> | boolean;
  /**
   * 每块读取后、发送前调用（例如等待发送缓冲）。
   * 返回 false 表示发送端已不可用；抛错按读取失败处理。
   */
  beforeChunk?: () => Promise<boolean> | boolean;
}

export interface StreamFileRangeResult {
  sentBytes: number;
  /** 已发送覆盖整个请求范围的 eof 帧 */
  completed: boolean;
  aborted: boolean;
  /** beforeChunk 或 sendChunk 报告发送端不可用 */
  sendFailed: boolean;
}

export async function streamFileRange(
  params: StreamFileRangeParams,
): Promise<StreamFileRangeResult> {
  const { handle, start, end, chunkSize, signal, sendChunk, beforeChunk } = params;
  const rangeLength = end >= start ? end - start + 1 : 0;

  if (rangeLength === 0 || signal.aborted) {
    return {
      sentBytes: 0,
      completed: false,
      aborted: signal.aborted,
      sendFailed: false,
    };
  }

  const stream = handle.createReadStream({ start, end, highWaterMark: chunkSize });
  const onAbort = () => {
    stream.destroy();
  };
  signal.addEventListener('abort', onAbort);

  let sentBytes = 0;
  let seq = 0;
  let sendFailed = false;

  try {
    try {
      for await (const rawChunk of stream) {
        if (signal.aborted) break;

        if (beforeChunk) {
          const ready = await beforeChunk();
          if (!ready) {
            sendFailed = !signal.aborted;
            break;
          }
        }
        if (signal.aborted) break;

        const chunk = rawChunk as Buffer;
        sentBytes += chunk.length;
        const currentSeq = seq++;
        const eof = sentBytes >= rangeLength;

        const sent = await sendChunk(chunk, { seq: currentSeq, eof, sentBytes });
        if (!sent) {
          sendFailed = true;
          break;
        }
        if (eof) break;
      }
    } catch (err) {
      // 主动 abort 会 destroy 读取流，Node 可能抛 ERR_STREAM_PREMATURE_CLOSE；
      // 这是预期的取消路径，不应作为读取失败向上传播。
      if (!signal.aborted) throw err;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!stream.destroyed) {
      stream.destroy();
    }
  }

  return {
    sentBytes,
    completed: sentBytes >= rangeLength,
    aborted: signal.aborted,
    sendFailed,
  };
}
