import { UPLOAD_RESUME_TTL_MS, type UploadCategory, type UploadConflictPolicy } from '@remotebridge/shared';

/**
 * 页面刷新后的上传恢复元数据。
 *
 * File 对象无法跨页面存活，但 Host 在断连后会保留临时文件一段时间。
 * 这里把 uploadId/文件名/大小/摘要等写入 sessionStorage（仅当前标签页），
 * 刷新后提示用户重新选择同一文件，再由 Host 校验续传位置与摘要。
 */

export interface PersistedUpload {
  uploadId: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  category: UploadCategory;
  targetCategory?: UploadCategory;
  conflictPolicy?: UploadConflictPolicy;
  digest: string;
  sessionId: string;
  createdAt: number;
}

const STORAGE_KEY = 'rb-pending-uploads';
// 与 Host 的暂停上传保留期对齐：记录留得比 Host 久，只会让提示条引导用户
// 去做一次注定失败的恢复
export const PERSISTED_UPLOAD_TTL_MS = UPLOAD_RESUME_TTL_MS;
export const MAX_PERSISTED_UPLOADS = 10;

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    // 隐私模式/禁用存储时静默降级为不支持刷新恢复
    return null;
  }
}

function isPersistedUpload(value: unknown): value is PersistedUpload {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.uploadId === 'string' &&
    typeof v.fileName === 'string' &&
    typeof v.fileSize === 'number' &&
    typeof v.mimeType === 'string' &&
    typeof v.category === 'string' &&
    typeof v.digest === 'string' &&
    typeof v.sessionId === 'string' &&
    typeof v.createdAt === 'number' &&
    (v.targetCategory === undefined || typeof v.targetCategory === 'string') &&
    (v.conflictPolicy === undefined || typeof v.conflictPolicy === 'string')
  );
}

function readAll(): PersistedUpload[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPersistedUpload);
  } catch {
    return [];
  }
}

function writeAll(records: PersistedUpload[]): void {
  const storage = getStorage();
  if (!storage) return;
  let changed = false;
  try {
    const next = records.length === 0 ? null : JSON.stringify(records);
    // 只有内容真的变了才通知：loadPersistedUploads 会顺手回写一次（清理过期项），
    // 无条件通知会让订阅方在「读取 → 回写 → 再读取」之间自激
    changed = storage.getItem(STORAGE_KEY) !== next;
    if (next === null) {
      storage.removeItem(STORAGE_KEY);
    } else {
      storage.setItem(STORAGE_KEY, next);
    }
  } catch {
    // 配额/隐私模式失败不影响上传本身
    return;
  }
  // 通知订阅者：恢复面板据此重新读取，否则上传完成（记录被删）后
  // 仍会按挂载时的快照渲染「等待恢复」
  if (!changed) return;
  revision += 1;
  for (const listener of listeners) listener();
}

/**
 * 记录集的变更版本号。
 *
 * sessionStorage 没有变更事件，而恢复面板需要感知「这条上传已经结束、
 * 记录已被删除」。用 `useSyncExternalStore` 订阅这个版本号即可，
 * 不必轮询，也不用把恢复逻辑塞进 React 状态。
 */
let revision = 0;
const listeners = new Set<() => void>();

export function getPersistedUploadsRevision(): number {
  return revision;
}

export function subscribePersistedUploads(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function pruneExpired(records: PersistedUpload[], now: number = Date.now()): PersistedUpload[] {
  return records.filter((record) => now - record.createdAt <= PERSISTED_UPLOAD_TTL_MS);
}

export function persistPendingUpload(record: PersistedUpload): void {
  const records = pruneExpired(readAll()).filter((r) => r.uploadId !== record.uploadId);
  records.push(record);
  writeAll(records.slice(Math.max(0, records.length - MAX_PERSISTED_UPLOADS)));
}

export function loadPersistedUploads(
  sessionId: string | null,
  now: number = Date.now(),
): PersistedUpload[] {
  const records = pruneExpired(readAll(), now);
  // 顺带清理过期项
  writeAll(records);
  if (!sessionId) return [];
  return records.filter((record) => record.sessionId === sessionId);
}

export function removePersistedUpload(uploadId: string): void {
  const records = readAll().filter((record) => record.uploadId !== uploadId);
  writeAll(records);
}

export function clearPersistedUploads(): void {
  writeAll([]);
}

/** 选择文件的名称与大小必须与记录一致；内容差异由 Host 的 SHA-256 校验兜底 */
export function matchesPersistedUpload(
  record: PersistedUpload,
  file: { name: string; size: number },
): boolean {
  return record.fileName === file.name && record.fileSize === file.size;
}
