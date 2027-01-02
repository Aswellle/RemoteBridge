/**
 * 下载 Sink 抽象
 *
 * - FileSystemSink：支持 showSaveFilePicker 的浏览器（Chrome/Edge）逐块写入
 *   用户选择的文件，大文件不驻留内存；
 * - BlobSink：兼容路径，必须在明确上限内累积，超限直接失败而不是拖垮页面；
 * - 失败/取消时 abort 释放 write stream 或清空缓冲区。
 *
 * showSaveFilePicker 需要用户激活；WS 往返可能已超出激活窗口，此时
 * 浏览器抛 SecurityError/NotAllowedError，本模块自动退回 BlobSink。
 */
import { logger } from '../logger';
import type { StagingHandle } from './opfs-staging';
import {
  querySaveTargetPermission,
  type SaveTargetHandle,
} from './save-target-store';

export const BLOB_SINK_MAX_BYTES = 256 * 1024 * 1024;

export interface DownloadSink {
  readonly kind: 'file-system' | 'blob' | 'opfs';
  readonly bytesWritten: number;
  write(chunk: Uint8Array): Promise<void>;
  /** 提交文件（关闭 write stream / 触发浏览器保存） */
  finish(): Promise<void>;
  /** 放弃本轮数据；已写入磁盘的部分不会被提交 */
  abort(reason: string): Promise<void>;
  /** 文件身份变化时清空已有数据，从 0 重新开始 */
  reset(): Promise<void>;
}

export class DownloadSinkLimitError extends Error {
  constructor(readonly limit: number) {
    super(`下载文件超过内存保存上限（${Math.floor(limit / (1024 * 1024))}MB），当前浏览器不支持流式保存`);
    this.name = 'DownloadSinkLimitError';
  }
}

interface SaveFilePickerOptions {
  suggestedName?: string;
}

interface WritableFileStream {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: string): Promise<void>;
  truncate(size: number): Promise<void>;
  seek(position: number): Promise<void>;
}

interface FileSystemFileHandleLike {
  createWritable(): Promise<WritableFileStream>;
}

interface WindowWithPicker {
  showSaveFilePicker?: (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandleLike>;
}

class BlobDownloadSink implements DownloadSink {
  readonly kind = 'blob' as const;
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  constructor(
    private readonly fileName: string,
    private readonly limit: number,
  ) {}

  get bytesWritten(): number {
    return this.bytes;
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.bytes + chunk.byteLength > this.limit) {
      throw new DownloadSinkLimitError(this.limit);
    }
    this.chunks.push(chunk);
    this.bytes += chunk.byteLength;
  }

  async finish(): Promise<void> {
    saveBlob(new Blob(this.chunks as BlobPart[]), this.fileName);
    this.chunks = [];
  }

  async abort(reason: string): Promise<void> {
    void reason;
    this.chunks = [];
    this.bytes = 0;
  }

  async reset(): Promise<void> {
    this.chunks = [];
    this.bytes = 0;
  }
}

class FileSystemDownloadSink implements DownloadSink {
  readonly kind = 'file-system' as const;
  private bytes = 0;
  constructor(private readonly writable: WritableFileStream) {}

  get bytesWritten(): number {
    return this.bytes;
  }

  async write(chunk: Uint8Array): Promise<void> {
    await this.writable.write(chunk);
    this.bytes += chunk.byteLength;
  }

  async finish(): Promise<void> {
    await this.writable.close();
  }

  async abort(reason: string): Promise<void> {
    try {
      await this.writable.abort(reason);
    } catch (err) {
      logger.warn('中止下载写入流失败', err);
    }
  }

  async reset(): Promise<void> {
    await this.writable.truncate(0);
    await this.writable.seek(0);
    this.bytes = 0;
  }
}

/**
 * OPFS 暂存 Sink：数据写进 Origin Private File System，页面刷新不丢。
 *
 * 与 FileSystemSink 的区别是「写哪里」：这里写的是私有的中间文件，下载完成后
 * 才由调用方拷到用户可见位置。因此它不需要用户激活，也不会因为用户没点
 * 保存对话框而失败。
 */
class OpfsDownloadSink implements DownloadSink {
  readonly kind = 'opfs' as const;
  constructor(
    private readonly staging: StagingHandle,
    private readonly fileName: string,
    private readonly saveTarget?: SaveTargetHandle,
  ) {}

  get bytesWritten(): number {
    return this.staging.bytesWritten();
  }

  async write(chunk: Uint8Array): Promise<void> {
    await this.staging.write(chunk);
  }

  /**
   * 提交：把暂存内容交给用户可见的目标，成功后删除暂存。
   *
   * 优先写入用户在点击下载时选好的 File System Access 句柄——逐块导出，
   * 大文件不驻留内存；句柄权限失效或不存在时退回 Blob 导出。
   * 只有走到这里才认为文件「交付给用户」；中途失败时暂存保留，刷新后可
   * 按 durable offset 继续，不会出现「下载完成但文件是半截」的情况。
   */
  async finish(): Promise<void> {
    if (this.saveTarget && await this.writeToSaveTarget()) {
      await this.staging.discard();
      return;
    }
    // 回退到 Blob 导出前先检查内存上限，避免大文件 readAll 直接撑爆标签页
    if (this.staging.bytesWritten() > BLOB_SINK_MAX_BYTES) {
      throw new DownloadSinkLimitError(BLOB_SINK_MAX_BYTES);
    }
    const chunks = await this.staging.readAll();
    saveBlob(new Blob(chunks as BlobPart[]), this.fileName);
    await this.staging.discard();
  }

