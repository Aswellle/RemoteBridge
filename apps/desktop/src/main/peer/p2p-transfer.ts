/**
 * Host P2P 单文件纵向切片（M4）
 *
 * - 下载：复用 openAuthorizedDownload（DownloadToken + 白名单 + TOCTOU + Range）
 *   与 streamFileRange，把块编码为 P2pFrame 经 DataChannel 发送；
 * - 上传：复用 beginUploadTransfer / processUploadChunkData（临时文件、hash、
 *   quota、冲突策略、原子 rename），DataChannel 只替换字节入站通道；
 * - 控制消息（授权/进度/完成/取消）仍走 Relay WebSocket；
 * - 同一 transferId 由 registry 锁定到 p2p，Legacy WS 不能同时写；
 * - DataChannel 按 session 复用，transport.close 不关闭底层通道。
 */
import {
  WSMessageType,
  decodeP2pFrame,
  encodeP2pFrame,
  type CmdP2pTransferCancelPayload,
  type CmdP2pTransferStartPayload,
  type P2pFrame,
  type WSMessage,
} from '@remotebridge/shared';
import type { NativeDataChannel } from './peer-manager';
import { WebRtcDataChannelTransport } from './webrtc-transport';
import { streamFileRange } from '../transfer/file-stream';
import type { OpenDownloadParams, OpenDownloadResult } from '../transfer/open-download';
import { transferTransportRegistry } from '../transfer/transfer-registry';
import type {
  beginUploadTransfer,
  processUploadChunkData,
  cancelUploadTransfer,
} from '../ws-client/handlers';

const DEFAULT_CHUNK_SIZE = 256 * 1024;
const FRAME_HEADROOM = 2048;
const PROGRESS_INTERVAL_MS = 250;

export interface P2pTransferManagerOptions {
  sendControl: (message: Partial<WSMessage>) => boolean;
  openDownload: (params: OpenDownloadParams) => Promise<OpenDownloadResult>;
  beginUpload: typeof beginUploadTransfer;
  processUploadChunk: typeof processUploadChunkData;
  cancelUpload: typeof cancelUploadTransfer;
  logger?: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}

interface SessionChannel {
  transport: WebRtcDataChannelTransport;
  unsubscribeFrame: () => void;
  unsubscribeClose: () => void;
}

interface ActiveDownload {
  sessionId: string;
  clientId?: string;
  controller: AbortController;
}

export class P2pTransferManager {
  private readonly options: P2pTransferManagerOptions;
  private readonly channels = new Map<string, SessionChannel>();
  private readonly downloads = new Map<string, ActiveDownload>();
  private readonly uploads = new Map<string, string>(); // transferId -> sessionId
  private readonly uploadQueues = new Map<string, Promise<void>>();
  private readonly lastProgressAt = new Map<string, number>();
  private disposed = false;

  constructor(options: P2pTransferManagerOptions) {
    this.options = options;
  }

  /** PeerManager 收到 rb-file-v1 时调用 */
  attachChannel(sessionId: string, dc: NativeDataChannel): void {
    if (this.disposed) return;
    const existing = this.channels.get(sessionId);
    if (existing) {
      this.detachChannel(sessionId, 'channel replaced');
    }
    const transport = new WebRtcDataChannelTransport(dc, {
      sessionId,
      closeChannel: false,
    });
    const unsubscribeFrame = transport.onFrame((frame) => this.routeFrame(sessionId, frame));
    const unsubscribeClose = transport.onClose(() => this.detachChannel(sessionId, 'channel closed'));
    this.channels.set(sessionId, { transport, unsubscribeFrame, unsubscribeClose });
    this.options.logger?.info('P2P 数据通道已就绪', { sessionId });
  }

  detachChannel(sessionId: string, reason = 'detached'): void {
    const channel = this.channels.get(sessionId);
    if (channel) {
      channel.unsubscribeFrame();
      channel.unsubscribeClose();
      void channel.transport.close(reason);
      this.channels.delete(sessionId);
    }
    for (const [transferId, active] of [...this.downloads]) {
      if (active.sessionId === sessionId) {
        active.controller.abort();
        this.downloads.delete(transferId);
      }
    }
    for (const [transferId, sid] of [...this.uploads]) {
      if (sid === sessionId) {
        this.uploads.delete(transferId);
        void this.options.cancelUpload(transferId, 'P2P 通道已关闭');
      }
    }
  }

  handleStart(payload: CmdP2pTransferStartPayload): void {
    if (this.disposed) return;
    if (payload.mode === 'download') {
      void this.startDownload(payload);
    } else {
      void this.startUpload(payload);
    }
  }

