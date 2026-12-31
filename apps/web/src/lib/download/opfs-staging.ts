/**
 * 下载暂存（OPFS + IndexedDB 元数据）
 *
 * BlobSink 把整个文件留在内存里，页面一刷新就全部丢失；File System Access
 * 只能写用户选定的目标文件，且句柄无法跨刷新恢复。这里用 Origin Private
 * File System 做中间暂存：
 *
 * 1. 数据块顺序写入 `rb-downloads/<downloadId>.part`（OPFS，不占内存）；
 * 2. 元数据（文件名、大小、ETag、已写字节）存 IndexedDB，刷新后可读；
 * 3. 下载完成时把暂存内容流式拷到用户可见的保存路径（Blob 或 File System），
 *    再删除暂存；
 * 4. 文件身份（ETag/Last-Modified/大小）不一致时丢弃暂存，绝不拼接。
 *
 * 身份校验是硬要求：不同版本的同名文件拼接会产出损坏文件，而用户看到的是
 * 「下载成功」。因此 resume 前必须由调用方比对 identity。
 */
import { logger } from '../logger';

export const STAGING_DIR = 'rb-downloads';
export const STAGING_DB = 'rb-download-staging';
export const STAGING_STORE = 'staging';
/** 暂存记录超过该时长未更新即视为放弃，避免占满配额 */
export const STAGING_TTL_MS = 24 * 60 * 60 * 1000;
/** 元数据落库阈值：每 4 MiB 或 2 秒写一次 IndexedDB，避免每块一次事务 */
export const STAGING_CHECKPOINT_BYTES = 4 * 1024 * 1024;
export const STAGING_CHECKPOINT_MS = 2000;

export interface StagingIdentity {
  fileName: string;
  totalBytes: number;
  etag?: string;
  lastModified?: string;
}

export interface StagingRecord extends StagingIdentity {
  downloadId: string;
  bytesWritten: number;
  updatedAt: number;
  sessionId?: string;
}

export interface StagingHandle {
  record: StagingRecord;
  /** 追加写入；返回累计字节数 */
  write(chunk: Uint8Array): Promise<number>;
  /** 读取全部暂存内容（仅用于提交到最终目标） */
  readAll(): Promise<Uint8Array[]>;
  /**
   * 逐块导出暂存内容（大文件不驻留内存）。
   *
   * 与 readAll 的区别是这里只把当前块交给调用方，导出过程的内存占用与
   * 块大小同阶；提交到 File System Access 句柄时使用。
   */
  exportTo(write: (chunk: Uint8Array) => Promise<void>): Promise<number>;
  bytesWritten(): number;
  /**
   * 丢弃已有内容并把计数归零（文件身份变化时使用）。
   *
   * 与 discard 的区别：discard 删除暂存后 handle 不可再用，reset 让同一个
   * handle 从 0 继续写。若只删记录不清计数，后续 Range 请求会带着旧偏移，
   * 服务器返回的区间与本地内容错位。
   */
  reset(): Promise<void>;
  /** 提交成功后删除暂存 */
  discard(): Promise<void>;
}

/** 最小化的 OPFS/IndexedDB 接口，便于测试注入 */
export interface StagingFileHandle {
  /**
   * `keepExistingData` 必须显式传：默认值是 false，写入流一打开就把文件截断，
   * 之后 seek 只是把长度撑到目标偏移，中间全变成零字节。续传时这会产出一个
   * 长度正确、内容被清零的文件，而调用方只看字节数，完全看不出问题。
   */
  createWritable(options?: { keepExistingData?: boolean }): Promise<StagingWritable>;
  getFile(): Promise<{ size: number; stream(): ReadableStream<Uint8Array> }>;
}

export interface StagingWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  seek(position: number): Promise<void>;
  truncate(size: number): Promise<void>;
}

export interface StagingFileSystem {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<StagingFileHandle>;
  removeEntry(name: string): Promise<void>;
}

export interface StagingStore {
  get(downloadId: string): Promise<StagingRecord | null>;
  put(record: StagingRecord): Promise<void>;
  delete(downloadId: string): Promise<void>;
  list(): Promise<StagingRecord[]>;
}

