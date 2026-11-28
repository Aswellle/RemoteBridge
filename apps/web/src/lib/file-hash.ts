/**
 * 上传前计算文件 SHA-256。
 *
 * 按固定大小切片读取，避免把整份文件读入内存（Web Crypto 的
 * `crypto.subtle.digest` 只接受完整 BufferSource，大文件会额外占用
 * 与文件同样大的内存）。分块之间主动让出事件循环，避免长时间阻塞 UI。
 */
import { createSha256, MAX_UPLOAD_FILE_BYTES } from '@remotebridge/shared';

const HASH_CHUNK_BYTES = 256 * 1024;

export interface HashFileOptions {
  /** 中止哈希（例如用户在传输中心取消上传） */
  signal?: AbortSignal;
  /** 已哈希字节数回调，用于进度展示 */
  onProgress?: (hashedBytes: number, totalBytes: number) => void;
}

export class FileTooLargeError extends Error {
  constructor(readonly size: number) {
    super(`文件大小 ${size} 超过上限 ${MAX_UPLOAD_FILE_BYTES}`);
    this.name = 'FileTooLargeError';
  }
}

/**
 * 计算 Blob/File 的 SHA-256（小写 hex）。
 * 超过 Host 单文件上限时直接抛 FileTooLargeError，避免先读几 GB 再做必然失败的哈希。
 */
export async function hashFileSha256(file: Blob, options: HashFileOptions = {}): Promise<string> {
  if (file.size > MAX_UPLOAD_FILE_BYTES) {
    throw new FileTooLargeError(file.size);
  }

  const hasher = createSha256();
  const total = file.size;
  let offset = 0;

  while (offset < total) {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const end = Math.min(offset + HASH_CHUNK_BYTES, total);
    const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    hasher.update(chunk);
    offset = end;
    options.onProgress?.(offset, total);
  }

  return hasher.digestHex();
}
