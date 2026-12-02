/**
 * Browser P2P 单文件传输客户端（M4 纵向切片）
 *
 * - 控制消息（授权/进度/完成/取消）走现有 Relay WebSocket；
 * - 文件字节走 rb-file-v1 DataChannel（P2pFrame codec）；
 * - 下载按 eof 帧 + RESP_P2P_TRANSFER_COMPLETE 双条件收尾，校验 seq/总字节；
 * - 上传复用 UPLOAD_START 元数据，逐块流式发送并等待 RESP_UPLOAD_ACK；
 * - 下载累积有硬上限（M4 Blob 路径，流式磁盘 sink 在 M5）。
 */
import {
  WSMessageType,
  decodeP2pFrame,
  encodeP2pFrame,
  type P2pFrameMeta,
  type UploadStartPayload,
  type WSMessage,
} from '@remotebridge/shared';
import { DataChannelTransport } from './data-channel-transport';

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const CHUNK_SIZE = 256 * 1024;
const FRAME_HEADROOM = 2048;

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
  controlTimeoutMs?: number;
  onProgress?: (info: P2pProgressInfo) => void;
}

interface ControlWaiter {
  match: (message: WSMessage) => boolean;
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
  resolve: (result: { data: Uint8Array; totalBytes: number }) => void;
  reject: (error: Error) => void;
}

export class P2pTransferClient {
  private readonly options: P2pTransferClientOptions;
  private readonly waiters = new Set<ControlWaiter>();
  private readonly downloads = new Map<string, DownloadState>();
  private readonly uploads = new Set<string>();

  constructor(options: P2pTransferClientOptions) {
    this.options = options;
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
      if (!waiter.match(message)) continue;
      this.finishWaiter(waiter);
      waiter.resolve(message);
      handled = true;
    }
    return handled;
  }

  async download(params: {
    transferId: string;
    token: string;
    rangeStart?: number;
    rangeEnd?: number;
    signal?: AbortSignal;
  }): Promise<{ data: Uint8Array; totalBytes: number }> {
    const channel = this.requireChannel();
    const transport = new DataChannelTransport(channel, {
      sessionId: this.options.sessionId,
      maxMessageSize: this.options.maxMessageSize,
    });
    const maxBytes = this.options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;

    let download!: DownloadState;
    const result = new Promise<{ data: Uint8Array; totalBytes: number }>((resolve, reject) => {
      download = {
        transferId: params.transferId,
        chunks: [],
        receivedBytes: 0,
        expectedSeq: 0,
        meta: null,
        eof: false,
        complete: false,
        rejected: false,
        resolve,
        reject,
      };
    });
    this.downloads.set(params.transferId, download);

    const onAbort = () => {
      this.cancel(params.transferId, 'user_cancel');
      this.rejectDownload(download, new Error('下载已取消'));
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    const unsubscribe = transport.onFrame((raw) => {
      if (download.rejected) return;
      let frame;
      try {
        frame = decodeP2pFrame(raw);
      } catch (err) {
        this.rejectDownload(download, err instanceof Error ? err : new Error('P2P 帧解码失败'));
        return;
      }
      if (frame.transferId !== params.transferId || frame.kind !== 'download') return;
      if (frame.seq !== download.expectedSeq) {
        this.rejectDownload(download, new Error(`P2P 下载序号不连续: expected=${download.expectedSeq}, got=${frame.seq}`));
        return;
      }
      if (frame.seq === 0) {
        if (!frame.meta) {
          this.rejectDownload(download, new Error('P2P 下载首帧缺少元数据'));
          return;
        }
        download.meta = frame.meta;
      }
      if (!download.meta) {
        this.rejectDownload(download, new Error('P2P 下载缺少元数据'));
        return;
      }
      download.receivedBytes += frame.data.byteLength;
      if (download.receivedBytes > maxBytes) {
        this.rejectDownload(download, new Error('P2P 下载超过内存上限'));
        return;
      }
      download.chunks.push(frame.data);
      download.expectedSeq += 1;
      if (frame.eof) {
        download.eof = true;
        const expectedBytes = download.meta.totalSize === 0
          ? 0
          : download.meta.rangeEnd - download.meta.rangeStart + 1;
        if (download.receivedBytes !== expectedBytes) {
          this.rejectDownload(download, new Error('P2P 下载字节数与声明不一致'));
          return;
        }
      }
      this.maybeResolveDownload(download);
    });

    try {
      this.options.sendControl({
        type: WSMessageType.CMD_P2P_TRANSFER_START,
        payload: {
          transferId: params.transferId,
          mode: 'download',
          token: params.token,
          ...(params.rangeStart !== undefined ? { rangeStart: params.rangeStart } : {}),
          ...(params.rangeEnd !== undefined ? { rangeEnd: params.rangeEnd } : {}),
          clientId: this.options.clientId,
          sessionId: this.options.sessionId,
        },
        timestamp: Date.now(),
        sessionId: this.options.sessionId,
      });

      return await withTimeout(result, this.options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS, 'P2P 下载超时');
    } catch (err) {
      this.rejectDownload(download, err instanceof Error ? err : new Error('P2P 下载失败'));
      throw err;
    } finally {
      unsubscribe();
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
    const channel = this.requireChannel();
    const transport = new DataChannelTransport(channel, {
      sessionId: this.options.sessionId,
      maxMessageSize: this.options.maxMessageSize,
    });
    const timeoutMs = this.options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    const transferId = params.transferId;
    this.uploads.add(transferId);

    try {
      const accepted = this.waitForControl(
        (msg) => msg.type === WSMessageType.RESP_P2P_TRANSFER_ACCEPTED
          && (msg.payload as any)?.transferId === transferId,
        timeoutMs,
        params.signal,
      );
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

      await accepted;

      const chunkSize = Math.max(
        1024,
        Math.min(CHUNK_SIZE, (this.options.maxMessageSize ?? 64 * 1024) - FRAME_HEADROOM),
      );
      let offset = 0;
      let seq = 0;
      while (offset < params.file.size) {
        if (params.signal?.aborted) {
          this.cancel(transferId, 'user_cancel');
          throw new Error('上传已取消');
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

      const done = await completion;
      const payload = done.payload as any;
      if (done.type === WSMessageType.RESP_UPLOAD_ERROR || done.type === WSMessageType.RESP_P2P_TRANSFER_ERROR) {
        throw new Error(payload?.message || 'P2P 上传失败');
      }
    } catch (err) {
      this.cancel(transferId, params.signal?.aborted ? 'user_cancel' : 'timeout');
      throw err;
    } finally {
      this.uploads.delete(transferId);
      await transport.close('upload finished');
    }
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
        this.rejectDownload(state, new Error(payload?.message || 'P2P 下载失败'));
        return true;
      default:
        return false;
    }
  }

  private maybeResolveDownload(state: DownloadState): void {
    if (state.rejected || !state.eof || !state.complete) return;
    const totalLength = state.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const data = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of state.chunks) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    state.rejected = true;
    state.resolve({ data, totalBytes: totalLength });
  }

  private rejectDownload(state: DownloadState, error: Error): void {
    if (state.rejected) return;
    state.rejected = true;
    this.cancel(state.transferId, 'timeout');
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
        reject(new Error('传输已取消'));
        return;
      }
      const waiter: ControlWaiter = {
        match,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.finishWaiter(waiter);
          reject(new Error('等待控制消息超时'));
        }, timeoutMs),
        signal,
      };
      const onAbort = () => {
        this.finishWaiter(waiter);
        reject(new Error('传输已取消'));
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

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}
