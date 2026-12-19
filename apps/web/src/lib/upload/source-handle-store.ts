/**
 * 上传源文件句柄持久化（File System Access）
 *
 * 刷新会丢掉 `File` 对象，而 Host 侧仍保留已写入的临时文件。若用户是通过
 * File System Access 选择/拖入的文件，浏览器可以持久化它的句柄：刷新后
 * 重新拿到同一个文件，自动续传，不必让用户再选一次。
 *
 * 限制与取舍：
 * - 只有 `showOpenFilePicker` / `getAsFileSystemHandle` 提供的文件才有句柄，
 *   `<input type=file>` 没有，这条路径仍走「重新选择同一文件」的既有流程；
 * - 句柄权限在浏览器重启后通常退回 `prompt`，重新申请必须发生在用户手势里，
 *   所以这里只提供查询与申请两个原语，由 UI 决定时机；
 * - 句柄是不可信的持久化数据，读回后必须校验文件名与大小，不匹配就当作没有。
 */
import { UPLOAD_RESUME_TTL_MS } from '@remotebridge/shared';
import { logger } from '../logger';

export const SOURCE_HANDLE_DB = 'rb-upload-sources';
export const SOURCE_HANDLE_STORE = 'sources';
/** 与 Host 的暂停上传保留期、上传恢复记录共用同一常量，三者不会各自漂移 */
export const SOURCE_HANDLE_TTL_MS = UPLOAD_RESUME_TTL_MS;

export type SourceHandlePermission = 'granted' | 'denied' | 'prompt';

/** 仅声明本模块用到的 FileSystemFileHandle 能力 */
export interface SourceHandle {
  readonly name?: string;
  getFile(): Promise<File>;
  queryPermission?(options?: { mode?: 'read' | 'readwrite' }): Promise<SourceHandlePermission>;
  requestPermission?(options?: { mode?: 'read' | 'readwrite' }): Promise<SourceHandlePermission>;
}

export interface SourceHandleRecord {
  uploadId: string;
  fileName: string;
  fileSize: number;
  handle: SourceHandle;
  updatedAt: number;
}

export interface SourceHandleStore {
  get(uploadId: string): Promise<SourceHandleRecord | null>;
  put(record: SourceHandleRecord): Promise<void>;
  delete(uploadId: string): Promise<void>;
  list(): Promise<SourceHandleRecord[]>;
}

/** 带有 FileSystemHandle 的文件（Chrome 会在 File 上挂 handle 属性） */
interface FileWithHandle extends File {
  handle?: SourceHandle;
}

export function createMemorySourceHandleStore(): SourceHandleStore {
  const records = new Map<string, SourceHandleRecord>();
  return {
    async get(uploadId) {
      const record = records.get(uploadId);
      return record ? { ...record } : null;
    },
    async put(record) {
      records.set(record.uploadId, { ...record });
    },
    async delete(uploadId) {
      records.delete(uploadId);
    },
    async list() {
      return [...records.values()].map((record) => ({ ...record }));
    },
  };
}