export interface StagingEnv {
  root: StagingFileSystem;
  store: StagingStore;
  now?: () => number;
}

export function stagingFileName(downloadId: string): string {
  // downloadId 已在调用方校验为 URL 安全字符；这里再做一次兜底，避免路径穿越
  return `${downloadId.replace(/[^A-Za-z0-9_-]/g, '_')}.part`;
}

/**
 * 身份是否一致：文件名、总大小与 ETag/Last-Modified 必须全部匹配。
 * 任何一侧存在的校验器缺失/类型切换（ETag ↔ Last-Modified）都视为不一致：
 * 只有“无法证明是同一个文件”就不能续传拼接，必须从头下载。
 */
export function isSameIdentity(a: StagingIdentity, b: StagingIdentity): boolean {
  if (a.fileName !== b.fileName) return false;
  if (a.totalBytes !== b.totalBytes) return false;
  if ((a.etag ?? '') !== (b.etag ?? '')) return false;
  if ((a.lastModified ?? '') !== (b.lastModified ?? '')) return false;
  return true;
}

export function isStagingExpired(record: StagingRecord, now: number = Date.now()): boolean {
  return now - record.updatedAt > STAGING_TTL_MS;
}

/**
 * 会话归属校验。
 *
 * 暂存可能跨会话残留（用户换 PIN 连了另一台 Host）。已记录 sessionId 且与
 * 当前会话不一致时不允许续传：不同会话的 downloadId 相同只是巧合，拼接
 * 两份来源不同的数据会得到损坏文件。
 */
export function isStagingOwnedBy(
  record: StagingRecord,
  sessionId: string | undefined,
): boolean {
  if (!record.sessionId) return true;
  if (!sessionId) return false;
  return record.sessionId === sessionId;
}

/**
 * 打开（或创建）某个下载的暂存。
 *
 * 已有暂存且身份一致时从 `bytesWritten` 继续写；身份不一致或记录已过期时
 * 丢弃旧数据，从头开始——宁可重下，也不产出拼接错误的文件。
 */