  handleCancel(payload: CmdP2pTransferCancelPayload): void {
    const download = this.downloads.get(payload.transferId);
    if (download) {
      download.controller.abort();
      this.downloads.delete(payload.transferId);
      return;
    }
    if (this.uploads.has(payload.transferId)) {
      this.uploads.delete(payload.transferId);
      void this.options.cancelUpload(payload.transferId, 'P2P 传输已取消');
    }
  }

  dispose(reason = 'disposed'): void {
    this.disposed = true;
    for (const sessionId of [...this.channels.keys()]) {
      this.detachChannel(sessionId, reason);
    }
    for (const active of this.downloads.values()) {
      active.controller.abort();
    }
    this.downloads.clear();
    this.uploads.clear();
    this.uploadQueues.clear();
  }

  private async startDownload(payload: CmdP2pTransferStartPayload): Promise<void> {
    const { transferId, token, sessionId, clientId, rangeStart, rangeEnd } = payload;
    if (!sessionId || !clientId || !token) {
      this.sendError(transferId, 'INVALID_P2P_START', '缺少 session/client/token', sessionId, clientId);
      return;
    }
    const channel = this.channels.get(sessionId);
    if (!channel || !channel.transport.isOpen()) {
      this.sendError(transferId, 'P2P_CHANNEL_NOT_OPEN', 'P2P 数据通道尚未建立', sessionId, clientId);
      return;
    }
    if (!transferTransportRegistry.bind(transferId, 'p2p')) {
      this.sendError(transferId, 'TRANSFER_BUSY', '该传输已绑定其他数据通道', sessionId, clientId);
      return;
    }

    const opened = await this.options.openDownload({
      token,
      clientId,
      rangeStart,
      rangeEnd,
      action: 'P2P_FETCH',
    });
    if (!opened.ok) {
      transferTransportRegistry.release(transferId);
      this.sendError(transferId, opened.code, opened.message, sessionId, clientId);
      return;
    }

    const controller = new AbortController();
    this.downloads.set(transferId, { sessionId, clientId, controller });
    this.sendControl({
      type: WSMessageType.RESP_P2P_TRANSFER_ACCEPTED,
      payload: { transferId, mode: 'download', clientId, sessionId },
    });

    try {
      await this.streamDownload(payload, opened, channel.transport, controller.signal);
    } catch (err: any) {
      if (!controller.signal.aborted) {
        this.options.logger?.error('P2P 下载失败:', err);
        this.sendError(transferId, 'P2P_DOWNLOAD_FAILED', err?.message || 'P2P 下载失败', sessionId, clientId);
      }
    } finally {
      this.downloads.delete(transferId);
      transferTransportRegistry.release(transferId);
      await opened.handle.close().catch(() => {});
    }
  }

  private async streamDownload(
    payload: CmdP2pTransferStartPayload,
    opened: Extract<OpenDownloadResult, { ok: true }>,
    transport: WebRtcDataChannelTransport,
    signal: AbortSignal,
  ): Promise<void> {
    const { transferId, sessionId, clientId } = payload;
    const totalSize = opened.totalSize;
    const rangeLength = totalSize === 0 ? 0 : opened.end - opened.start + 1;

    if (totalSize === 0) {
      const frame = encodeP2pFrame({
        kind: 'download',
        transferId,
        seq: 0,
        eof: true,
        data: new Uint8Array(0),
        meta: {
          totalSize: 0,
          rangeStart: 0,
          rangeEnd: 0,
          contentType: opened.contentType,
          fileName: opened.fileName,
        },
      });
      await transport.sendFrame(frame, signal);
      this.sendControl({
        type: WSMessageType.RESP_P2P_TRANSFER_COMPLETE,
        payload: { transferId, mode: 'download', totalBytes: 0, clientId, sessionId },
      });
      return;
    }

    const chunkSize = Math.max(
      1024,
      Math.min(DEFAULT_CHUNK_SIZE, transport.info.maxMessageSize - FRAME_HEADROOM),
    );
    let sentBytes = 0;

    const result = await streamFileRange({
      handle: opened.handle,
      start: opened.start,
      end: opened.end,
      chunkSize,
      signal,
      beforeChunk: async () => {
        await transport.waitForCapacity(chunkSize, signal);
        return !signal.aborted;
      },
      sendChunk: async (chunk, meta) => {
        const frame: P2pFrame = {
          kind: 'download',
          transferId,
          seq: meta.seq,
          eof: meta.eof,
          data: chunk,
          ...(meta.seq === 0
            ? {
              meta: {
                totalSize,
                rangeStart: opened.start,
                rangeEnd: opened.end,
                contentType: opened.contentType,
                fileName: opened.fileName,
              },
            }
            : {}),
        };
        await transport.sendFrame(encodeP2pFrame(frame), signal);
        sentBytes = meta.sentBytes;
        this.sendProgress(transferId, 'download', sentBytes, rangeLength, clientId, sessionId);
        return true;
      },
    });

    if (result.completed) {
      this.sendControl({
        type: WSMessageType.RESP_P2P_TRANSFER_COMPLETE,
        payload: { transferId, mode: 'download', totalBytes: sentBytes, clientId, sessionId },
      });
      return;
    }
    if (!signal.aborted) {
      this.sendError(transferId, 'P2P_TRUNCATED', 'P2P 下载未完成', sessionId, clientId);
    }
  }

