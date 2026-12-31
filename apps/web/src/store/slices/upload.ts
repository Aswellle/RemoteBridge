import {
  WSMessage,
  WSMessageType,
  UploadCategory,
  UploadConflictPolicy,
  UploadStartPayload,
  RespP2pUploadStoppedPayload,
  MAX_UPLOAD_FILE_BYTES,
  TransferTransportError,
} from '@remotebridge/shared';
import { logger } from '@/lib/logger';
import { RelayWsTransferTransport } from '@/lib/transfer/relay-ws-transport';
import { getUploadCategoryForFile } from '@/lib/upload-options';
import { FileTooLargeError, hashFileSha256 } from '@/lib/file-hash';
import { requestUploadResume } from '@/lib/upload-negotiation';
import { releaseUploadAckTracker, startUploadAttemptTracker } from '@/lib/upload-ack';
import { getWebPeerSession } from '@/lib/peer/session';
import { rememberRetryableUpload, takeRetryableUpload } from '@/lib/upload-retry';
import {
  clearPersistedUploads,
  loadPersistedUploads,
  matchesPersistedUpload,
  persistPendingUpload,
  removePersistedUpload,
} from '@/lib/upload-resume-store';
import {
  getSourceHandle,
  loadSourceHandle,
  persistSourceHandle,
  removeSourceHandle,
  restoreSourceFile,
} from '@/lib/upload/source-handle-store';
import { showErrorToast } from '../feedback';
import { getOrCreateClientId } from '../identity';
import type { AppState } from '../app-store';
import type { StoreSliceContext } from './context';

export interface SendFileOptions {
  /** 保存到 Host 的哪个配置目录；缺省按文件类型 */
  targetCategory?: UploadCategory;
  /** 同名文件处理策略；缺省自动重命名 */
  conflictPolicy?: UploadConflictPolicy;
}

