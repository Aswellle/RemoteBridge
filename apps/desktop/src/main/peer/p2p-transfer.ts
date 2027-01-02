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
  TransferSession,
  TransferState,
  WSMessageType,
  decodeP2pFrame,
  encodeP2pFrame,
  type CmdP2pTransferCancelPayload,
  type CmdP2pTransferStartPayload,
  type CmdP2pUploadStopPayload,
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
const MIN_CHUNK_SIZE = 16 * 1024;
const MAX_CONFIGURED_CHUNK_SIZE = 1024 * 1024;
const FRAME_HEADROOM = 2048;
const PROGRESS_INTERVAL_MS = 250;

/** 解析 P2P chunk 大小配置：RB_P2P_CHUNK_SIZE（字节，钳制 16 KiB–1 MiB）。 */
export function configuredP2pChunkSize(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.RB_P2P_CHUNK_SIZE);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CHUNK_SIZE;
  return Math.min(MAX_CONFIGURED_CHUNK_SIZE, Math.max(MIN_CHUNK_SIZE, Math.floor(parsed)));
}

/** 实际 chunk 大小：不超过 DataChannel 单帧上限（扣除帧头）。 */
export function resolveP2pChunkSize(
  maxMessageSize: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const maxPayload = maxMessageSize - FRAME_HEADROOM;
  return Math.max(1024, Math.min(configuredP2pChunkSize(env), maxPayload));
}

/** Host 已确认写入的续传点（来自 pausedUploads） */
export interface UploadPauseSnapshot {
  receivedBytes: number;
  nextSeq: number;
  totalSize: number;
  status: 'paused' | 'completed' | 'unknown';
  savedPath?: string;
  sha256?: string;
}