export async function openStaging(
  env: StagingEnv,
  downloadId: string,
  identity: StagingIdentity,
  sessionId?: string,
): Promise<StagingHandle> {
  const now = env.now ?? Date.now;
  const name = stagingFileName(downloadId);
  const existing = await env.store.get(downloadId);

  let resumeFrom = 0;
  if (existing) {
    if (
      !isSameIdentity(existing, identity)
      || isStagingExpired(existing, now())
      || !isStagingOwnedBy(existing, sessionId)
    ) {
      logger.info('下载暂存与当前文件身份不一致，重新开始', {
        downloadId,
        staleEtag: existing.etag,
        newEtag: identity.etag,
      });
      await discardStaging(env, downloadId);
    } else {
      resumeFrom = existing.bytesWritten;
    }
  }

  const file = await env.root.getFileHandle(name, { create: true });

  // 记录里的字节数可能大于文件实际长度：写入流只在 close 时提交，标签页在
  // 两个检查点之间退出时，元数据已经前进了、数据还在流里。以文件实际长度为
  // 准，否则会从文件尾之后开始写，中间全部补零——字节数对得上、内容是坏的。
  if (resumeFrom > 0) {
    const onDisk = (await file.getFile()).size;
    if (onDisk < resumeFrom) {
      logger.info('下载暂存短于记录，回退到已落盘长度', {
        downloadId,
        recorded: resumeFrom,
        onDisk,
      });
      resumeFrom = onDisk;
    }
  }

  // 续传必须保留已落盘内容：`createWritable()` 默认截断文件，随后的 seek
  // 只会把长度撑到 resumeFrom、中间填零，续传结果字节数对得上但内容是坏的。
  let writable = await file.createWritable({ keepExistingData: resumeFrom > 0 });
  await writable.seek(resumeFrom);

  let bytes = resumeFrom;
  const record: StagingRecord = {
    ...identity,
    downloadId,
    bytesWritten: resumeFrom,
    updatedAt: now(),
    ...(sessionId ? { sessionId } : {}),
  };
  await env.store.put(record);

  // 元数据每写一块都落库会让 IndexedDB 成为瓶颈（256 KiB 块 ≈ 每秒数十次
  // 事务）。按字节/时间阈值落库，最坏情况下刷新只能回到上一个检查点，
  // 与 Host 侧 durable offset 的取舍一致。
  let persistedBytes = resumeFrom;
  let persistedAt = now();

  /** 提交前把元数据同步到真实字节数，否则刷新后会少算 */
  const flushRecord = async (): Promise<void> => {
    if (bytes === persistedBytes) return;
    record.bytesWritten = bytes;
    record.updatedAt = now();
    await env.store.put(record);
    persistedBytes = bytes;
  };

  /**
   * 关闭写入流后读取已落盘内容。
   *
   * 写入流必须显式 close 才能保证数据可见；close 只允许一次，之后再用同一
   * handle 写入会失败，因此这里用一次性标志保证 readAll/exportTo 幂等。
   */
  let closed = false;
  const closeWritable = async (): Promise<void> => {
    await flushRecord();
    if (closed) return;
    await writable.close();
    closed = true;
  };

  /**
   * 把已写入的字节真正落盘，然后重新打开写入流继续追加。
   *
   * OPFS 的写入流只在 close 时才提交：不 close 的话，另开句柄读到的文件长度
   * 仍是 0。检查点必须先落盘再写元数据——顺序反过来时，标签页在两次落盘之间
   * 退出，记录会指向文件里还不存在的位置，续传就从文件尾之后开始写、中间补零。
   */
  const flushToDisk = async (): Promise<void> => {
    if (closed) return;
    await writable.close();
    writable = await file.createWritable({ keepExistingData: true });
    await writable.seek(bytes);
  };
  const openStagedFile = async () => {
    const staged = await env.root.getFileHandle(name);
    return staged.getFile();
  };

  return {
    record,
    async write(chunk: Uint8Array): Promise<number> {
      await writable.write(chunk);
      bytes += chunk.byteLength;
      record.bytesWritten = bytes;
      record.updatedAt = now();
      if (bytes - persistedBytes >= STAGING_CHECKPOINT_BYTES || record.updatedAt - persistedAt >= STAGING_CHECKPOINT_MS) {
        // 先落盘再写元数据：反过来会在两次落盘之间留下「记录已前进、文件还是
        // 旧的」的窗口，标签页此时退出就会从文件尾之后续传。
        await flushToDisk();
        await env.store.put(record);
        persistedBytes = bytes;
        persistedAt = record.updatedAt;
      }
      return bytes;
    },
    bytesWritten: () => bytes,
    async readAll(): Promise<Uint8Array[]> {
      await closeWritable();
      const stored = await openStagedFile();
      const reader = stored.stream().getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) chunks.push(value);
      }
      return chunks;
    },
    async exportTo(write: (chunk: Uint8Array) => Promise<void>): Promise<number> {
      await closeWritable();
      const stored = await openStagedFile();
      const reader = stored.stream().getReader();
      let written = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        await write(value);
        written += value.byteLength;
      }
      return written;
    },
    async reset(): Promise<void> {
      await writable.truncate(0);
      await writable.seek(0);
      bytes = 0;
      persistedBytes = 0;
      persistedAt = now();
      record.bytesWritten = 0;
      record.updatedAt = persistedAt;
      await env.store.put(record);
    },
    async discard(): Promise<void> {
      await discardStaging(env, downloadId);
    },
  };
}

export async function discardStaging(env: StagingEnv, downloadId: string): Promise<void> {
  try {
    await env.root.removeEntry(stagingFileName(downloadId));
  } catch {
    // 文件不存在视为已清理
  }
  await env.store.delete(downloadId);
}

/** 清理过期暂存；返回清理条数 */
export async function pruneStaging(
  env: StagingEnv,
  now: number = Date.now(),
): Promise<number> {
  const records = await env.store.list();
  let removed = 0;
  for (const record of records) {
    if (!isStagingExpired(record, now)) continue;
    await discardStaging(env, record.downloadId);
    removed++;
  }
  return removed;
}

