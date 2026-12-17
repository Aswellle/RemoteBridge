/**
 * 页面刷新后的下载恢复元数据
 *
 * 下载数据本身留在 OPFS 暂存里（`opfs-staging.ts`），这里只记录「哪个
 * downloadId 对应 Host 上的哪个文件、身份是什么」。刷新后据此：
 *
 * 1. 把下载条目重新放回 TransferCenter；
 * 2. 用原 downloadId 作为 requestId 重新申请授权，Host 按 Range 从暂存
 *    已写入的位置继续；
 * 3. 身份（大小/ETag）与暂存记录不一致时丢弃暂存，从头下载。
 *
 * 用 sessionStorage 而不是 localStorage：下载任务属于当前标签页，换标签页
 * 不应该看到另一页未完成的下载。
 */
import type { DownloadSink } from './download-sink';

export interface PersistedDownload {
  downloadId: string;
  fileName: string;
  filePath: string;
  fileSize: number;
  etag?: string;
  lastModified?: string;
  sessionId: string;
  updatedAt: number;
}

const STORAGE_KEY = 'rb-pending-downloads';
/** 与 OPFS 暂存的 TTL 对齐：暂存已过期就没有恢复的意义 */
export const PERSISTED_DOWNLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PERSISTED_DOWNLOADS = 20;

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isPersistedDownload(value: unknown): value is PersistedDownload {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.downloadId === 'string' &&
    typeof v.fileName === 'string' &&
    typeof v.filePath === 'string' &&
    typeof v.fileSize === 'number' &&
    typeof v.sessionId === 'string' &&
    typeof v.updatedAt === 'number' &&
    (v.etag === undefined || typeof v.etag === 'string') &&
    (v.lastModified === undefined || typeof v.lastModified === 'string')
  );
}

function readAll(): PersistedDownload[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPersistedDownload);
  } catch {
    return [];
  }
}

function writeAll(records: PersistedDownload[]): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (records.length === 0) {
      storage.removeItem(STORAGE_KEY);
      return;
    }
    storage.setItem(STORAGE_KEY, JSON.stringify(records));
  } catch {
    // 配额/隐私模式失败不影响下载本身
  }
}

function pruneExpired(
  records: PersistedDownload[],
  now: number,
): PersistedDownload[] {
  return records.filter((record) => now - record.updatedAt <= PERSISTED_DOWNLOAD_TTL_MS);
}

export function persistDownload(record: Omit<PersistedDownload, 'updatedAt'>): void {
  const now = Date.now();
  const records = pruneExpired(readAll(), now)
    .filter((r) => r.downloadId !== record.downloadId);
  records.push({ ...record, updatedAt: now });
  writeAll(records.slice(Math.max(0, records.length - MAX_PERSISTED_DOWNLOADS)));
}

export function loadPersistedDownloads(
  sessionId: string | null,
  now: number = Date.now(),
): PersistedDownload[] {
  const records = pruneExpired(readAll(), now);
  writeAll(records);
  if (!sessionId) return [];
  return records.filter((record) => record.sessionId === sessionId);
}

export function removePersistedDownload(downloadId: string): void {
  writeAll(readAll().filter((record) => record.downloadId !== downloadId));
}

export function clearPersistedDownloads(): void {
  writeAll([]);
}

/**
 * 已写入字节数：用于判断「刷新后还能不能接着下」。
 *
 * 暂存不存在（用户清理了浏览器数据）时返回 0，调用方应重新完整下载。
 */
export function stagedBytes(sink: DownloadSink | undefined): number {
  return sink?.bytesWritten ?? 0;
}
