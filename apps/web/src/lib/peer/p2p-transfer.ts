/**
 * Browser P2P 单文件传输客户端
 *
 * - 控制消息（授权/进度/完成/取消/停止）走现有 Relay WebSocket；
 * - 文件字节走 rb-file-v1 DataChannel（P2pFrame codec）；
 * - 下载按 eof 帧 + RESP_P2P_TRANSFER_COMPLETE 双条件收尾，校验 seq/总字节/ETag；
 * - 下载可流式写入 DownloadSink（不把整份文件放进内存），无 sink 时保留
 *   Blob 累积路径（E2E/小文件），累积有硬上限；
 * - 上传复用 UPLOAD_START 元数据，逐块流式发送并等待 RESP_UPLOAD_ACK；
 * - 上传失败不自动取消：调用方用 CMD_P2P_UPLOAD_STOP 拿到 Host 确认 offset，
 *   再经 WS 续传；只有用户取消才发送 CMD_P2P_TRANSFER_CANCEL。
 */
import {
  WSMessageType,
  decodeP2pFrame,
  encodeP2pFrame,
  type P2pFrameMeta,
  type RespP2pUploadStoppedPayload,
  type UploadStartPayload,
  type WSMessage,
} from '@remotebridge/shared';
import { DataChannelTransport } from './data-channel-transport';

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_WRITE_QUEUE_BYTES = 8 * 1024 * 1024;
const CHUNK_SIZE = 256 * 1024;
const MIN_CHUNK_SIZE = 16 * 1024;
const MAX_CONFIGURED_CHUNK_SIZE = 1024 * 1024;
const FRAME_HEADROOM = 2048;