export interface StagingUsage {
  count: number;
  bytes: number;
  /** 最早一条记录的更新时间，用于展示「占用多久」 */
  oldestUpdatedAt: number | null;
}

/** 当前暂存占用（条数与字节数），供设置页展示与清理决策 */
export async function getStagingUsage(env: StagingEnv): Promise<StagingUsage> {
  const records = await env.store.list();
  let bytes = 0;
  let oldest: number | null = null;
  for (const record of records) {
    bytes += Math.max(0, record.bytesWritten);
    if (oldest === null || record.updatedAt < oldest) oldest = record.updatedAt;
  }
  return { count: records.length, bytes, oldestUpdatedAt: oldest };
}

/** 清空全部暂存（用户主动清理，不区分是否过期）；返回清理条数 */
export async function clearAllStaging(env: StagingEnv): Promise<number> {
  const records = await env.store.list();
  for (const record of records) {
    await discardStaging(env, record.downloadId);
  }
  return records.length;
}

/**
 * 浏览器配额估算（含可用空间）。
 *
 * 用于在设置页说明「暂存会占用多少配额」；不支持该 API 的浏览器返回 null，
 * 调用方应隐藏相关数值而不是显示 0。
 */
export async function getStorageEstimate(): Promise<{ usage: number; quota: number } | null> {
  if (typeof navigator === 'undefined') return null;
  const storage = (navigator as unknown as { storage?: { estimate?: () => Promise<{ usage?: number; quota?: number }> } }).storage;
  if (typeof storage?.estimate !== 'function') return null;
  try {
    const estimate = await storage.estimate();
    if (typeof estimate.usage !== 'number' || typeof estimate.quota !== 'number') return null;
    return { usage: estimate.usage, quota: estimate.quota };
  } catch {
    return null;
  }
}

// ===== 浏览器默认实现 =====

interface NavigatorWithStorage {
  storage?: { getDirectory?: () => Promise<unknown> };
}

function opfsStorage(): NavigatorWithStorage['storage'] {
  if (typeof navigator === 'undefined') return undefined;
  return (navigator as unknown as NavigatorWithStorage).storage;
}

export async function isOpfsAvailable(): Promise<boolean> {
  return typeof opfsStorage()?.getDirectory === 'function';
}

export async function getOpfsRoot(): Promise<StagingFileSystem> {
  const storage = opfsStorage();
  if (!storage?.getDirectory) throw new Error('OPFS 不可用');
  const root = await storage.getDirectory();
  const directory = root as unknown as {
    getDirectoryHandle: (name: string, options: { create: boolean }) => Promise<StagingFileSystem>;
  };
  return directory.getDirectoryHandle(STAGING_DIR, { create: true });
}

/** IndexedDB 元数据存储；不可用时返回内存实现（仅当前页面有效） */
export function createMemoryStagingStore(): StagingStore {
  const records = new Map<string, StagingRecord>();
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

export async function createIndexedDbStagingStore(
  factory: IDBFactory | undefined = typeof indexedDB !== 'undefined' ? indexedDB : undefined,
): Promise<StagingStore> {
  if (!factory) return createMemoryStagingStore();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(STAGING_DB, 1);
    request.onupgradeneeded = () => {
      const handle = request.result;
      if (!handle.objectStoreNames.contains(STAGING_STORE)) {
        handle.createObjectStore(STAGING_STORE, { keyPath: 'downloadId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const run = <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STAGING_STORE, mode);
      const request = fn(tx.objectStore(STAGING_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

  return {
    async get(downloadId) {
      const value = await run<StagingRecord | undefined>('readonly', (s) => s.get(downloadId));
      return value ?? null;
    },
    async put(record) {
      await run('readwrite', (s) => s.put(record));
    },
    async delete(downloadId) {
      await run('readwrite', (s) => s.delete(downloadId));
    },
    async list() {
      return (await run<StagingRecord[]>('readonly', (s) => s.getAll())) ?? [];
    },
  };
}