  /**
   * 写入已持久化的目标句柄。
   *
   * 只查询权限、不申请：申请必须在用户手势里进行，这里没有手势，直接退回
   * Blob 导出并由恢复面板提示重新授权。
   */
  private async writeToSaveTarget(): Promise<boolean> {
    const handle = this.saveTarget!;
    const permission = await querySaveTargetPermission(handle);
    if (permission !== 'granted') {
      logger.info('保存目标句柄权限已失效，改用浏览器保存', { permission });
      return false;
    }
    let writable: Awaited<ReturnType<SaveTargetHandle['createWritable']>> | null = null;
    try {
      writable = await handle.createWritable();
      await this.staging.exportTo((chunk) => writable!.write(chunk));
      await writable.close();
      return true;
    } catch (err) {
      logger.warn('写入保存目标失败，改用浏览器保存', err);
      try {
        await writable?.abort?.('write failed');
      } catch {
        // abort 失败不影响回退
      }
      return false;
    }
  }

  async abort(reason: string): Promise<void> {
    void reason;
    // 保留暂存以便刷新后按 durable offset 续传
  }

  async reset(): Promise<void> {
    // 必须清空内容并把计数归零：只删记录会让后续 Range 带着旧偏移请求，
    // 服务器返回的区间与本地内容错位，拼出损坏文件。
    await this.staging.reset();
  }

  /** 读取暂存内容用于提交（finish 后调用） */
  async readAll(): Promise<Uint8Array[]> {
    return this.staging.readAll();
  }

  async discard(): Promise<void> {
    await this.staging.discard();
  }
}

export interface CreateDownloadSinkOptions {
  fileName: string;
  /** 是否尝试 File System Access；测试可关闭 */
  allowFileSystem?: boolean;
  blobLimit?: number;
  /** 已打开的 OPFS 暂存；提供时优先于 File System Access */
  opfsStaging?: StagingHandle;
  /** 用户在点击下载时选好的保存目标（与 OPFS 暂存配合使用） */
  saveTarget?: SaveTargetHandle;
}

export type DownloadSinkFactory = (
  options: CreateDownloadSinkOptions,
) => Promise<DownloadSink>;

let sinkFactory: DownloadSinkFactory | null = null;

/** Test-only: override sink creation. */
export function setDownloadSinkFactoryForTests(factory: DownloadSinkFactory | null): void {
  sinkFactory = factory;
}

export async function createDownloadSink(
  options: CreateDownloadSinkOptions,
): Promise<DownloadSink> {
  if (sinkFactory) return sinkFactory(options);
  return defaultCreateDownloadSink(options);
}

async function defaultCreateDownloadSink(
  options: CreateDownloadSinkOptions,
): Promise<DownloadSink> {
  if (options.opfsStaging) {
    return new OpfsDownloadSink(options.opfsStaging, options.fileName, options.saveTarget);
  }

  const picker = typeof window !== 'undefined'
    ? (window as unknown as WindowWithPicker).showSaveFilePicker
    : undefined;
  const blobLimit = options.blobLimit ?? BLOB_SINK_MAX_BYTES;

  if (options.allowFileSystem !== false && typeof picker === 'function') {
    try {
      const handle = await picker.call(window, { suggestedName: options.fileName });
      const writable = await handle.createWritable();
      return new FileSystemDownloadSink(writable);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        // 用户在保存对话框点取消：不要退化成 Blob 静默保存
        throw err;
      }
      logger.info('流式保存不可用，退回内存保存', { error: err?.name || String(err) });
    }
  }
  return new BlobDownloadSink(options.fileName, blobLimit);
}

/** 触发浏览器保存 Blob（下载管理器与 BlobSink 共用） */
export function saveBlob(blob: Blob, fileName: string): void {
  const blobUrl = URL.createObjectURL(blob);
  if (!anchorDownload(blobUrl, fileName)) {
    URL.revokeObjectURL(blobUrl);
    throw new Error('无法触发浏览器保存');
  }
  // 延迟释放，给浏览器留出启动保存的时间
  setTimeout(() => URL.revokeObjectURL(blobUrl), 300000);
}

export function anchorDownload(url: string, fileName: string): boolean {
  // url 可能来自 WS 响应（RESP_DOWNLOAD_READY.downloadUrl）。a.href 会原样执行
  // javascript: 等任意 scheme，这里 fail-closed 只放行 http(s) 与本地 blob:
  let parsed: URL;
  try {
    parsed = new URL(url, window.location.href);
  } catch {
    logger.error('忽略无法解析的下载地址');
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'blob:') {
    logger.error('拒绝非 http(s)/blob 的下载地址', { protocol: parsed.protocol });
    return false;
  }
  const a = document.createElement('a');
  a.href = parsed.href;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
  }, 1000);
  return true;
}