interface BoundStore {
  getState: () => AppState;
  setState: (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void;
}

let boundStore: BoundStore | null = null;

/** app-store 创建 useAppStore 后调用，供模块级上传 helper 读取/同步 store 投影 */
export function bindUploadSliceStore(store: BoundStore): void {
  boundStore = store;
}

function getBoundStore(): BoundStore {
  if (!boundStore) throw new Error('upload slice store not bound');
  return boundStore;
}

type UploadActions = Pick<
  AppState,
  'sendFile' | 'resumePendingUploads' | 'retryUpload' | 'restoreUploadSources' | 'resumePersistedUpload'
>;

// ===== 上传发送与断点续传 =====
// File 对象只保存在内存里：页面刷新后无法续传（需要用户重新选择文件），
// 但同一页面内的 WebSocket 临时断线可以在重连后继续。
interface PendingUpload {
  file: File;
  options?: SendFileOptions;
  /** UPLOAD_START 已发出 */
  started: boolean;
  /** UPLOAD_START 所在的连接；重连后与新连接不同，需要先恢复 */
  socket: WebSocket | null;
  resuming: boolean;
}

const pendingUploads = new Map<string, PendingUpload>();

/**
 * 每个 uploadId 当前有效的传输尝试令牌与中止控制器。
 * 重连后新一次 streamUpload 会替换令牌并中止旧循环，旧循环醒来后
 * 只能静默退出，不能把新尝试的状态改回 paused/error。
 */
const uploadAttemptTokens = new Map<string, symbol>();
const uploadAbortControllers = new Map<string, AbortController>();

/**
 * 把在途上传集合同步到 store。
 *
 * `pendingUploads` 是模块级 Map，React 看不见它的变化；而「刷新后自动续传」
 * 发生在 `onopen` 的异步流程里，恢复面板若只在挂载时取一次快照，就会在
 * 自动续传已经接管之后仍提示用户重新选择文件。store 上的 `pendingUploadIds`
 * 是同一份数据的可见投影，变更入口统一走下面的 set/delete/clear。
 */
function syncPendingUploadIds(): void {
  const ids = [...pendingUploads.keys()];
  const previous = getBoundStore().getState().pendingUploadIds;
  if (previous.length === ids.length && previous.every((id, i) => id === ids[i])) return;
  getBoundStore().setState({ pendingUploadIds: ids });
}

function setPendingUpload(uploadId: string, pending: PendingUpload): void {
  pendingUploads.set(uploadId, pending);
  syncPendingUploadIds();
}

function deletePendingUpload(uploadId: string): boolean {
  const removed = pendingUploads.delete(uploadId);
  if (removed) syncPendingUploadIds();
  return removed;
}

export function pendingUploadCountForTests(): number {
  return pendingUploads.size;
}

/** ACK/ERROR 到达后释放 File 引用与 ACK 跟踪器 */
export function finishPendingUpload(uploadId: string): void {
  uploadAbortControllers.get(uploadId)?.abort();
  uploadAbortControllers.delete(uploadId);
  uploadAttemptTokens.delete(uploadId);
  deletePendingUpload(uploadId);
  removePersistedUpload(uploadId);
  void removeSourceHandle(uploadId);
  releaseUploadAckTracker(uploadId);
}

/** 用户取消后释放 File 引用（Host 侧暂停文件由 TTL 或重连后的取消清理） */
export function cancelPendingUpload(uploadId: string): void {
  uploadAbortControllers.get(uploadId)?.abort();
  uploadAbortControllers.delete(uploadId);
  uploadAttemptTokens.delete(uploadId);
  deletePendingUpload(uploadId);
  removePersistedUpload(uploadId);
  void removeSourceHandle(uploadId);
  releaseUploadAckTracker(uploadId);
}

export function hasPendingUpload(uploadId: string): boolean {
  return pendingUploads.has(uploadId);
}

/** Host 离线时停止发送并转为暂停；重新上线后由 resumePendingUploads 恢复 */
export function pausePendingUploads(): void {
  for (const [uploadId, pending] of pendingUploads) {
    if (!pending.started) continue;
    const message = getBoundStore().getState().messages.find((m) => m.uploadId === uploadId);
    if (message?.uploadStatus === 'uploading') {
      markUploadPaused(uploadId);
    }
  }
}

/**
 * 上传失败后把 File 转移到重试表，传输中心因此可以「重试」。
 * 用户主动取消会先删除 pending，这里自然成为 no-op。
 */
export function movePendingUploadToRetry(uploadId: string): void {
  // disconnect 清理会先于在途 streamUpload 醒来执行：退出会话后不应把
  // File 引用塞回 retry 表滞留内存且 UI 不可见
  if (sessionTeardownInProgress) return;
  const pending = pendingUploads.get(uploadId);
  removePersistedUpload(uploadId);
  if (!pending) return;
  deletePendingUpload(uploadId);
  rememberRetryableUpload(uploadId, pending.file, pending.options);
}

export function clearPendingUploads(): void {
  pendingUploads.clear();
  syncPendingUploadIds();
  clearPersistedUploads();
}

/** 会话退出清理期间置位，防止清理后的迟到回调重建重试表 */
let sessionTeardownInProgress = false;

/** disconnect 清理时调用：置位标志并在宏任务结束后复位 */
export function beginSessionTeardown(): void {
  sessionTeardownInProgress = true;
  setTimeout(() => {
    sessionTeardownInProgress = false;
  }, 0);
}

function markUploadPaused(uploadId: string): void {
  getBoundStore().getState().updateFileMessage(uploadId, {
    uploadStatus: 'paused',
    uploadError: '连接已断开，等待重连后继续',
  });
}

/**
 * 浏览器侧上传帧编码（浏览器没有 Buffer，不能直接用 shared 的 Node codec）。
 * 与 packages/shared/src/file-tunnel-codec.ts 的 UPLOAD_VERSION=1 布局保持一致：
 * [version][flags][transferIdLen u16BE][transferId][seq u32BE][dataLen u32BE][payload]
 */
function buildUploadFrame(
  uploadId: string,
  seq: number,
  eof: boolean,
  data: Uint8Array,
): Uint8Array {
  const transferIdBytes = new TextEncoder().encode(uploadId);
  const headerLen = 1 + 1 + 2 + transferIdBytes.length + 4 + 4;
  const frame = new Uint8Array(headerLen + data.length);
  const view = new DataView(frame.buffer);
  let pos = 0;
  view.setUint8(pos, 1); pos += 1;                 // version
  view.setUint8(pos, eof ? 0b01 : 0); pos += 1;    // flags
  view.setUint16(pos, transferIdBytes.length); pos += 2;
  frame.set(transferIdBytes, pos); pos += transferIdBytes.length;
  view.setUint32(pos, seq); pos += 4;
  view.setUint32(pos, data.length); pos += 4;
  frame.set(data, pos);
  return frame;
}

function sendUploadEnd(socket: WebSocket, uploadId: string, sessionId?: string | null): void {
  socket.send(JSON.stringify({
    id: crypto.randomUUID(),
    type: WSMessageType.UPLOAD_END,
    payload: { uploadId, clientId: getOrCreateClientId(), sessionId: sessionId || undefined },
    timestamp: Date.now(),
    sessionId: sessionId || undefined,
  } satisfies WSMessage));
}

function sendUploadCancel(
  socket: WebSocket,
  uploadId: string,
  reason: 'user_cancel' | 'client_disconnect' | 'timeout',
  sessionId?: string | null,
): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({
    type: WSMessageType.UPLOAD_CANCEL,
    payload: { uploadId, reason },
    timestamp: Date.now(),
    sessionId: sessionId || undefined,
  }));
}

