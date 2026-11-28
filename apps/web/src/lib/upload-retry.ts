import type { UploadCategory, UploadConflictPolicy } from '@remotebridge/shared';

/**
 * 失败上传的重试文件表。
 *
 * `sendFile` 结束后 File 对象就没有别的持有者了；为了在传输中心提供「重试」，
 * 失败时在这里保留引用。只保存在内存（页面刷新即丢失），有条数与时间上限，
 * 用户退出会话时清空。
 */

export interface RetryableUploadOptions {
  targetCategory?: UploadCategory;
  conflictPolicy?: UploadConflictPolicy;
}

export interface RetryableUpload {
  file: File;
  options?: RetryableUploadOptions;
}

export const UPLOAD_RETRY_TTL_MS = 10 * 60 * 1000;
export const MAX_RETRYABLE_UPLOADS = 10;

interface RetryEntry extends RetryableUpload {
  expiresAt: number;
}

const retryableUploads = new Map<string, RetryEntry>();

function pruneExpired(now: number = Date.now()): void {
  for (const [uploadId, entry] of retryableUploads) {
    if (entry.expiresAt <= now) {
      retryableUploads.delete(uploadId);
    }
  }
}

/** 记录一个可重试的失败上传（保留 File 引用） */
export function rememberRetryableUpload(
  uploadId: string,
  file: File,
  options?: RetryableUploadOptions,
): void {
  pruneExpired();
  retryableUploads.delete(uploadId);

  while (retryableUploads.size >= MAX_RETRYABLE_UPLOADS) {
    const oldest = retryableUploads.keys().next().value;
    if (!oldest) break;
    retryableUploads.delete(oldest);
  }

  retryableUploads.set(uploadId, {
    file,
    options,
    expiresAt: Date.now() + UPLOAD_RETRY_TTL_MS,
  });
}

export function hasRetryableUpload(uploadId: string): boolean {
  pruneExpired();
  return retryableUploads.has(uploadId);
}

/** 取出并移除重试文件；同一失败任务只能重试一次，再次失败会重新登记 */
export function takeRetryableUpload(uploadId: string): RetryableUpload | undefined {
  pruneExpired();
  const entry = retryableUploads.get(uploadId);
  if (!entry) return undefined;
  retryableUploads.delete(uploadId);
  return { file: entry.file, options: entry.options };
}

export function clearRetryableUploads(): void {
  retryableUploads.clear();
}

/** 仅测试使用 */
export function retryableUploadCountForTests(): number {
  pruneExpired();
  return retryableUploads.size;
}