/** 解析 P2P chunk 大小配置：NEXT_PUBLIC_RTC_P2P_CHUNK_SIZE（字节，钳制 16 KiB–1 MiB）。 */
export function configuredP2pChunkSize(env?: Record<string, string | undefined>): number {
  let raw: string | undefined;
  if (env) {
    raw = env.NEXT_PUBLIC_RTC_P2P_CHUNK_SIZE;
  } else if (typeof process !== 'undefined' && process.env) {
    // 浏览器环境由构建器内联 NEXT_PUBLIC_*；无 process 的环境安全回退默认值
    raw = process.env.NEXT_PUBLIC_RTC_P2P_CHUNK_SIZE;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return CHUNK_SIZE;
  return Math.min(MAX_CONFIGURED_CHUNK_SIZE, Math.max(MIN_CHUNK_SIZE, Math.floor(parsed)));
}

/** 实际 chunk 大小：不超过 DataChannel 单帧上限（扣除帧头）。 */
export function resolveP2pChunkSize(
  maxMessageSize: number,
  env?: Record<string, string | undefined>,
): number {
  const maxPayload = maxMessageSize - FRAME_HEADROOM;
  return Math.max(1024, Math.min(configuredP2pChunkSize(env), maxPayload));
}

export interface P2pProgressInfo {
  transferId: string;
  mode: 'download' | 'upload';
  transferredBytes: number;
  totalBytes?: number;
}

export interface P2pTransferClientOptions {
  sessionId: string;
  clientId: string;
  sendControl: (message: Partial<WSMessage>) => boolean;
  getDataChannel: () => RTCDataChannel | null;
  maxMessageSize?: number;
  maxDownloadBytes?: number;
  maxWriteQueueBytes?: number;
  controlTimeoutMs?: number;
  /** 首帧/帧间空闲超时：超过后放弃 P2P，由上层回退 WS */
  idleTimeoutMs?: number;
  onProgress?: (info: P2pProgressInfo) => void;
}

export interface P2pDownloadParams {
  transferId: string;
  /** 二选一：旧脚本/内部调用可直接给 token；UI 使用一次性 p2pHandle */
  token?: string;
  p2pHandle?: string;
  rangeStart?: number;
  rangeEnd?: number;
  /** RESP_DOWNLOAD_READY 下发的强 ETag；P2P 首帧不一致时不得拼接 */
  expectedEtag?: string;
  /** 完整文件大小（用于进度与身份校验） */
  expectedSize?: number;
  signal?: AbortSignal;
  /** 流式数据接收器；返回 Promise 时按序等待写入完成（有界队列） */
  write?: (chunk: Uint8Array) => Promise<void> | void;
}

export interface P2pDownloadResult {
  /** 未提供 write 时的累积结果（兼容 E2E / 小文件） */
  data?: Uint8Array;
  totalBytes: number;
  bytesWritten: number;
  meta?: P2pFrameMeta;
  etag?: string;
}

export type P2pUploadPhase = 'start' | 'streaming' | 'finalizing';

export class P2pTransferError extends Error {
  constructor(
    message: string,
    readonly phase: P2pUploadPhase | 'download' = 'streaming',
    readonly reason: 'start_rejected' | 'channel' | 'timeout' | 'aborted' | 'protocol' = 'channel',
  ) {
    super(message);
    this.name = 'P2pTransferError';
  }
}

interface ControlWaiter {
  /**
   * 判断一条控制消息是否属于这个等待者。
   * 命名为 matches 而不是 match：后者会被静态分析误认成 String.prototype.match，
   * 进而把调用点当成"用用户输入构造正则"。
   */
  matches: (message: WSMessage) => boolean;
  resolve: (message: WSMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface DownloadState {
  transferId: string;
  chunks: Uint8Array[];
  receivedBytes: number;
  expectedSeq: number;
  meta: P2pFrameMeta | null;
  eof: boolean;
  complete: boolean;
  rejected: boolean;
  resolving: boolean;
  /** true = 数据直接写入 sink，不保留 chunks */
  streaming: boolean;
  /** write 模式：已成功写入 sink 的字节数 */
  writtenBytes: number;
  queuedBytes: number;
  writeChain: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  resolve: (result: P2pDownloadResult) => void;
  reject: (error: Error) => void;
}

export class P2pTransferClient {
  private readonly options: P2pTransferClientOptions;
  private readonly waiters = new Set<ControlWaiter>();
  private readonly downloads = new Map<string, DownloadState>();
  private readonly uploads = new Set<string>();
  /** 流式上传期间到达的终态错误（在 completion waiter 创建前先缓存） */
  private readonly uploadErrors = new Map<string, WSMessage>();

  constructor(options: P2pTransferClientOptions) {
    this.options = options;
  }

  /** 下载管理器按 transfer 注册进度回调（同一个 client 被多个传输复用） */
  setProgressHandler(handler: ((info: P2pProgressInfo) => void) | undefined): void {
    this.options.onProgress = handler;
  }

  /**
   * 由 app 的 WS message handler 调用；只消费 RESP_P2P_* / RESP_UPLOAD_*。
   * 返回 true 表示该消息被本客户端处理。
   */
  handleControlMessage(message: WSMessage): boolean {
    const payload = message.payload as Record<string, unknown> | undefined;
    const key = (payload?.transferId ?? payload?.uploadId) as string | undefined;

    let handled = false;
    if (key) {
      const download = this.downloads.get(key);
      if (download) {
        handled = this.applyDownloadControl(download, message);
      } else if (this.uploads.has(key)) {
        const payloadAny = payload as any;
        if (
          message.type === WSMessageType.RESP_UPLOAD_ERROR ||
          message.type === WSMessageType.RESP_P2P_TRANSFER_ERROR
        ) {
          // 流式阶段先缓存终态错误，避免错误在 completion waiter 建立前丢失
          this.uploadErrors.set(key, message);
          handled = true;
        } else if (
          message.type === WSMessageType.RESP_P2P_TRANSFER_PROGRESS ||
          message.type === WSMessageType.RESP_UPLOAD_PROGRESS
        ) {
          this.options.onProgress?.({
            transferId: key,
            mode: 'upload',
            transferredBytes: Number(payloadAny?.transferredBytes ?? payloadAny?.receivedBytes) || 0,
            totalBytes: payloadAny?.totalBytes ?? payloadAny?.totalSize,
          });
          handled = true;
        }
      }
    }
    for (const waiter of [...this.waiters]) {
      if (!waiter.matches(message)) continue;
      this.finishWaiter(waiter);
      waiter.resolve(message);
      handled = true;
    }
    return handled;
  }

  async download(params: P2pDownloadParams): Promise<P2pDownloadResult> {
    const channel = this.requireChannel();
    const transport = new DataChannelTransport(channel, {
      sessionId: this.options.sessionId,
      maxMessageSize: this.options.maxMessageSize,
    });
    const maxBytes = this.options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    const maxQueue = this.options.maxWriteQueueBytes ?? DEFAULT_MAX_WRITE_QUEUE_BYTES;
    const idleMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    let download!: DownloadState;
    const result = new Promise<P2pDownloadResult>((resolve, reject) => {
      download = {
        transferId: params.transferId,
        chunks: [],
        receivedBytes: 0,
        expectedSeq: 0,
        meta: null,
        eof: false,
        complete: false,
        rejected: false,
        resolving: false,
        streaming: params.write !== undefined,
        writtenBytes: 0,
        queuedBytes: 0,
        writeChain: Promise.resolve(),
        idleTimer: null,
        resolve,
        reject,
      };
    });
    this.downloads.set(params.transferId, download);

    const armIdle = () => {
      if (download.idleTimer) clearTimeout(download.idleTimer);
      download.idleTimer = setTimeout(() => {
        this.rejectDownload(download, new P2pTransferError('P2P 下载超时', 'download', 'timeout'));
      }, idleMs);
    };

    const onAbort = () => {
      this.rejectDownload(download, new P2pTransferError('下载已取消', 'download', 'aborted'), 'user_cancel');
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    // 通道在中途关闭：立即失败并交给 Source Router 从已写入字节回退 HTTP，
    // 不等到 idle/control 超时。
    const unsubscribeClose = transport.onClose((err) => {
      if (download.rejected || download.eof || download.complete) return;
      this.rejectDownload(download, new P2pTransferError(
        err?.message || 'P2P 数据通道已关闭',
        'download',
        'channel',
      ));
    });

    const unsubscribe = transport.onFrame((raw) => {
      if (download.rejected) return;
      if (download.eof) {
        this.rejectDownload(download, new P2pTransferError('P2P 下载在 EOF 后收到多余帧', 'download', 'protocol'));
        return;
      }
      let frame;
      try {
        frame = decodeP2pFrame(raw);
      } catch (err) {
        this.rejectDownload(download, err instanceof Error ? err : new P2pTransferError('P2P 帧解码失败', 'download', 'protocol'));
        return;
      }
      if (frame.transferId !== params.transferId || frame.kind !== 'download') return;
      armIdle();
      if (frame.seq !== download.expectedSeq) {
        this.rejectDownload(download, new P2pTransferError(
          `P2P 下载序号不连续: expected=${download.expectedSeq}, got=${frame.seq}`,
          'download',
          'protocol',
        ));
        return;
      }
      if (frame.seq === 0) {
        if (!frame.meta) {
          this.rejectDownload(download, new P2pTransferError('P2P 下载首帧缺少元数据', 'download', 'protocol'));
          return;
        }
        download.meta = frame.meta;
        const expectedRangeStart = params.rangeStart ?? 0;
        if (
          !Number.isInteger(frame.meta.rangeStart) ||
          !Number.isInteger(frame.meta.rangeEnd) ||
          !Number.isInteger(frame.meta.totalSize) ||
          frame.meta.rangeStart! < 0 ||
          frame.meta.totalSize! < 0
        ) {
          this.rejectDownload(download, new P2pTransferError('P2P 下载区间元数据非法', 'download', 'protocol'));
          return;
        }
        if ((frame.meta.rangeStart ?? 0) !== expectedRangeStart) {
          this.rejectDownload(download, new P2pTransferError(
            'P2P 下载区间起点与请求不一致',
            'download',
            'protocol',
          ));
          return;
        }
        if (frame.meta.rangeEnd < frame.meta.rangeStart) {
          this.rejectDownload(download, new P2pTransferError('P2P 下载区间元数据非法', 'download', 'protocol'));
          return;
        }
        if (params.expectedEtag !== undefined && frame.meta.etag !== params.expectedEtag) {
          this.rejectDownload(download, new P2pTransferError(
            'P2P 下载文件与授权时不一致（ETag 缺失或已变化）',
            'download',
            'protocol',
          ));
          return;
        }
        if (
          params.expectedSize !== undefined &&
          params.expectedSize > 0 &&
          frame.meta.totalSize !== params.expectedSize
        ) {
          this.rejectDownload(download, new P2pTransferError(
            'P2P 下载文件大小与授权时不一致',
            'download',
            'protocol',
          ));
          return;
        }
      }
      if (!download.meta) {
        this.rejectDownload(download, new P2pTransferError('P2P 下载缺少元数据', 'download', 'protocol'));
        return;
      }
      download.receivedBytes += frame.data.byteLength;

      if (params.write) {
        if (download.queuedBytes + frame.data.byteLength > maxQueue) {
          this.rejectDownload(download, new P2pTransferError('P2P 接收缓冲超过上限', 'download', 'protocol'));
          return;
        }
        const chunk = frame.data;
        download.queuedBytes += chunk.byteLength;
        download.writeChain = download.writeChain
          .then(() => params.write!(chunk))
          .then(() => {
            download.queuedBytes -= chunk.byteLength;
            download.writtenBytes += chunk.byteLength;
          })
          .catch((err) => {
            this.rejectDownload(
              download,
              err instanceof Error ? err : new P2pTransferError('写入下载文件失败', 'download', 'channel'),
            );
          });
      } else {
        if (download.receivedBytes > maxBytes) {
          this.rejectDownload(download, new P2pTransferError('P2P 下载超过内存上限', 'download', 'protocol'));
          return;
        }
        download.chunks.push(frame.data);
      }

      download.expectedSeq += 1;
      if (frame.eof) {
        download.eof = true;
        const expectedBytes = download.meta.totalSize === 0
          ? 0
          : download.meta.rangeEnd - download.meta.rangeStart + 1;
        if (download.receivedBytes !== expectedBytes) {
          this.rejectDownload(download, new P2pTransferError('P2P 下载字节数与声明不一致', 'download', 'protocol'));
          return;
        }
      }
      this.maybeResolveDownload(download);
    });

    try {
      armIdle();
      this.options.sendControl({
        type: WSMessageType.CMD_P2P_TRANSFER_START,
        payload: {
          transferId: params.transferId,
          mode: 'download',
          ...(params.p2pHandle !== undefined ? { p2pHandle: params.p2pHandle } : {}),
          ...(params.token !== undefined ? { token: params.token } : {}),
          ...(params.rangeStart !== undefined ? { rangeStart: params.rangeStart } : {}),
          ...(params.rangeEnd !== undefined ? { rangeEnd: params.rangeEnd } : {}),
          clientId: this.options.clientId,
          sessionId: this.options.sessionId,
        },
        timestamp: Date.now(),
        sessionId: this.options.sessionId,
      });

      // 整体完成时间不设上限：大文件可能传输数分钟。
      // 失败回退由首帧/帧间 idle 超时驱动。
      return await result;
    } catch (err) {
      this.rejectDownload(download, err instanceof Error ? err : new P2pTransferError('P2P 下载失败', 'download'));
      throw err;
    } finally {
      if (download.idleTimer) clearTimeout(download.idleTimer);
      unsubscribe();
      unsubscribeClose();
      await transport.close('download finished');
      this.downloads.delete(params.transferId);
      params.signal?.removeEventListener('abort', onAbort);
    }
  }

  async upload(params: {
    transferId: string;
    file: Blob;
    upload: UploadStartPayload;
    signal?: AbortSignal;
  }): Promise<void> {
    if (params.signal?.aborted) {
      throw new P2pTransferError('上传已取消', 'start', 'aborted');
    }
    const channel = this.requireChannel();
    const transport = new DataChannelTransport(channel, {
      sessionId: this.options.sessionId,
      maxMessageSize: this.options.maxMessageSize,
    });
    const timeoutMs = this.options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    const transferId = params.transferId;
    this.uploads.add(transferId);
    let phase: P2pUploadPhase = 'start';

    // 通道关闭时不再干等控制超时：调用方会立即走 CMD_P2P_UPLOAD_STOP 取 offset
    let rejectOnClose: ((error: Error) => void) | null = null;
    const closed = new Promise<never>((_, reject) => { rejectOnClose = reject; });
    const unsubscribeClose = transport.onClose((err) => {
      rejectOnClose?.(new P2pTransferError(err?.message || 'P2P 数据通道已关闭', phase, 'channel'));
    });

    try {
      // ACCEPTED 与任何终态错误共用同一个 waiter，避免拒绝时干等超时
      const accepted = this.waitForControl(
        (msg) => {
          const payload = msg.payload as any;
          if (payload?.transferId !== transferId && payload?.uploadId !== transferId) return false;
          return msg.type === WSMessageType.RESP_P2P_TRANSFER_ACCEPTED
            || msg.type === WSMessageType.RESP_UPLOAD_ERROR
            || msg.type === WSMessageType.RESP_P2P_TRANSFER_ERROR;
        },
        timeoutMs,
        params.signal,
      );

      this.options.sendControl({
        type: WSMessageType.CMD_P2P_TRANSFER_START,
        payload: {
          transferId,
          mode: 'upload',
          upload: params.upload,
          clientId: this.options.clientId,
          sessionId: this.options.sessionId,
        },
        timestamp: Date.now(),
        sessionId: this.options.sessionId,
      });

      const first = await accepted;
      if (first.type !== WSMessageType.RESP_P2P_TRANSFER_ACCEPTED) {
        const payload = first.payload as any;
        throw new P2pTransferError(
          payload?.message || 'P2P 上传被拒绝',
          'start',
          'start_rejected',
        );
      }
      phase = 'streaming';

      const chunkSize = resolveP2pChunkSize(this.options.maxMessageSize ?? 64 * 1024);
      let offset = 0;
      let seq = 0;
      while (offset < params.file.size) {
        if (params.signal?.aborted) {
          this.cancel(transferId, 'user_cancel');
          throw new P2pTransferError('上传已取消', phase, 'aborted');
        }
        const earlyError = this.uploadErrors.get(transferId);
        if (earlyError) {
          this.uploadErrors.delete(transferId);
          const p = earlyError.payload as any;
          throw new P2pTransferError(p?.message || 'P2P 上传失败', phase, 'channel');
        }
        const slice = params.file.slice(offset, Math.min(offset + chunkSize, params.file.size));
        const data = new Uint8Array(await slice.arrayBuffer());
        const eof = offset + data.byteLength >= params.file.size;
        await transport.sendFrame(encodeP2pFrame({
          kind: 'upload',
          transferId,
          seq,
          eof,
          data,
        }), params.signal);
        offset += data.byteLength;
        seq += 1;
      }
      if (params.file.size === 0) {
        await transport.sendFrame(encodeP2pFrame({
          kind: 'upload',
          transferId,
          seq: 0,
          eof: true,
          data: new Uint8Array(0),
        }), params.signal);
      }

      phase = 'finalizing';
      const earlyError = this.uploadErrors.get(transferId);
      if (earlyError) {
        this.uploadErrors.delete(transferId);
        const p = earlyError.payload as any;
        throw new P2pTransferError(p?.message || 'P2P 上传失败', phase, 'channel');
      }
      // 完成等待者的超时从进入 finalizing 才开始计时，避免大文件流式发送
      // 超过 controlTimeoutMs 后必然在收尾阶段被误判超时
      const completion = this.waitForControl(
        (msg) => {
          const payload = msg.payload as any;
          if (payload?.uploadId !== transferId && payload?.transferId !== transferId) return false;
          return msg.type === WSMessageType.RESP_UPLOAD_ACK
            || msg.type === WSMessageType.RESP_UPLOAD_ERROR
            || msg.type === WSMessageType.RESP_P2P_TRANSFER_COMPLETE
            || msg.type === WSMessageType.RESP_P2P_TRANSFER_ERROR;
        },
        timeoutMs,
        params.signal,
      );
      completion.catch(() => {});
      const done = await Promise.race([completion, closed]);
      const payload = done.payload as any;
      if (done.type === WSMessageType.RESP_UPLOAD_ERROR || done.type === WSMessageType.RESP_P2P_TRANSFER_ERROR) {
        throw new P2pTransferError(payload?.message || 'P2P 上传失败', phase, 'channel');
      }
    } catch (err) {
      // 用户取消才终止 Host 上传；通道/超时失败保留 Host 侧续传点
      if (params.signal?.aborted) {
        this.cancel(transferId, 'user_cancel');
      }
      if (err instanceof P2pTransferError) throw err;
      throw new P2pTransferError(
        err instanceof Error ? err.message : 'P2P 上传失败',
        params.signal?.aborted ? 'streaming' : (err as any)?.phase ?? phase,
        params.signal?.aborted ? 'aborted' : 'channel',
      );
    } finally {
      this.uploads.delete(transferId);
      this.uploadErrors.delete(transferId);
      unsubscribeClose();
      await transport.close('upload finished');
    }
  }

  /**
   * 请求 Host 暂停上传并返回磁盘已确认的续传点。通道失败后的 WS 回退入口。
   */
  async stopUpload(
    transferId: string,
    signal?: AbortSignal,
  ): Promise<RespP2pUploadStoppedPayload> {
    const timeoutMs = this.options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    const stopped = this.waitForControl(
      (msg) => msg.type === WSMessageType.RESP_P2P_UPLOAD_STOPPED
        && (msg.payload as any)?.transferId === transferId,
      timeoutMs,
      signal,
    );
    this.options.sendControl({
      type: WSMessageType.CMD_P2P_UPLOAD_STOP,
      payload: {
        transferId,
        clientId: this.options.clientId,
        sessionId: this.options.sessionId,
      },
      timestamp: Date.now(),
      sessionId: this.options.sessionId,
    });
    const message = await stopped;
    return message.payload as RespP2pUploadStoppedPayload;
  }

  private applyDownloadControl(state: DownloadState, message: WSMessage): boolean {
    const payload = message.payload as any;
    switch (message.type) {
      case WSMessageType.RESP_P2P_TRANSFER_PROGRESS:
        this.options.onProgress?.({
          transferId: state.transferId,
          mode: 'download',
          transferredBytes: Number(payload?.transferredBytes) || 0,
          totalBytes: payload?.totalBytes,
        });
        return true;
      case WSMessageType.RESP_P2P_TRANSFER_COMPLETE:
        state.complete = true;
        this.maybeResolveDownload(state);
        return true;
      case WSMessageType.RESP_P2P_TRANSFER_ERROR:
        this.rejectDownload(state, new P2pTransferError(payload?.message || 'P2P 下载失败', 'download', 'channel'));
        return true;
      default:
        return false;
    }
  }

  private maybeResolveDownload(state: DownloadState): void {
    if (state.rejected || state.resolving || !state.eof || !state.complete) return;
    state.resolving = true;
    void this.finishDownload(state);
  }

  private async finishDownload(state: DownloadState): Promise<void> {
    try {
      await state.writeChain;
    } catch {
      // writeChain 内的错误已通过 rejectDownload 处理
    }
    if (state.rejected) return;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.rejected = true;

    let data: Uint8Array | undefined;
    if (!state.streaming) {
      const totalLength = state.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      data = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of state.chunks) {
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    state.resolve({
      ...(data ? { data } : {}),
      totalBytes: state.receivedBytes,
      bytesWritten: state.streaming ? state.writtenBytes : state.receivedBytes,
      ...(state.meta ? { meta: state.meta } : {}),
      ...(state.meta?.etag ? { etag: state.meta.etag } : {}),
    });
  }

  private rejectDownload(
    state: DownloadState,
    error: Error,
    cancelReason: 'timeout' | 'user_cancel' | 'client_disconnect' = 'timeout',
  ): void {
    if (state.rejected) return;
    state.rejected = true;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    // 已有部分数据时也要取消 Host 侧读取；上层会从 sink 已写入字节处回退
    this.cancel(state.transferId, cancelReason);
    state.reject(error);
  }

  private cancel(transferId: string, reason: 'user_cancel' | 'timeout' | 'client_disconnect'): void {
    this.options.sendControl({
      type: WSMessageType.CMD_P2P_TRANSFER_CANCEL,
      payload: {
        transferId,
        reason,
        clientId: this.options.clientId,
        sessionId: this.options.sessionId,
      },
      timestamp: Date.now(),
      sessionId: this.options.sessionId,
    });
  }

  private waitForControl(
    match: (message: WSMessage) => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WSMessage> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new P2pTransferError('传输已取消', 'streaming', 'aborted'));
        return;
      }
      const waiter: ControlWaiter = {
        matches: match,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.finishWaiter(waiter);
          reject(new P2pTransferError('等待控制消息超时', 'streaming', 'timeout'));
        }, timeoutMs),
        signal,
      };
      const onAbort = () => {
        this.finishWaiter(waiter);
        reject(new P2pTransferError('传输已取消', 'streaming', 'aborted'));
      };
      waiter.onAbort = onAbort;
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  private finishWaiter(waiter: ControlWaiter): void {
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener('abort', waiter.onAbort!);
    this.waiters.delete(waiter);
  }

  private requireChannel(): RTCDataChannel {
    const channel = this.options.getDataChannel();
    if (!channel || channel.readyState !== 'open') {
      throw new Error('P2P 数据通道尚未建立');
    }
    return channel;
  }
}