/**
 * 从指定偏移继续读取文件并发送。socket 在开始时固定：连接一旦被替换，
 * 绝不能把后续分块发到尚未收到 UPLOAD_START 的新连接上。
 */
async function streamUpload(
  uploadId: string,
  file: File,
  socket: WebSocket,
  startOffset: number,
  startSeq: number,
  sessionId?: string | null,
): Promise<'sent' | 'paused' | 'aborted'> {
  const CHUNK_SIZE = 256 * 1024;
  let offset = startOffset;
  let seq = startSeq;

  // 二进制帧统一经 TransferTransport 发送。Legacy Relay 适配器共享控制连接，
  // close() 只解除订阅，不会关闭控制通道。
  const transport = new RelayWsTransferTransport(socket, {
    sessionId: sessionId || '',
    isActive: () => getBoundStore().getState().wsInstance === socket,
  });
  // Host 的写入/落盘 ACK 限制未确认在途字节：socket.send() 成功不等于已写入。
  // 每次尝试使用全新 tracker（以 startOffset 为基准），避免复用旧尝试的账本。
  const ackTracker = startUploadAttemptTracker(uploadId, startOffset);

  // 本次尝试令牌：重连/恢复会替换令牌并 abort 旧尝试；旧循环只静默退出
  const attemptToken = Symbol('upload-attempt');
  uploadAttemptTokens.set(uploadId, attemptToken);
  const previousAbort = uploadAbortControllers.get(uploadId);
  if (previousAbort) previousAbort.abort();
  const attemptAbort = new AbortController();
  uploadAbortControllers.set(uploadId, attemptAbort);
  const isSuperseded = () => uploadAttemptTokens.get(uploadId) !== attemptToken;
  const onSocketClose = () => attemptAbort.abort();
  socket.addEventListener('close', onSocketClose);
  const pauseIfCurrent = () => {
    if (!isSuperseded()) markUploadPaused(uploadId);
  };

  try {
    while (offset < file.size) {
      if (isSuperseded()) return 'paused';
      if (getBoundStore().getState().wsInstance !== socket || socket.readyState !== WebSocket.OPEN) {
        pauseIfCurrent();
        return 'paused';
      }

      const message = getBoundStore().getState().messages.find((m) => m.uploadId === uploadId);
      if (!message) {
        return 'aborted';
      }
      if (message.uploadStatus === 'paused') {
        // 另一个恢复流程（重连）已接管；本循环不得继续发送
        return 'paused';
      }
      if (message.uploadStatus !== 'uploading') {
        // 用户取消或 Host 已返回失败
        return 'aborted';
      }

      const slice = file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size));
      const data = new Uint8Array(await slice.arrayBuffer());
      if (data.length === 0) break;

      // 读取期间连接可能再次断开
      if (isSuperseded()) return 'paused';
      if (getBoundStore().getState().wsInstance !== socket || socket.readyState !== WebSocket.OPEN) {
        pauseIfCurrent();
        return 'paused';
      }

      // 浏览器 WS 无 drain 事件，按 bufferedAmount 高水位等待，
      // 避免慢连接下整份文件堆在内存里
      try {
        await transport.waitForCapacity(CHUNK_SIZE);
      } catch (err) {
        if (err instanceof TransferTransportError && err.code === 'capacity-timeout') {
          if (isSuperseded()) return 'paused';
          // 等待期间可能已被 HOST_OFFLINE 流程置 paused：暂停优先于超时错误，
          // 不能把「主机离线的暂停」误报成「发送中断」
          const duringWait = getBoundStore().getState().messages.find((m) => m.uploadId === uploadId);
          if (duringWait?.uploadStatus === 'paused') {
            return 'paused';
          }
          const reason = '发送缓冲区长时间未释放';
          getBoundStore().getState().updateFileMessage(uploadId, { uploadStatus: 'error', uploadError: reason });
          sendUploadCancel(socket, uploadId, 'timeout', sessionId);
          showErrorToast('发送中断', reason);
          return 'aborted';
        }
        if (err instanceof TransferTransportError) {
          if (!isSuperseded()) markUploadPaused(uploadId);
          return 'paused';
        }
        throw err;
      }

      // 缓冲等待期间状态可能变化：HOST_OFFLINE 置 paused / 用户取消。
      // 不复查会把暂停后的下一块继续发出，且误报超时错误
      if (isSuperseded()) return 'paused';
      const postWait = getBoundStore().getState().messages.find((m) => m.uploadId === uploadId);
      if (!postWait || postWait.uploadStatus !== 'uploading') {
        return postWait?.uploadStatus === 'paused' ? 'paused' : 'aborted';
      }
      if (getBoundStore().getState().wsInstance !== socket || socket.readyState !== WebSocket.OPEN) {
        pauseIfCurrent();
        return 'paused';
      }

      // Host 尚未确认的字节超过窗口就暂停发送：socket.send() 成功只代表
      // 写进了本地缓冲，磁盘可能已经卡住。超时说明 Host 停止写入，按暂停处理
      // 让重连后用 CMD_UPLOAD_RESUME 取真实续传点。
      const window = await ackTracker.waitForWindow(attemptAbort.signal);
      if (window === 'timeout') {
        if (isSuperseded()) return 'paused';
        pauseIfCurrent();
        return 'paused';
      }
      if (window === 'aborted') {
        // 被新尝试取代时静默退出；仅旧连接断开导致时标记暂停
        if (isSuperseded()) return 'paused';
        pauseIfCurrent();
        return 'paused';
      }
      if (isSuperseded()) return 'paused';

      const isEof = offset + data.length >= file.size;
      try {
        await transport.sendFrame(buildUploadFrame(uploadId, seq, isEof, data));
      } catch (err) {
        if (err instanceof TransferTransportError) {
          if (!isSuperseded()) markUploadPaused(uploadId);
          return 'paused';
        }
        throw err;
      }
      // 进度由 Host 的 RESP_UPLOAD_PROGRESS 按已确认写入的字节回写，
      // 这里不再用本地已发送字节冒充进度
      ackTracker.recordSent(data.length);
      offset += data.length;
      seq++;
    }

    return 'sent';
  } finally {
    socket.removeEventListener('close', onSocketClose);
    if (!isSuperseded()) {
      uploadAttemptTokens.delete(uploadId);
      if (uploadAbortControllers.get(uploadId) === attemptAbort) {
        uploadAbortControllers.delete(uploadId);
      }
    }
    await transport.close('upload stream finished');
  }
}