export interface P2pTransferManagerOptions {
  sendControl: (message: Partial<WSMessage>) => boolean;
  openDownload: (params: OpenDownloadParams) => Promise<OpenDownloadResult>;
  /** p2pHandle → 下载令牌（一次性、clientId/sessionId 绑定） */
  consumeDownloadHandle?: (handle: string, clientId: string, sessionId: string) => string | null;
  beginUpload: typeof beginUploadTransfer;
  processUploadChunk: typeof processUploadChunkData;
  cancelUpload: typeof cancelUploadTransfer;
  /**
   * 把上传停在 Host 已确认写入的位置（保留临时文件与 sidecar）。
   * clientId/sessionId 用于拒绝跨客户端操作；返回 null 表示没有可续传状态。
   */
  pauseUpload: (
    transferId: string,
    clientId?: string,
    sessionId?: string,
  ) => Promise<UploadPauseSnapshot | null>;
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
  /** 已收到 eof、正在 finalize 的上传：通道关闭时不能暂停它们 */
  private readonly uploadFinalizing = new Set<string>();
  private readonly lastProgressAt = new Map<string, number>();
  private disposed = false;
  /** 控制面断开期间为 true：已有传输继续，新传输请求一律拒绝 */
  private controlDegraded = false;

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
      if (sid !== sessionId) continue;
      this.uploads.delete(transferId);
      if (this.uploadFinalizing.has(transferId)) continue;
      // 通道意外关闭：保留 Host 已落盘的临时文件，等浏览器用
      // CMD_P2P_UPLOAD_STOP / CMD_UPLOAD_RESUME 拿到确认 offset 后续传。
      void this.options.pauseUpload(transferId, undefined, sessionId).catch((err) => {
        this.options.logger?.warn('P2P 上传暂停失败，改为取消:', { transferId, err });
        return this.options.cancelUpload(transferId, 'P2P 通道已关闭').then(() => null);
      });
    }
  }

  handleStart(payload: CmdP2pTransferStartPayload): void {
    if (this.disposed) return;
    if (this.controlDegraded) {
      this.sendError(
        payload.transferId,
        'P2P_CONTROL_DEGRADED',
        '控制面未恢复，暂不受理新的 P2P 传输',
        payload.sessionId,
        payload.clientId,
      );
      return;
    }
    if (payload.mode === 'download') {
      void this.startDownload(payload);
    } else {
      void this.startUpload(payload);
    }
  }

  handleCancel(payload: CmdP2pTransferCancelPayload): void {
    const download = this.downloads.get(payload.transferId);
    if (download) {
      if (!payload.sessionId || download.sessionId !== payload.sessionId) return;
      download.controller.abort();
      this.downloads.delete(payload.transferId);
      return;
    }
    const uploadSession = this.uploads.get(payload.transferId);
    if (uploadSession !== undefined) {
      if (!payload.sessionId || uploadSession !== payload.sessionId) return;
      this.uploads.delete(payload.transferId);
      void this.options.cancelUpload(payload.transferId, 'P2P 传输已取消');
    }
  }

  /** 浏览器检测到 DataChannel 不可用时，要求 Host 暂停并返回确认 offset */
  handleStop(payload: CmdP2pUploadStopPayload): void {
    if (this.disposed) return;
    void this.stopUpload(payload);
  }

  private async stopUpload(payload: CmdP2pUploadStopPayload): Promise<void> {
    const { transferId, sessionId, clientId } = payload;
    const ownerSession = this.uploads.get(transferId);
    if (ownerSession !== undefined) {
      // 只有该上传所属会话才能把它从 P2P 活动表里移除；其他会话的 STOP
      // 不能打断/解绑别人的上传（pauseUpload 的归属校验是第二道防线）。
      if (!sessionId || ownerSession !== sessionId) {
        this.sendError(transferId, 'TRANSFER_FORBIDDEN', '无权操作该上传任务', sessionId, clientId);
        return;
      }
      this.uploads.delete(transferId);
    }
    try {
      let snapshot = await this.options.pauseUpload(transferId, clientId, sessionId);
      // 通道关闭与 CMD_P2P_UPLOAD_STOP 可能并发触发暂停：第一个调用完成
      // 关闭写入流后才会登记 pausedUploads。短暂重试，避免把正在暂停的
      // 上传误报成 unknown（会让浏览器放弃续传点）。
      for (let i = 0; !snapshot && i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        snapshot = await this.options.pauseUpload(transferId, clientId, sessionId);
      }
      this.sendStopped(transferId, snapshot, sessionId, clientId);
    } catch (err) {
      this.options.logger?.error('P2P 上传停止失败:', err);
      this.sendStopped(transferId, null, sessionId, clientId);
    }
  }

  private sendStopped(
    transferId: string,
    snapshot: UploadPauseSnapshot | null,
    sessionId?: string,
    clientId?: string,
  ): void {
    this.sendControl({
      type: WSMessageType.RESP_P2P_UPLOAD_STOPPED,
      payload: {
        transferId,
        status: snapshot?.status ?? 'unknown',
        receivedBytes: snapshot?.receivedBytes ?? 0,
        nextSeq: snapshot?.nextSeq ?? 0,
        totalSize: snapshot?.totalSize ?? 0,
        ...(snapshot?.savedPath ? { savedPath: snapshot.savedPath } : {}),
        ...(snapshot?.sha256 ? { sha256: snapshot.sha256 } : {}),
        clientId,
        sessionId,
      },
    });
  }

  /**
   * 控制面断开：进入降级状态，但保留已建立的 DataChannel。
   *
   * 已在传输中的下载/上传继续走数据面，不再接受新的 P2P 传输请求——
   * 新传输需要控制消息授权，控制面不可用时也无从发起。宽限期由
   * PeerManager 负责，到期关闭 PeerConnection 会自然触发 detachChannel。
   */
  handleControlClosed(reason = 'control connection closed'): void {
    if (this.disposed) return;
    this.controlDegraded = true;
    this.options.logger?.warn('控制面断开，P2P 传输进入降级状态', {
      reason,
      channels: this.channels.size,
      downloads: this.downloads.size,
      uploads: this.uploads.size,
    });
  }

  handleControlOpened(): void {
    if (!this.controlDegraded) return;
    this.controlDegraded = false;
    this.options.logger?.info('控制面已恢复，P2P 传输恢复受理', {
      channels: this.channels.size,
    });
  }

  dispose(reason = 'disposed'): void {
    this.disposed = true;
    this.controlDegraded = false;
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
    const { transferId, sessionId, clientId, rangeStart, rangeEnd } = payload;
    if (!sessionId || !clientId) {
      this.sendError(transferId, 'INVALID_P2P_START', '缺少 session/client', sessionId, clientId);
      return;
    }
    let token = payload.token;
    if (!token && payload.p2pHandle) {
      token = this.options.consumeDownloadHandle?.(payload.p2pHandle, clientId, sessionId) ?? undefined;
      if (!token) {
        this.sendError(transferId, 'INVALID_P2P_HANDLE', 'P2P 下载授权无效或已过期', sessionId, clientId);
        return;
      }
    }
    if (!token) {
      this.sendError(transferId, 'INVALID_P2P_START', '缺少下载授权', sessionId, clientId);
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
    // Host 侧同样走统一状态机：P2P 与后续 WSS 回退共用同一份状态与偏移记录，
    // 便于两端日志与诊断对齐（客户端断开会由上层 CMD_P2P_UPLOAD_STOP 或
    // CMD_CANCEL_TRANSFER 收尾）。
    const session = new TransferSession({
      transferId,
      direction: 'download',
      path: 'webrtc-direct',
      totalBytes: opened.totalSize,
      sessionId,
      clientId,
    });
    session.transition(TransferState.ACCEPTED);
    this.sendControl({
      type: WSMessageType.RESP_P2P_TRANSFER_ACCEPTED,
      payload: {
        transferId,
        mode: 'download',
        totalSize: opened.totalSize,
        rangeStart: opened.start,
        rangeEnd: opened.end,
        etag: opened.etag,
        clientId,
        sessionId,
      },
    });

    try {
      session.transition(TransferState.STREAMING);
      await this.streamDownload(payload, opened, channel.transport, controller.signal, session);
      if (!controller.signal.aborted) {
        session.transition(TransferState.COMPLETED);
      }
    } catch (err: any) {
      if (controller.signal.aborted) {
        session.transition(TransferState.CANCELLED);
      } else {
        this.options.logger?.error('P2P 下载失败:', err);
        session.transition(TransferState.FAILED, { errorCode: 'P2P_DOWNLOAD_FAILED' });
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
    session?: TransferSession,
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
          etag: opened.etag,
        },
      });
      await transport.sendFrame(frame, signal);
      this.sendControl({
        type: WSMessageType.RESP_P2P_TRANSFER_COMPLETE,
        payload: { transferId, mode: 'download', totalBytes: 0, clientId, sessionId },
      });
      return;
    }

    const chunkSize = resolveP2pChunkSize(transport.info.maxMessageSize);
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
                etag: opened.etag,
              },
            }
            : {}),
        };
        await transport.sendFrame(encodeP2pFrame(frame), signal);
        sentBytes = meta.sentBytes;
        try {
          session?.recordProgress(sentBytes);
        } catch {
          // 偏移校验失败不应中断正在进行的读取；由完成/失败分支统一收尾
        }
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
    if (!upload || !sessionId || !clientId) {
      this.sendError(transferId, 'INVALID_P2P_START', '缺少上传元数据或会话信息', sessionId, clientId);
      return;
    }
    // 协议约定 transferId 必须等于 uploadId；不一致时 DataChannel 帧与
    // 上传状态机的键会错位，可被用来覆盖/注入其他会话的 uploadId。
    if (upload.uploadId !== transferId) {
      this.sendError(transferId, 'INVALID_P2P_START', 'transferId 必须与 uploadId 一致', sessionId, clientId);
      return;
    }
    const channel = this.channels.get(sessionId);
    if (!channel || !channel.transport.isOpen()) {
      this.sendError(transferId, 'P2P_CHANNEL_NOT_OPEN', 'P2P 数据通道尚未建立', sessionId, clientId);
      return;
    }
    // transferId 所有权冲突：已有会话持有该 P2P 上传，或 WS/其他传输已锁定
    if (
      this.uploads.has(transferId) ||
      this.uploadQueues.has(transferId) ||
      transferTransportRegistry.has(transferId)
    ) {
      this.sendError(transferId, 'TRANSFER_BUSY', '该上传任务已被占用', sessionId, clientId);
      return;
    }

    const started = await this.options.beginUpload({
      ...upload,
      clientId,
      sessionId,
    }, 'p2p');
    if (!started) {
      this.sendError(transferId, 'UPLOAD_REJECTED', '上传初始化被拒绝', sessionId, clientId);
      return;
    }
    // 初始化期间通道可能已关闭/被替换或管理器已销毁：此时不能登记所有权，
    // 直接取消刚建立的上传，避免留下无主的活动上传。
    const currentChannel = this.channels.get(sessionId);
    if (this.disposed || currentChannel !== channel || !currentChannel.transport.isOpen()) {
      await this.options.cancelUpload(transferId, 'P2P 通道已关闭').catch(() => {});
      this.sendError(transferId, 'P2P_CHANNEL_NOT_OPEN', 'P2P 数据通道尚未建立', sessionId, clientId);
      return;
    }
    // 异步初始化期间同一 transferId 可能被并发请求抢占：只有先成功登记
    // 所有权的会话可以继续；后来者取消自己的上传（不同 uploadId 场景不会到这里，
    // 同 uploadId 已被 beginUpload 的重复检查/传输注册表拒绝）。
    if (this.uploads.has(transferId)) {
      await this.options.cancelUpload(transferId, '该上传任务已被占用').catch(() => {});
      this.sendError(transferId, 'TRANSFER_BUSY', '该上传任务已被占用', sessionId, clientId);
      return;
    }
    this.uploads.set(transferId, sessionId);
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

    if (frame.eof) this.uploadFinalizing.add(frame.transferId);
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
      })
      .finally(() => {
        this.uploadFinalizing.delete(frame.transferId);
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
