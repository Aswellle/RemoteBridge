/**
 * 下载目标句柄持久化（File System Access）
 *
 * `showSaveFilePicker` 只能在用户激活（点击）期间调用，而下载数据通常要等到
 * WS 响应之后才开始流动，那时激活窗口早已过期。因此策略是：
 *
 * 1. 用户点击下载时同步调用 picker 拿到目标句柄；
 * 2. 句柄写入 IndexedDB（FileSystemHandle 可结构化克隆），刷新后仍能读回；
 * 3. 数据先写 OPFS 暂存，完成时再流式拷到目标句柄——这样刷新中断也能续传；
 * 4. 句柄权限丢失（浏览器重启/隐私模式）时退回 Blob 导出，并由恢复面板
 *    在用户手势中重新申请权限。
 *
 * 句柄是不可信的持久化数据：读回后必须 queryPermission 校验，且所有失败
 * 都降级为「没有目标句柄」，绝不让下载因为句柄问题而失败。
 */
import { logger } from '../logger';

export const SAVE_TARGET_DB = 'rb-save-targets';
export const SAVE_TARGET_STORE = 'targets';
/** 与下载暂存 TTL 对齐：暂存过期后句柄也没有保留价值 */
export const SAVE_TARGET_TTL_MS = 24 * 60 * 60 * 1000;

export type SaveTargetPermission = 'granted' | 'denied' | 'prompt';

export interface SaveTargetWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: string): Promise<void>;
}

/** 仅声明本模块用到的 FileSystemFileHandle 能力 */
export interface SaveTargetHandle {
  createWritable(): Promise<SaveTargetWritable>;
  queryPermission?(options?: { mode?: 'read' | 'readwrite' }): Promise<SaveTargetPermission>;
  requestPermission?(options?: { mode?: 'read' | 'readwrite' }): Promise<SaveTargetPermission>;
}

export interface SaveTargetRecord {
  downloadId: string;
  fileName: string;
  handle: SaveTargetHandle;
  updatedAt: number;
}

export interface SaveTargetStore {
  get(downloadId: string): Promise<SaveTargetRecord | null>;
  put(record: SaveTargetRecord): Promise<void>;
  delete(downloadId: string): Promise<void>;
  list(): Promise<SaveTargetRecord[]>;
}

interface WindowWithSavePicker {
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<SaveTargetHandle>;
}

// ===== 本次会话内刚选好的句柄（picker 结果早于 READY 到达） =====
const pendingTargets = new Map<string, SaveTargetHandle>();
// 用户在保存对话框点了取消：READY 到达后不再开始下载
const cancelledTargets = new Set<string>();

export function setPendingSaveTarget(downloadId: string, handle: SaveTargetHandle): void {
  pendingTargets.set(downloadId, handle);
}

/** 取出并清除本次会话内选好的句柄 */
export function takePendingSaveTarget(downloadId: string): SaveTargetHandle | null {
  const handle = pendingTargets.get(downloadId);
  pendingTargets.delete(downloadId);
  return handle ?? null;
}

export function markSaveTargetCancelled(downloadId: string): void {
  cancelledTargets.add(downloadId);
  pendingTargets.delete(downloadId);
}

export function isSaveTargetCancelled(downloadId: string): boolean {
  return cancelledTargets.has(downloadId);
}

export function clearSaveTargetCancellation(downloadId: string): void {
  cancelledTargets.delete(downloadId);
}

export function resetPendingSaveTargetsForTests(): void {
  pendingTargets.clear();
  cancelledTargets.clear();
}

function getSavePicker(): WindowWithSavePicker['showSaveFilePicker'] {
  if (typeof window === 'undefined') return undefined;
  const picker = (window as unknown as WindowWithSavePicker).showSaveFilePicker;
  return typeof picker === 'function' ? picker : undefined;
}

export function canPickSaveTarget(): boolean {
  return getSavePicker() !== undefined;
}

/**
 * 在用户点击事件中同步发起保存位置选择。
 *
 * 必须在同一个调用栈里调用（不能在 await 之后），否则浏览器会以缺少用户
 * 激活为由抛 SecurityError。函数本身立即返回，结果通过会话内句柄表交给
 * 下载管理器。
 */
export function beginSaveTargetPick(downloadId: string, fileName: string): void {
  const picker = getSavePicker();
  if (!picker) return;
  let pending: Promise<SaveTargetHandle>;
  try {
    // 同步调用，保住用户激活；window 作为 this 是部分浏览器的要求
    pending = picker.call(window, { suggestedName: fileName });
  } catch (err) {
    logger.info('无法打开保存位置选择器，改用暂存后导出', err);
    return;
  }
  pending
    .then((handle) => {
      setPendingSaveTarget(downloadId, handle);
      void persistSaveTarget({ downloadId, fileName, handle });
    })
    .catch((err: unknown) => {
      const name = (err as { name?: string } | null)?.name;
      if (name === 'AbortError') {
        // 用户在保存对话框取消：等同于取消本次下载
        markSaveTargetCancelled(downloadId);
        return;
      }
      logger.info('保存位置选择失败，改用暂存后导出', err);
    });
}