type P2pUploadOutcome = 'sent' | 'paused' | 'aborted' | 'failed' | 'ws-restart';

/**
 * 先走 P2P 上传；失败时用 Host 已确认写入的 offset 回退到 Legacy WS 续传。
 *
 * - 只有用户取消 / Host 明确拒绝才终止上传；
 * - DataChannel 断开、超时：调用 CMD_P2P_UPLOAD_STOP 让 Host 暂停并回传
 *   `receivedBytes/nextSeq`（来自磁盘实际写入，不是已发送队列）；
 * - 再用 CMD_UPLOAD_RESUME 重开 Host 侧写入流，继续发送剩余字节；
 * - Host 完全没有该上传的落盘状态时返回 'ws-restart'，由调用方从 0 发 UPLOAD_START。
 */
async function streamUploadP2p(
  uploadId: string,
  file: File,
  uploadMeta: UploadStartPayload,
  socket: WebSocket,
  sessionId: string | null,
): Promise<P2pUploadOutcome> {
  const session = getWebPeerSession();
  if (!session) return 'ws-restart';

  // 为本次 P2P 上传绑定中止控制器：用户取消（cancelPendingUpload）时
  // 立即停止读盘/发送，并让 upload() 发出 CMD_P2P_TRANSFER_CANCEL。
  uploadAbortControllers.get(uploadId)?.abort();
  const p2pAbort = new AbortController();
  uploadAbortControllers.set(uploadId, p2pAbort);

  const pending = pendingUploads.get(uploadId);
  if (pending) {
    // CMD_P2P_TRANSFER_START 已把上传登记到 Host；重连恢复走 CMD_UPLOAD_RESUME
    pending.started = true;
    pending.socket = socket;
  }
  const peerPath = session.getPath();
  getBoundStore().getState().updateFileMessage(uploadId, {
    transport: 'p2p',
    ...(peerPath ? { peerPath } : {}),
  });

  let p2pError: unknown;
  try {
    await session.getP2pTransferClient().upload({
      transferId: uploadId,
      file,
      upload: uploadMeta,
      signal: p2pAbort.signal,
    });
    return 'sent';
  } catch (err) {
    p2pError = err;
  }

  const latest = getBoundStore().getState().messages.find((m) => m.uploadId === uploadId);
  // Host 明确拒绝（配额/冲突/取消）或用户取消：不再自动回退
  if (!latest || latest.uploadStatus === 'error' || latest.uploadStatus === 'skipped') {
    return 'aborted';
  }
  if (latest.uploadStatus === 'completed') return 'sent';

  // DataChannel 已不可用：先停住 Host 写入并取回磁盘确认 offset
  let stopped: RespP2pUploadStoppedPayload;
  try {
    stopped = await session.getP2pTransferClient().stopUpload(uploadId);
  } catch (err) {
    logger.error('获取 P2P 上传续传点失败:', err, p2pError);
    return 'failed';
  }

  if (stopped.status === 'completed') {
    getBoundStore().getState().updateFileMessage(uploadId, {
      uploadStatus: 'completed',
      uploadProgress: 100,
      savedPath: stopped.savedPath,
      transport: 'p2p',
    });
    finishPendingUpload(uploadId);
    return 'sent';
  }
  if (stopped.status === 'unknown' || stopped.receivedBytes === 0) {
    return 'ws-restart';
  }

  const fallbackReason = p2pError instanceof Error ? p2pError.message : 'P2P 上传中断';
  getBoundStore().getState().updateFileMessage(uploadId, {
    transport: 'ws',
    fallbackReason,
    uploadStatus: 'uploading',
  });
  if (socket.readyState !== WebSocket.OPEN || getBoundStore().getState().wsInstance !== socket) {
    markUploadPaused(uploadId);
    return 'paused';
  }

  let info;
  try {
    info = await requestUploadResume(socket, uploadId, sessionId);
  } catch (err) {
    logger.error('P2P 回退续传请求失败:', err);
    return 'failed';
  }
  if (info.error) {
    getBoundStore().getState().updateFileMessage(uploadId, {
      uploadStatus: 'error',
      uploadError: info.error,
    });
    showErrorToast('续传失败', info.error);
    return 'failed';
  }
  if (info.status === 'completed') {
    getBoundStore().getState().updateFileMessage(uploadId, {
      uploadStatus: 'completed',
      uploadProgress: 100,
      savedPath: info.savedPath,
    });
    finishPendingUpload(uploadId);
    return 'sent';
  }
  if (info.status === 'skipped') {
    getBoundStore().getState().updateFileMessage(uploadId, {
      uploadStatus: 'skipped',
      uploadError: '同名文件已存在，已跳过',
    });
    finishPendingUpload(uploadId);
    return 'sent';
  }

  const progress = info.totalSize > 0
    ? Math.min(99, Math.floor((info.receivedBytes / info.totalSize) * 100))
    : 0;
  getBoundStore().getState().updateFileMessage(uploadId, {
    uploadStatus: 'uploading',
    uploadPhase: 'transferring',
    uploadProgress: progress,
    uploadError: undefined,
  });

  const result = await streamUpload(uploadId, file, socket, info.receivedBytes, info.nextSeq, sessionId);
  if (result === 'sent') {
    sendUploadEnd(socket, uploadId, sessionId);
  }
  return result === 'paused' ? 'paused' : result === 'sent' ? 'sent' : 'aborted';
}