  private async startUpload(payload: CmdP2pTransferStartPayload): Promise<void> {
    const upload = payload.upload;
    const { transferId, sessionId, clientId } = payload;
    if (!upload) {
      this.sendError(transferId, 'INVALID_P2P_START', '缺少上传元数据', sessionId, clientId);
      return;
    }
    const channel = this.channels.get(sessionId ?? '');
    if (!channel || !channel.transport.isOpen()) {
      this.sendError(transferId, 'P2P_CHANNEL_NOT_OPEN', 'P2P 数据通道尚未建立', sessionId, clientId);
      return;
    }

    this.uploads.set(transferId, sessionId ?? '');
    const started = await this.options.beginUpload({
      ...upload,
      clientId,
      sessionId,
    }, 'p2p');
    if (!started) {
      this.uploads.delete(transferId);
      this.sendError(transferId, 'UPLOAD_REJECTED', '上传初始化被拒绝', sessionId, clientId);
      return;
    }
    this.sendControl({
      type: WSMessageType.RESP_P2P_TRANSFER_ACCEPTED,
      payload: { transferId, mode: 'upload', clientId, sessionId },
    });
  }

  private routeFrame(sessionId: string, raw: Uint8Array): void {
    let frame: P2pFrame;
    try {
      frame = decodeP2pFrame(raw);
    } catch (err) {
      this.options.logger?.warn('P2P 帧解码失败', { sessionId, err });
      return;
    }
    if (frame.kind !== 'upload') {
      this.options.logger?.warn('Host 忽略非上传 P2P 帧', { sessionId, kind: frame.kind });
      return;
    }
    if (this.uploads.get(frame.transferId) !== sessionId) {
      this.options.logger?.warn('P2P 上传帧没有匹配的 transfer', { transferId: frame.transferId });
      return;
    }

    const prev = this.uploadQueues.get(frame.transferId) ?? Promise.resolve();
    const next = prev
      .then(() => this.options.processUploadChunk(frame.transferId, frame.seq, frame.eof, Buffer.from(frame.data)))
      .then(() => {
        if (frame.eof) {
          this.uploads.delete(frame.transferId);
          this.uploadQueues.delete(frame.transferId);
        }
      })
      .catch((err) => {
        this.options.logger?.error('P2P 上传 chunk 处理失败:', err);
      });
    this.uploadQueues.set(frame.transferId, next);
  }

  private sendProgress(
    transferId: string,
    mode: 'download' | 'upload',
    transferredBytes: number,
    totalBytes: number | undefined,
    clientId?: string,
    sessionId?: string,
  ): void {
    const now = Date.now();
    const last = this.lastProgressAt.get(transferId) ?? 0;
    if (now - last < PROGRESS_INTERVAL_MS && transferredBytes !== totalBytes) return;
    this.lastProgressAt.set(transferId, now);
    this.sendControl({
      type: WSMessageType.RESP_P2P_TRANSFER_PROGRESS,
      payload: { transferId, mode, transferredBytes, totalBytes, clientId, sessionId },
    });
  }

  private sendError(
    transferId: string,
    code: string,
    message: string,
    sessionId?: string,
    clientId?: string,
  ): void {
    this.sendControl({
      type: WSMessageType.RESP_P2P_TRANSFER_ERROR,
      payload: { transferId, code, message, clientId, sessionId },
    });
  }

  private sendControl(message: Partial<WSMessage>): void {
    try {
      this.options.sendControl({
        ...message,
        id: (message as any).id ?? undefined,
        timestamp: message.timestamp ?? Date.now(),
      });
    } catch (err) {
      this.options.logger?.warn('发送 P2P 控制消息失败:', err);
    }
  }
}
