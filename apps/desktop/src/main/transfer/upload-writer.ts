/**
 * Host 上传写盘 processor（transport-neutral）
 *
 * Legacy WS 上传与后续 DataChannel 上传共用同一套临时文件写入语义：
 * - 内核缓冲区满时等待 drain，并对 drain/close 设置有限超时，避免永久挂起；
 * - 关闭写入流后等待 OS 句柄释放（Windows 上 rename 前必需）。
 *
 * 路径分配、冲突策略、hash、quota、resume sidecar 仍由调用方（handlers.ts）
 * 负责，本模块只处理字节写入与流生命周期。
 */
import type { WriteStream } from 'node:fs';

const DRAIN_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 30_000;

/** 写入一块数据；缓冲区满时等待 drain（超时后继续，由调用方最终校验字节数）。 */
export async function writeChunkToStream(
  stream: WriteStream,
  chunk: Buffer,
): Promise<void> {
  if (!stream || stream.destroyed) {
    throw new Error('上传写入流不可用');
  }
  if (!stream.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve(); // proceed even if drain times out
        }
      }, DRAIN_TIMEOUT_MS);

      const cleanup = () => {
        clearTimeout(timer);
        stream.removeListener('drain', onDrain);
        stream.removeListener('error', onError);
        stream.removeListener('close', onClose);
      };

      const onDrain = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(); // stream closed, proceed
      };

      stream.once('drain', onDrain);
      stream.once('error', onError);
      stream.once('close', onClose);
    });
  }
}

/** 结束写入流并等待句柄释放；流已销毁时直接返回。 */
export async function closeWriteStream(stream: WriteStream): Promise<void> {
  if (!stream || stream.destroyed) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('关闭上传写入流超时'));
      }
    }, CLOSE_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    stream.once('error', onError);
    stream.once('close', onClose);

    stream.end();
  });
}