export function createUploadSlice({ get }: Pick<StoreSliceContext, 'get'>): UploadActions {
  return {
  // 发送文件至桌面端（V2 Binary Streaming, P1-01）
  sendFile: async (file: File, options?: SendFileOptions) => {
    const { wsInstance, sessionId } = get();
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) {
      showErrorToast('发送失败', '未连接到远程主机');
      return;
    }
    if (file.size > MAX_UPLOAD_FILE_BYTES) {
      showErrorToast(
        '文件过大',
        `单个文件不能超过 ${Math.floor(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))}MB`,
      );
      return;
    }

    const uploadId = crypto.randomUUID();
    const category = getUploadCategoryForFile(file.type, file.name);
    const msgId = crypto.randomUUID();

    // 先在消息列表中插入占位消息（显示上传进度）
    get().addMessage({
      id: msgId,
      content: file.name,
      direction: 'client_to_host',
      type: 'file',
      timestamp: Date.now(),
      uploadId,
      fileName: file.name,
      fileSize: file.size,
      mimeType: file.type || 'application/octet-stream',
      uploadStatus: 'uploading',
      uploadPhase: 'hashing',
      uploadProgress: 0,
    });
    setPendingUpload(uploadId, {
      file,
      options,
      started: false,
      socket: null,
      resuming: false,
    });

    // 发送前计算整份文件的 SHA-256，Host 在提交前校验；
    // 分块读取，避免大文件额外占用整份内存。用户取消后立即停止哈希。
    const hashAbort = new AbortController();
    let digest: string;
    try {
      digest = await hashFileSha256(file, {
        signal: hashAbort.signal,
        onProgress: () => {
          const message = get().messages.find((m) => m.uploadId === uploadId);
          if (message && message.uploadStatus !== 'uploading') {
            hashAbort.abort();
          }
        },
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        // 用户在传输中心取消：不发送 UPLOAD_START，也没有需要通知 Host 的临时文件
        deletePendingUpload(uploadId);
        return;
      }
      const description = err instanceof FileTooLargeError
        ? `单个文件不能超过 ${Math.floor(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))}MB`
        : (err?.message || '无法读取文件');
      get().updateFileMessage(uploadId, { uploadStatus: 'error', uploadError: description });
      showErrorToast('文件校验失败', description);
      if (err instanceof FileTooLargeError) {
        deletePendingUpload(uploadId);
      } else {
        movePendingUploadToRetry(uploadId);
      }
      return;
    }

    // 哈希期间连接可能断开，或用户可能在最后一块哈希完成后取消
    const currentWs = get().wsInstance;
    if (!currentWs || currentWs.readyState !== WebSocket.OPEN) {
      get().updateFileMessage(uploadId, { uploadStatus: 'error', uploadError: '连接已断开' });
      showErrorToast('发送失败', '连接已断开');
      movePendingUploadToRetry(uploadId);
      return;
    }
    const currentMessage = get().messages.find((m) => m.uploadId === uploadId);
    if (!currentMessage || currentMessage.uploadStatus !== 'uploading') {
      deletePendingUpload(uploadId);
      return;
    }

    // 哈希已完成，接下来才真正传输：切到传输阶段，UI 不再显示「校验中」
    get().updateFileMessage(uploadId, { uploadPhase: 'transferring' });

    // V2: UPLOAD_START 元数据（Legacy WS 与 P2P 共用同一套校验/冲突/完整性语义）
    const uploadMeta: UploadStartPayload = {
      uploadId,
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      category,
      totalSize: file.size,
      ...(options?.targetCategory ? { targetCategory: options.targetCategory } : {}),
      conflictPolicy: options?.conflictPolicy ?? 'rename',
      integrity: { algorithm: 'sha256', digest },
      resumable: true,
      clientId: getOrCreateClientId(),
    };
    // 页面刷新会丢掉 File；保存元数据，刷新后用户重新选择同一文件即可续传
    persistPendingUpload({
      uploadId,
      fileName: file.name,
      fileSize: file.size,
      mimeType: file.type || 'application/octet-stream',
      category,
      ...(options?.targetCategory ? { targetCategory: options.targetCategory } : {}),
      conflictPolicy: options?.conflictPolicy ?? 'rename',
      digest,
      sessionId: sessionId || '',
      createdAt: Date.now(),
    });
    // 通过 File System Access 选出的文件带句柄：存下来，刷新后可尝试自动续传
    const sourceHandle = getSourceHandle(file);
    if (sourceHandle) {
      void persistSourceHandle({
        uploadId,
        fileName: file.name,
        fileSize: file.size,
        handle: sourceHandle,
      });
    }

    // 通道已就绪则优先 P2P；失败会携带 Host 确认 offset 自动回退 WS。
    const peerSession = getWebPeerSession();
    if (peerSession?.isChannelOpen()) {
      const outcome = await streamUploadP2p(uploadId, file, uploadMeta, currentWs, sessionId);
      if (outcome === 'sent') return;
      if (outcome === 'paused') {
        // 保留 pendingUploads，重连后 resumePendingUploads 用 CMD_UPLOAD_RESUME 继续
        return;
      }
      if (outcome === 'aborted') {
        movePendingUploadToRetry(uploadId);
        return;
      }
      if (outcome === 'failed') {
        get().updateFileMessage(uploadId, {
          uploadStatus: 'error',
          uploadError: 'P2P 上传中断且无法恢复续传点',
        });
        showErrorToast('发送失败', 'P2P 上传中断且无法恢复续传点');
        movePendingUploadToRetry(uploadId);
        return;
      }
      // 'ws-restart'：Host 没有该上传的落盘状态，从 0 走 Legacy WS
      get().updateFileMessage(uploadId, {
        transport: 'ws',
        fallbackReason: 'P2P 上传未建立，已回退中继',
      });
    } else {
      get().updateFileMessage(uploadId, { transport: 'ws' });
    }

    const startMsg: WSMessage = {
      id: crypto.randomUUID(),
      type: WSMessageType.UPLOAD_START,
      payload: uploadMeta,
      timestamp: Date.now(),
      sessionId: sessionId || undefined,
    };
    currentWs.send(JSON.stringify(startMsg));
    const pending = pendingUploads.get(uploadId);
    if (pending) {
      pending.started = true;
      pending.socket = currentWs;
    }

    try {
      const result = await streamUpload(uploadId, file, currentWs, 0, 0, sessionId);
      if (result === 'sent') {
        sendUploadEnd(currentWs, uploadId, sessionId);
      } else if (result === 'aborted') {
        movePendingUploadToRetry(uploadId);
      }
      // 'paused'：保留 pendingUploads，等待重连后 resumePendingUploads
    } catch (err: any) {
      logger.error('文件发送失败:', err);
      get().updateFileMessage(uploadId, {
        uploadStatus: 'error',
        uploadError: err.message || '文件发送失败',
      });
      showErrorToast('发送失败', err.message || '文件发送失败');
      movePendingUploadToRetry(uploadId);
    }
  },

  // WebSocket 重连后恢复暂停的上传
  resumePendingUploads: () => {
    const ws = get().wsInstance;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    for (const [uploadId, pending] of [...pendingUploads]) {
      if (!pending.started || pending.resuming) continue;
      const message = get().messages.find((m) => m.uploadId === uploadId);
      if (!message) {
        deletePendingUpload(uploadId);
        continue;
      }

      // UPLOAD_START 发在旧连接上、消息状态还停留在 uploading：先转为暂停
      if (message.uploadStatus === 'uploading' && pending.socket !== ws) {
        markUploadPaused(uploadId);
      }
      const latest = get().messages.find((m) => m.uploadId === uploadId);
      if (!latest || latest.uploadStatus !== 'paused') continue;

      pending.resuming = true;
      void (async () => {
        try {
          const info = await requestUploadResume(ws, uploadId, get().sessionId);

          if (info.error) {
            get().updateFileMessage(uploadId, { uploadStatus: 'error', uploadError: info.error });
            showErrorToast('续传失败', info.error);
            movePendingUploadToRetry(uploadId);
            return;
          }
          if (info.status === 'completed') {
            get().updateFileMessage(uploadId, {
              uploadStatus: 'completed',
              uploadProgress: 100,
              savedPath: info.savedPath,
            });
            finishPendingUpload(uploadId);
            return;
          }
          if (info.status === 'skipped') {
            get().updateFileMessage(uploadId, {
              uploadStatus: 'skipped',
              uploadError: '同名文件已存在，已跳过',
            });
            finishPendingUpload(uploadId);
            return;
          }

          // 等待响应期间用户可能已取消
          const current = get().messages.find((m) => m.uploadId === uploadId);
          if (!current || current.uploadStatus !== 'paused') {
            deletePendingUpload(uploadId);
            return;
          }

          const progress = info.totalSize > 0
            ? Math.min(99, Math.floor((info.receivedBytes / info.totalSize) * 100))
            : 0;
          get().updateFileMessage(uploadId, {
            uploadStatus: 'uploading',
            uploadPhase: 'transferring',
            uploadError: undefined,
            uploadProgress: progress,
            // 重连恢复一律走 Legacy WS；此前若为 P2P，记录回退原因
            transport: 'ws',
            ...(current.transport === 'p2p' && !current.fallbackReason
              ? { fallbackReason: '连接中断，已回退中继续传' }
              : {}),
          });

          pending.socket = ws;
          const result = await streamUpload(
            uploadId,
            pending.file,
            ws,
            info.receivedBytes,
            info.nextSeq,
            get().sessionId,
          );
          if (result === 'sent') {
            sendUploadEnd(ws, uploadId, get().sessionId);
          } else if (result === 'aborted') {
            movePendingUploadToRetry(uploadId);
          }
        } catch (err: any) {
          // 请求期间连接再次断开：保持暂停，等下一次重连再试
          const live = get().wsInstance;
          if (live !== ws || ws.readyState !== WebSocket.OPEN) {
            markUploadPaused(uploadId);
            // 等待中的请求随旧连接一起失效；若新连接已就绪，下一轮事件循环重试
            if (live && live.readyState === WebSocket.OPEN) {
              setTimeout(() => get().resumePendingUploads(), 0);
            }
          } else {
            const description = err?.message || '续传失败';
            get().updateFileMessage(uploadId, { uploadStatus: 'error', uploadError: description });
            showErrorToast('续传失败', description);
            movePendingUploadToRetry(uploadId);
          }
        } finally {
          pending.resuming = false;
        }
      })();
    }
  },

  retryUpload: (uploadId) => {
    const { wsInstance } = get();
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) {
      showErrorToast('重试失败', '未连接到远程主机');
      return false;
    }
    const entry = takeRetryableUpload(uploadId);
    if (!entry) return false;
    // 新一次上传会生成新的 uploadId；旧消息保留失败结果
    void get().sendFile(entry.file, entry.options);
    return true;
  },

  /**
   * 刷新后自动恢复上传：用持久化句柄重新拿到同一个文件。
   *
   * 仅在句柄权限仍为 `granted` 时生效（浏览器重启后通常是 `prompt`，
   * 申请权限必须发生在用户手势里，由 ResumeUploadsPrompt 的按钮完成）。
   * 返回恢复的条数。
   */
  restoreUploadSources: async () => {
    const { sessionId } = get();
    if (!sessionId) return 0;
    let restored = 0;
    for (const record of loadPersistedUploads(sessionId)) {
      if (pendingUploads.has(record.uploadId)) continue;
      const stored = await loadSourceHandle(record.uploadId);
      if (!stored) continue;
      const file = await restoreSourceFile(stored);
      if (!file) continue;
      const result = get().resumePersistedUpload(record.uploadId, file);
      if (result.ok) restored++;
    }
    return restored;
  },

  resumePersistedUpload: (uploadId, file) => {
    if (pendingUploads.has(uploadId)) {
      return { ok: false, reason: '该上传正在恢复中' };
    }
    const record = loadPersistedUploads(get().sessionId).find((r) => r.uploadId === uploadId);
    if (!record) {
      return { ok: false, reason: '找不到待恢复的上传记录' };
    }
    if (!matchesPersistedUpload(record, file)) {
      return { ok: false, reason: '选择的文件与待恢复记录不一致（名称或大小不同）' };
    }

    // 刷新后本地占位消息已丢失；补一条暂停消息，自动续传逻辑依赖它
    if (!get().messages.some((m) => m.uploadId === uploadId)) {
      get().addMessage({
        id: crypto.randomUUID(),
        content: record.fileName,
        direction: 'client_to_host',
        type: 'file',
        timestamp: record.createdAt,
        uploadId,
        fileName: record.fileName,
        fileSize: record.fileSize,
        mimeType: record.mimeType,
        uploadStatus: 'paused',
        uploadProgress: 0,
      });
    }

    setPendingUpload(uploadId, {
      file,
      options: {
        ...(record.targetCategory ? { targetCategory: record.targetCategory } : {}),
        ...(record.conflictPolicy ? { conflictPolicy: record.conflictPolicy } : {}),
      },
      started: true,
      socket: null,
      resuming: false,
    });

    if (get().wsInstance?.readyState === WebSocket.OPEN) {
      get().resumePendingUploads();
    }
    return { ok: true };
  },
  };
}