// ===== 权限 =====

/** 只查询、不申请：申请权限必须在用户手势里进行 */
export async function querySaveTargetPermission(handle: SaveTargetHandle): Promise<SaveTargetPermission> {
  if (!handle.queryPermission) return 'granted';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'prompt';
  }
}

/** 在用户手势中申请权限；不支持权限 API 时视为可用 */
export async function requestSaveTargetPermission(handle: SaveTargetHandle): Promise<boolean> {
  const current = await querySaveTargetPermission(handle);
  if (current === 'granted') return true;
  if (!handle.requestPermission) return false;
  try {
    return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

// ===== 存储 =====

export function createMemorySaveTargetStore(): SaveTargetStore {
  const records = new Map<string, SaveTargetRecord>();
  return {
    async get(downloadId) {
      const record = records.get(downloadId);
      return record ? { ...record } : null;
    },
    async put(record) {
      records.set(record.downloadId, { ...record });
    },
    async delete(downloadId) {
      records.delete(downloadId);
    },
    async list() {
      return [...records.values()].map((record) => ({ ...record }));
    },
  };
}

export async function createIndexedDbSaveTargetStore(
  factory: IDBFactory | undefined = typeof indexedDB !== 'undefined' ? indexedDB : undefined,
): Promise<SaveTargetStore> {
  if (!factory) return createMemorySaveTargetStore();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(SAVE_TARGET_DB, 1);
    request.onupgradeneeded = () => {
      const handle = request.result;
      if (!handle.objectStoreNames.contains(SAVE_TARGET_STORE)) {
        handle.createObjectStore(SAVE_TARGET_STORE, { keyPath: 'downloadId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const run = <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const tx = db.transaction(SAVE_TARGET_STORE, mode);
      const request = fn(tx.objectStore(SAVE_TARGET_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

  return {
    async get(downloadId) {
      const value = await run<SaveTargetRecord | undefined>('readonly', (s) => s.get(downloadId));
      return value ?? null;
    },
    async put(record) {
      await run('readwrite', (s) => s.put(record));
    },
    async delete(downloadId) {
      await run('readwrite', (s) => s.delete(downloadId));
    },
    async list() {
      return (await run<SaveTargetRecord[]>('readonly', (s) => s.getAll())) ?? [];
    },
  };
}

let storeOverride: SaveTargetStore | null = null;
let storePromise: Promise<SaveTargetStore> | null = null;

/** Test-only: 注入存储实现；传 null 恢复默认 */
export function setSaveTargetStoreForTests(store: SaveTargetStore | null): void {
  storeOverride = store;
  storePromise = null;
}

async function getStore(): Promise<SaveTargetStore> {
  if (storeOverride) return storeOverride;
  if (!storePromise) {
    storePromise = createIndexedDbSaveTargetStore().catch((err) => {
      logger.info('下载目标句柄存储不可用，使用内存实现', err);
      return createMemorySaveTargetStore();
    });
  }
  return storePromise;
}

export function isSaveTargetExpired(record: SaveTargetRecord, now: number = Date.now()): boolean {
  return now - record.updatedAt > SAVE_TARGET_TTL_MS;
}

export async function persistSaveTarget(
  record: Omit<SaveTargetRecord, 'updatedAt'>,
): Promise<void> {
  try {
    const store = await getStore();
    await store.put({ ...record, updatedAt: Date.now() });
  } catch (err) {
    logger.info('保存下载目标句柄失败', err);
  }
}

export async function loadSaveTarget(downloadId: string): Promise<SaveTargetRecord | null> {
  try {
    const store = await getStore();
    const record = await store.get(downloadId);
    if (!record) return null;
    if (isSaveTargetExpired(record)) {
      await store.delete(downloadId).catch(() => {});
      return null;
    }
    return record;
  } catch (err) {
    logger.info('读取下载目标句柄失败', err);
    return null;
  }
}

export async function removeSaveTarget(downloadId: string): Promise<void> {
  pendingTargets.delete(downloadId);
  try {
    const store = await getStore();
    await store.delete(downloadId);
  } catch (err) {
    logger.info('删除下载目标句柄失败', err);
  }
}

export async function listSaveTargets(): Promise<SaveTargetRecord[]> {
  try {
    const store = await getStore();
    return await store.list();
  } catch {
    return [];
  }
}

/** 清理过期句柄；返回清理条数 */
export async function pruneSaveTargets(now: number = Date.now()): Promise<number> {
  const store = await getStore();
  const records = await store.list();
  let removed = 0;
  for (const record of records) {
    if (!isSaveTargetExpired(record, now)) continue;
    await store.delete(record.downloadId);
    removed++;
  }
  return removed;
}

/** 清空全部句柄（用户主动清理暂存时使用）；返回清理条数 */
export async function clearAllSaveTargets(): Promise<number> {
  pendingTargets.clear();
  const store = await getStore();
  const records = await store.list();
  for (const record of records) {
    await store.delete(record.downloadId);
  }
  return records.length;
}