export async function createIndexedDbSourceHandleStore(
  factory: IDBFactory | undefined = typeof indexedDB !== 'undefined' ? indexedDB : undefined,
): Promise<SourceHandleStore> {
  if (!factory) return createMemorySourceHandleStore();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(SOURCE_HANDLE_DB, 1);
    request.onupgradeneeded = () => {
      const handle = request.result;
      if (!handle.objectStoreNames.contains(SOURCE_HANDLE_STORE)) {
        handle.createObjectStore(SOURCE_HANDLE_STORE, { keyPath: 'uploadId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const run = <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const tx = db.transaction(SOURCE_HANDLE_STORE, mode);
      const request = fn(tx.objectStore(SOURCE_HANDLE_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

  return {
    async get(uploadId) {
      const value = await run<SourceHandleRecord | undefined>('readonly', (s) => s.get(uploadId));
      return value ?? null;
    },
    async put(record) {
      await run('readwrite', (s) => s.put(record));
    },
    async delete(uploadId) {
      await run('readwrite', (s) => s.delete(uploadId));
    },
    async list() {
      return (await run<SourceHandleRecord[]>('readonly', (s) => s.getAll())) ?? [];
    },
  };
}

let storeOverride: SourceHandleStore | null = null;
let storePromise: Promise<SourceHandleStore> | null = null;

/** Test-only: 注入存储实现；传 null 恢复默认 */
export function setSourceHandleStoreForTests(store: SourceHandleStore | null): void {
  storeOverride = store;
  storePromise = null;
}

async function getStore(): Promise<SourceHandleStore> {
  if (storeOverride) return storeOverride;
  if (!storePromise) {
    storePromise = createIndexedDbSourceHandleStore().catch((err) => {
      logger.info('上传源句柄存储不可用，使用内存实现', err);
      return createMemorySourceHandleStore();
    });
  }
  return storePromise;
}

/** 从 File 上取句柄；`<input type=file>` 选出的文件没有该属性 */
export function getSourceHandle(file: File): SourceHandle | null {
  const handle = (file as FileWithHandle).handle;
  return handle && typeof handle.getFile === 'function' ? handle : null;
}

export function isSourceHandleExpired(
  record: SourceHandleRecord,
  now: number = Date.now(),
): boolean {
  return now - record.updatedAt > SOURCE_HANDLE_TTL_MS;
}

export async function persistSourceHandle(record: {
  uploadId: string;
  fileName: string;
  fileSize: number;
  handle: SourceHandle;
}): Promise<void> {
  try {
    const store = await getStore();
    await store.put({ ...record, updatedAt: Date.now() });
  } catch (err) {
    logger.info('保存上传源句柄失败', err);
  }
}

export async function loadSourceHandle(uploadId: string): Promise<SourceHandleRecord | null> {
  try {
    const store = await getStore();
    const record = await store.get(uploadId);
    if (!record) return null;
    if (isSourceHandleExpired(record)) {
      await store.delete(uploadId).catch(() => {});
      return null;
    }
    return record;
  } catch (err) {
    logger.info('读取上传源句柄失败', err);
    return null;
  }
}

export async function removeSourceHandle(uploadId: string): Promise<void> {
  try {
    const store = await getStore();
    await store.delete(uploadId);
  } catch (err) {
    logger.info('删除上传源句柄失败', err);
  }
}

export async function pruneSourceHandles(now: number = Date.now()): Promise<number> {
  const store = await getStore();
  const records = await store.list();
  let removed = 0;
  for (const record of records) {
    if (!isSourceHandleExpired(record, now)) continue;
    await store.delete(record.uploadId);
    removed++;
  }
  return removed;
}

/** 只查询权限；返回 `granted` 才能在没有用户手势时直接 getFile() */
export async function querySourcePermission(handle: SourceHandle): Promise<SourceHandlePermission> {
  if (!handle.queryPermission) return 'granted';
  try {
    return await handle.queryPermission({ mode: 'read' });
  } catch {
    return 'prompt';
  }
}

/** 在用户手势中申请权限 */
export async function requestSourcePermission(handle: SourceHandle): Promise<boolean> {
  const current = await querySourcePermission(handle);
  if (current === 'granted') return true;
  if (!handle.requestPermission) return false;
  try {
    return (await handle.requestPermission({ mode: 'read' })) === 'granted';
  } catch {
    return false;
  }
}

/**
 * 尽力从持久化句柄恢复上传源文件。
 *
 * 只接受权限已授予的句柄（不申请，调用方若在用户手势里可先
 * `requestSourcePermission`），并校验文件名与大小；任何不匹配都返回
 * `null`，由 UI 退回「重新选择文件」。
 */
export async function restoreSourceFile(
  record: SourceHandleRecord,
): Promise<File | null> {
  const permission = await querySourcePermission(record.handle);
  if (permission !== 'granted') return null;
  try {
    const file = await record.handle.getFile();
    if (file.name !== record.fileName || file.size !== record.fileSize) {
      logger.info('上传源文件与记录不一致，放弃自动恢复', {
        uploadId: record.uploadId,
        expected: record.fileName,
        actual: file.name,
      });
      return null;
    }
    return file;
  } catch (err) {
    logger.info('读取上传源文件失败', err);
    return null;
  }
}
