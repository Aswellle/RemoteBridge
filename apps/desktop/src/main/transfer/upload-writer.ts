/**
 * Host 上传写盘 processor（transport-neutral）
 *
 * Legacy WS 上传与 DataChannel 上传共用同一套临时文件写入语义：
 * - 内核缓冲区满时等待 drain；超时、流被关闭或出错都必须 reject，
 *   绝不把“等待失败”当成写入成功继续追加；
 * - 关闭写入流后等待 OS 句柄释放（Windows 上 rename 前必需）。
 *
 * 路径分配、冲突策略、hash、quota、resume sidecar 仍由调用方（handlers.ts）
 * 负责，本模块只处理字节写入与流生命周期。
 */
import { fdatasync } from 'node:fs';
import { promisify } from 'node:util';
import type { WriteStream } from 'node:fs';

const fdatasyncAsync = promisify(fdatasync);

const DRAIN_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 30_000;

export type UploadWriteErrorCode =
  | 'WRITE_BACKPRESSURE_TIMEOUT'
  | 'WRITE_STREAM_CLOSED'
  | 'WRITE_STREAM_ERROR';

/**
 * 写盘失败：携带稳定错误码，调用方据此进入可恢复的暂停/失败状态，
 * 而不是继续向已失效的流追加数据。
 */
export class UploadWriteError extends Error {
  readonly code: UploadWriteErrorCode;

  constructor(code: UploadWriteErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UploadWriteError';
    this.code = code;
  }
}

/** 从任意错误里取出上传写盘错误码（非写盘错误返回 undefined）。 */
export function uploadWriteErrorCode(err: unknown): UploadWriteErrorCode | undefined {
  return err instanceof UploadWriteError ? err.code : undefined;
}

/**
 * 写入一块数据；缓冲区满时等待 drain。
 * 无论 write() 返回值如何，都必须等待写入回调确认数据已交给内核，
 * 否则后续 syncWriteStream + journal 的 durableOffset 可能领先于实际写入。
 * drain 超时、流关闭或流错误都会 reject，调用方必须停止后续写入。
 */
export async function writeChunkToStream(
  stream: WriteStream,
  chunk: Buffer,
  options: { drainTimeoutMs?: number } = {},
): Promise<void> {
  if (!stream || stream.destroyed) {
    throw new UploadWriteError('WRITE_STREAM_CLOSED', '上传写入流不可用');
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let writeDone = false;
    let drainDone = false;

    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener('drain', onDrain);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const maybeResolve = () => {
      if (writeDone && drainDone) settle(resolve);
    };

    const timer = setTimeout(() => {
      settle(() => reject(new UploadWriteError(
        'WRITE_BACKPRESSURE_TIMEOUT',
        '等待上传写入流 drain 超时',
      )));
    }, options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);

    const onDrain = () => {
      drainDone = true;
      maybeResolve();
    };

    const onError = (err: Error) => {
      settle(() => reject(new UploadWriteError(
        'WRITE_STREAM_ERROR',
        '上传写入流出错: ' + err.message,
        { cause: err },
      )));
    };

    const onClose = () => {
      settle(() => reject(new UploadWriteError('WRITE_STREAM_CLOSED', '上传写入流已关闭')));
    };

    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);

    // 监听器先挂载再调用 write：同步/异步错误都不会漏掉。
    const flushed = stream.write(chunk, (err?: Error | null) => {
      if (err) {
        onError(err);
        return;
      }
      writeDone = true;
      maybeResolve();
    });
    drainDone = flushed;
    maybeResolve();
  });
}

/**
 * 把已写入内核缓冲的数据刷到磁盘（fdatasync）。
 * 只有 fdatasync 成功之后，对应字节才可以写进 Transfer Journal 的
 * durableOffset —— 断电恢复只信任这个值。
 */
export async function syncWriteStream(stream: WriteStream): Promise<void> {
  if (!stream || stream.destroyed) {
    throw new UploadWriteError('WRITE_STREAM_CLOSED', '上传写入流不可用');
  }
  const fd = await resolveStreamFd(stream);
  try {
    await fdatasyncAsync(fd);
  } catch (err) {
    throw new UploadWriteError(
      'WRITE_STREAM_ERROR',
      '同步上传写入流失败: ' + (err as Error).message,
      { cause: err },
    );
  }
}

function resolveStreamFd(stream: WriteStream): Promise<number> {
  const fd = (stream as WriteStream & { fd?: number }).fd;
  if (typeof fd === 'number') return Promise.resolve(fd);
  return new Promise<number>((resolve, reject) => {
    const onOpen = (handle: number) => {
      cleanup();
      resolve(handle);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(new UploadWriteError('WRITE_STREAM_ERROR', '打开上传写入流失败: ' + err.message, { cause: err }));
    };
    const onClose = () => {
      cleanup();
      reject(new UploadWriteError('WRITE_STREAM_CLOSED', '上传写入流已关闭'));
    };
    const cleanup = () => {
      stream.removeListener('open', onOpen);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };
    stream.once('open', onOpen);
    stream.once('error', onError);
    stream.once('close', onClose);
  });
}

/** 结束写入流并等待句柄释放；流已销毁时直接返回。 */
export async function closeWriteStream(stream: WriteStream): Promise<void> {
  if (!stream || stream.destroyed) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const timer = setTimeout(() => {
      settle(() => reject(new Error('关闭上传写入流超时')));
    }, CLOSE_TIMEOUT_MS);

    const onError = (err: Error) => {
      settle(() => reject(new UploadWriteError(
        'WRITE_STREAM_ERROR',
        '关闭上传写入流失败: ' + err.message,
        { cause: err },
      )));
    };

    const onClose = () => settle(resolve);

    stream.once('error', onError);
    stream.once('close', onClose);

    stream.end();
  });
}
