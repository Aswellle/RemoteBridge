import { create } from 'zustand';
import {
  WSMessage,
  WSMessageType,
  FileEntry,
  HostInfo,
  AllowedDirectory,
  UploadCategory,
  UploadConflictPolicy,
  UploadStartPayload,
  RespP2pUploadStoppedPayload,
  MAX_UPLOAD_FILE_BYTES,
  MessageType,
  MessageDeliveryState,
  TransferTransportError,
} from '@remotebridge/shared';
import api from '@/lib/api';
import { logger } from '@/lib/logger';
import { clearRuntimeCaches } from '@/lib/pwa';
import { RelayWsTransferTransport } from '@/lib/transfer/relay-ws-transport';
import { getUploadCategoryForFile } from '@/lib/upload-options';
import { canDownloadFile } from '@/lib/file-permission';
import { FileTooLargeError, hashFileSha256 } from '@/lib/file-hash';
import { requestUploadResume } from '@/lib/upload-negotiation';
import { getUploadAckTracker, releaseUploadAckTracker } from '@/lib/upload-ack';
import { getWebPeerSession } from '@/lib/peer/session';
import { clearRetryableUploads, rememberRetryableUpload, takeRetryableUpload } from '@/lib/upload-retry';
import {
  loadPersistedDownloads,
  removePersistedDownload,
} from '@/lib/download/download-resume-store';
import {
  beginSaveTargetPick,
  clearSaveTargetCancellation,
} from '@/lib/download/save-target-store';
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
import {
  getOutboxEntry,
  listPendingOutboxEntries,
  listUndeliveredOutboxEntries,
  noteSendAttempt,
  putOutboxEntry,
  updateOutboxEntry,
} from '@/lib/message-outbox';

export interface SendFileOptions {
  /** 保存到 Host 的哪个配置目录；缺省按文件类型 */
  targetCategory?: UploadCategory;
  /** 同名文件处理策略；缺省自动重命名 */
  conflictPolicy?: UploadConflictPolicy;
}

// ===== Host history entry =====
export interface HostHistoryEntry {
  hostId: string;
  name: string;
  os: string;
  lastConnected: number;
}

// ===== Host history helpers =====
function getHostHistory(): HostHistoryEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const stored = localStorage.getItem('host-history');
    return stored ? JSON.parse(stored) : [];
  } catch {
    return [];
  }
}

function saveHostHistory(entry: HostHistoryEntry): void {
  if (typeof window === 'undefined') return;
  try {
    const history = getHostHistory();
    // Deduplicate by hostId
    const filtered = history.filter(h => h.hostId !== entry.hostId);
    const updated = [entry, ...filtered].slice(0, 10);
    localStorage.setItem('host-history', JSON.stringify(updated));
  } catch {}
}

// ===== Toast helper (lazy import to avoid SSR issues) =====
let toastRef: { error: (msg: string, opts?: { description?: string }) => void } | null = null;

function showErrorToast(message: string, description?: string) {
  if (typeof window === 'undefined') return;
  if (!toastRef) {
    import('sonner').then((mod) => {
      toastRef = mod.toast;
      mod.toast.error(message, description ? { description } : undefined);
    }).catch(() => {});
  } else {
    toastRef.error(message, description ? { description } : undefined);
  }
}

// ===== 设备级持久 clientId =====
// clientId 标识"这台设备"，必须跨会话稳定 —— 每次连接随机生成会导致
// Host 端的"信任客户端"永远无法命中同一设备
export function getOrCreateClientId(): string {
  if (typeof window === 'undefined') return crypto.randomUUID();
  try {
    let id = localStorage.getItem('clientId');
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem('clientId', id);
    }
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

// ===== 从 localStorage 恢复会话（刷新页面后会话不丢失）=====
// token 已迁移至 httpOnly cookie（02a-S11），此处仅恢复非敏感会话元数据。
function loadPersistedSession(): {
  sessionId: string | null;
  hostInfo: HostInfo | null;
} {
  if (typeof window === 'undefined') {
    return { sessionId: null, hostInfo: null };
  }
  try {
    const raw = localStorage.getItem('hostInfo');
    return {
      sessionId: localStorage.getItem('sessionId'),
      hostInfo: raw ? (JSON.parse(raw) as HostInfo) : null,
    };
  } catch {
    return { sessionId: null, hostInfo: null };
  }
}

// ===== 应用状态接口 =====
export interface AppState {
  // 连接状态
  connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
  hostInfo: HostInfo | null;
  sessionId: string | null;
  // accessToken / refreshToken 已迁移至 httpOnly cookie（02a-S11），不再存于 JS 可访问的状态中
  wsInstance: WebSocket | null;

  /**
   * 在途上传的 uploadId 列表（`pendingUploads` 的响应式投影）。
   *
   * 只用于让恢复面板这类 UI 感知「这条上传已经被自动续传接管」，
   * 不要把它当作上传状态的权威来源。
   */
  pendingUploadIds: string[];

  // 文件系统
  currentPath: string | null;
  /** 最近一次请求的目录路径（仅在 RESP_DIR_LIST 成功返回后才提交给 currentPath） */
  requestedPath: string | null;
  /** 目录列表最近一次失败原因；成功加载目录后清空 */
  dirError: { path: string | null; message: string } | null;
  dirEntries: FileEntry[];
  allowedDirs: AllowedDirectory[];
  /** 主机共享白名单根列表（由 CMD_LIST_ALLOWED 响应的 FileEntry 同步；用于子目录权限推算与面包屑边界） */
  sharedRoots: FileEntry[];
  /** 后台静默刷新根白名单的在途 requestId 列表；匹配的响应只更新 sharedRoots，不覆盖当前目录 */
  pendingRootsRefreshIds: string[];
  isLoadingDir: boolean;

  // 消息
  messages: Array<{
    id: string;
    content: string;
    direction: 'host_to_client' | 'client_to_host';
    type: MessageType;
    timestamp: number;
    // 文件传输专用字段（type === 'file'）
    uploadId?: string;
    fileName?: string;
    fileSize?: number;
    mimeType?: string;
    uploadStatus?: 'uploading' | 'completed' | 'error' | 'skipped' | 'paused';
    /**
     * uploading 内部的阶段：hashing = 发送前计算 SHA-256（尚未开始传输），
     * transferring = 已发出 UPLOAD_START / P2P 开始后按 Host 确认的进度推进。
     * 传输中心据此区分「校验中」与「传输中」，避免长文件哈希期间一直显示 0%。
     */
    uploadPhase?: 'hashing' | 'transferring';
    uploadProgress?: number;
    /** Host 返回的失败/跳过原因，直接展示给用户 */
    uploadError?: string;
    savedPath?: string;
    /** 实际上传通道：P2P DataChannel 或 Legacy WS */
    transport?: 'p2p' | 'ws';
    /** P2P 选中路径：直连或 TURN 中继 */
    peerPath?: 'direct' | 'turn';
    /** P2P 失败自动回退到 Legacy WS 时的原因 */
    fallbackReason?: string;
    /** 消息投递状态（文本消息的 outbox 跟踪） */
    deliveryState?: MessageDeliveryState;
    /** 服务端分配的会话序号（收到 MSG_ACCEPTED 后写入） */
    seq?: number;
  }>;
  unreadCount: number;

  // 下载
  activeDownloads: Array<{
    id: string;            // requestId，下载响应按它路由回来
    fileName: string;
    filePath: string;      // Host 上的原始路径（代理 URL 构造 / 重新预览都要用）
    fileSize: number;
    progress: number;
    status: 'pending' | 'downloading' | 'completed' | 'error';
    error?: string;
    downloadUrl?: string;
    speed?: number;        // bytes/s，由 download-manager 流式下载时实测
    eta?: number;          // 剩余秒数
    /** 实际数据通道：P2P DataChannel 或 Relay HTTP 代理 */
    transport?: 'p2p' | 'relay-http';
    /** P2P 选中路径：直连或 TURN 中继 */
    peerPath?: 'direct' | 'turn';
    /** P2P 失败自动回退到中继时的原因（展示给用户） */
    fallbackReason?: string;
    /** 刷新后从暂存恢复的任务（UI 标出恢复来源） */
    resumed?: boolean;
    /** 本次续传的起始字节（暂存里已有的内容长度） */
    resumeFrom?: number;
    startedAt: number;
  }>;

  // Actions
  setConnectionStatus: (status: AppState['connectionStatus']) => void;
  setHostInfo: (info: HostInfo | null) => void;
  setSession: (sessionId: string) => void;
  clearSession: () => void;
  setWsInstance: (ws: WebSocket | null) => void;
  setCurrentPath: (path: string | null) => void;
  setRequestedPath: (path: string | null) => void;
  setDirError: (error: { path: string | null; message: string } | null) => void;
  setDirEntries: (entries: FileEntry[]) => void;
  setAllowedDirs: (dirs: AllowedDirectory[]) => void;
  setSharedRoots: (roots: FileEntry[]) => void;
  setIsLoadingDir: (loading: boolean) => void;
  addMessage: (message: AppState['messages'][0]) => void;
  markMessagesRead: () => void;
  updateFileMessage: (uploadId: string, updates: Partial<AppState['messages'][0]>) => void;
  addDownload: (download: AppState['activeDownloads'][0]) => void;
  updateDownload: (id: string, updates: Partial<AppState['activeDownloads'][0]>) => void;
  clearCompletedDownloads: () => void;
  /**
   * 发送文本消息：先写入 outbox 再交给 WS 发送，仍走原有 outbox 状态机。
   * 返回 false 表示当前无会话或连接不可用、消息未进入 outbox（调用方应保留草稿）。
   */
  sendMessage: (content: string) => boolean;
  /** 重连后重发仍为 queued 的消息；返回重发条数 */
  flushMessageOutbox: () => number;
  /**
   * Host 重新上线后补投「Relay 已落库但没送到 Host」的消息。
   *
   * Host 离线时 Relay 仍会回 `MSG_ACCEPTED`，消息随即因房间为空投递失败，
   * 只在发送端留下一条 `PEER_OFFLINE`。返回补投条数。
   */
  redeliverMessageOutbox: () => number;
  /** 回写消息投递状态 */
  updateMessageDelivery: (messageId: string, state: MessageDeliveryState, seq?: number) => void;
  /** 向 Relay 上报已本地持久化的消息 */
  reportMessageDelivered: (messageId: string) => void;
  /** 读取本地 outbox 中该消息的投递状态 */
  getOutboxState: (messageId: string) => MessageDeliveryState | undefined;
  sendFile: (file: File, options?: SendFileOptions) => Promise<void>;
  /** WebSocket 重连后，从 Host 已写入字节处继续暂停的上传 */
  resumePendingUploads: () => void;
  /** 用失败时保留的 File 重新发起一次上传；没有可重试文件时返回 false */
  retryUpload: (uploadId: string) => boolean;
  /** 页面刷新后，用用户重新选择的文件恢复暂停的上传 */
  resumePersistedUpload: (uploadId: string, file: File) => { ok: boolean; reason?: string };
  /** 用持久化的 File System Access 句柄自动恢复上传；返回恢复条数 */
  restoreUploadSources: () => Promise<number>;
  connect: (pin: string, clientLabel: string) => Promise<void>;
  disconnect: () => void;
  listAllowed: () => void;
  /** 浏览子目录时静默刷新根白名单（HOST_DIRS_UPDATED），只更新 sharedRoots 不切换当前目录 */
  refreshSharedRoots: () => void;
  /** 消费后台静默刷新请求；requestId 不匹配返回 false */
  consumeRootsRefresh: (requestId?: string) => boolean;
  listDir: (path: string) => void;
  /**
   * 请求下载。
   *
   * `promptSaveTarget` 为 true（默认）时在本次调用栈内同步弹出保存位置选择，
   * 拿到可在刷新后复用的目标句柄；批量下载应传 false，避免连续弹出多个对话框。
   * `permission` 为列表条目携带的 Host 有效权限，用于根白名单尚未加载时仍能正确放行/拦截。
   */
  requestDownload: (
    filePath: string,
    options?: { promptSaveTarget?: boolean; permission?: FileEntry['permission'] },
  ) => void;
  /** 以原 downloadId 作为 requestId 重新申请下载授权，用于断点续传 */
  requestDownloadResume: (downloadId: string) => boolean;
  /** 页面刷新后把未完成的下载放回列表并重新申请授权 */
  restorePersistedDownloads: () => number;
  loadMessageHistory: (sessionId: string, page?: number) => Promise<void>;
  /**
   * 按会话序号增量拉取历史（outbox cursor）。
   *
   * 断线期间对端发出的消息不会实时到达，重连后用本地最大 seq 补齐；
   * 返回新增条数。没有本地序号时退化为完整历史加载。
   */
  syncMessagesSinceSeq: (sessionId: string) => Promise<number>;
}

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
 * 把在途上传集合同步到 store。
 *
 * `pendingUploads` 是模块级 Map，React 看不见它的变化；而「刷新后自动续传」
 * 发生在 `onopen` 的异步流程里，恢复面板若只在挂载时取一次快照，就会在
 * 自动续传已经接管之后仍提示用户重新选择文件。store 上的 `pendingUploadIds`
 * 是同一份数据的可见投影，变更入口统一走下面的 set/delete/clear。
 */
function syncPendingUploadIds(): void {
  const ids = [...pendingUploads.keys()];
  const previous = useAppStore.getState().pendingUploadIds;
  if (previous.length === ids.length && previous.every((id, i) => id === ids[i])) return;
  useAppStore.setState({ pendingUploadIds: ids });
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
  deletePendingUpload(uploadId);
  removePersistedUpload(uploadId);
  void removeSourceHandle(uploadId);
  releaseUploadAckTracker(uploadId);
}

/** 用户取消后释放 File 引用（Host 侧暂停文件由 TTL 或重连后的取消清理） */
export function cancelPendingUpload(uploadId: string): void {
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
    const message = useAppStore.getState().messages.find((m) => m.uploadId === uploadId);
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
  useAppStore.getState().updateFileMessage(uploadId, {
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
    isActive: () => useAppStore.getState().wsInstance === socket,
  });
  // Host 的写入/落盘 ACK 限制未确认在途字节：socket.send() 成功不等于已写入。
  const ackTracker = getUploadAckTracker(uploadId, startOffset);

  try {
    while (offset < file.size) {
      if (useAppStore.getState().wsInstance !== socket || socket.readyState !== WebSocket.OPEN) {
        markUploadPaused(uploadId);
        return 'paused';
      }

      const message = useAppStore.getState().messages.find((m) => m.uploadId === uploadId);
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
      if (useAppStore.getState().wsInstance !== socket || socket.readyState !== WebSocket.OPEN) {
        markUploadPaused(uploadId);
        return 'paused';
      }

      // 浏览器 WS 无 drain 事件，按 bufferedAmount 高水位等待，
      // 避免慢连接下整份文件堆在内存里
      try {
        await transport.waitForCapacity(CHUNK_SIZE);
      } catch (err) {
        if (err instanceof TransferTransportError && err.code === 'capacity-timeout') {
          // 等待期间可能已被 HOST_OFFLINE 流程置 paused：暂停优先于超时错误，
          // 不能把「主机离线的暂停」误报成「发送中断」
          const duringWait = useAppStore.getState().messages.find((m) => m.uploadId === uploadId);
          if (duringWait?.uploadStatus === 'paused') {
            return 'paused';
          }
          const reason = '发送缓冲区长时间未释放';
          useAppStore.getState().updateFileMessage(uploadId, { uploadStatus: 'error', uploadError: reason });
          sendUploadCancel(socket, uploadId, 'timeout', sessionId);
          showErrorToast('发送中断', reason);
          return 'aborted';
        }
        if (err instanceof TransferTransportError) {
          markUploadPaused(uploadId);
          return 'paused';
        }
        throw err;
      }

      // 缓冲等待期间状态可能变化：HOST_OFFLINE 置 paused / 用户取消。
      // 不复查会把暂停后的下一块继续发出，且误报超时错误
      const postWait = useAppStore.getState().messages.find((m) => m.uploadId === uploadId);
      if (!postWait || postWait.uploadStatus !== 'uploading') {
        return postWait?.uploadStatus === 'paused' ? 'paused' : 'aborted';
      }
      if (useAppStore.getState().wsInstance !== socket || socket.readyState !== WebSocket.OPEN) {
        markUploadPaused(uploadId);
        return 'paused';
      }

      // Host 尚未确认的字节超过窗口就暂停发送：socket.send() 成功只代表
      // 写进了本地缓冲，磁盘可能已经卡住。超时说明 Host 停止写入，按暂停处理
      // 让重连后用 CMD_UPLOAD_RESUME 取真实续传点。
      const window = await ackTracker.waitForWindow();
      if (window === 'timeout') {
        markUploadPaused(uploadId);
        return 'paused';
      }
      if (window === 'aborted') {
        return 'aborted';
      }

      const isEof = offset + data.length >= file.size;
      try {
        await transport.sendFrame(buildUploadFrame(uploadId, seq, isEof, data));
      } catch (err) {
        if (err instanceof TransferTransportError) {
          markUploadPaused(uploadId);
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

  const pending = pendingUploads.get(uploadId);
  if (pending) {
    // CMD_P2P_TRANSFER_START 已把上传登记到 Host；重连恢复走 CMD_UPLOAD_RESUME
    pending.started = true;
    pending.socket = socket;
  }
  const peerPath = session.getPath();
  useAppStore.getState().updateFileMessage(uploadId, {
    transport: 'p2p',
    ...(peerPath ? { peerPath } : {}),
  });

  let p2pError: unknown;
  try {
    await session.getP2pTransferClient().upload({
      transferId: uploadId,
      file,
      upload: uploadMeta,
    });
    return 'sent';
  } catch (err) {
    p2pError = err;
  }

  const latest = useAppStore.getState().messages.find((m) => m.uploadId === uploadId);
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
    useAppStore.getState().updateFileMessage(uploadId, {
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
  useAppStore.getState().updateFileMessage(uploadId, {
    transport: 'ws',
    fallbackReason,
    uploadStatus: 'uploading',
  });
  if (socket.readyState !== WebSocket.OPEN || useAppStore.getState().wsInstance !== socket) {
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
    useAppStore.getState().updateFileMessage(uploadId, {
      uploadStatus: 'error',
      uploadError: info.error,
    });
    showErrorToast('续传失败', info.error);
    return 'failed';
  }
  if (info.status === 'completed') {
    useAppStore.getState().updateFileMessage(uploadId, {
      uploadStatus: 'completed',
      uploadProgress: 100,
      savedPath: info.savedPath,
    });
    finishPendingUpload(uploadId);
    return 'sent';
  }
  if (info.status === 'skipped') {
    useAppStore.getState().updateFileMessage(uploadId, {
      uploadStatus: 'skipped',
      uploadError: '同名文件已存在，已跳过',
    });
    finishPendingUpload(uploadId);
    return 'sent';
  }

  const progress = info.totalSize > 0
    ? Math.min(99, Math.floor((info.receivedBytes / info.totalSize) * 100))
    : 0;
  useAppStore.getState().updateFileMessage(uploadId, {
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

// ===== 创建 Store =====
export const useAppStore = create<AppState>((set, get) => ({
  // 初始状态（会话信息从 localStorage 恢复，刷新后无需重新输 PIN）
  connectionStatus: 'disconnected',
  ...loadPersistedSession(),
  wsInstance: null,
  pendingUploadIds: [],
  currentPath: null,
  requestedPath: null,
  dirError: null,
  dirEntries: [],
  allowedDirs: [],
  sharedRoots: [],
  pendingRootsRefreshIds: [],
  isLoadingDir: false,
  messages: [],
  unreadCount: 0,
  activeDownloads: [],

  // 设置连接状态
  setConnectionStatus: (status) => set({ connectionStatus: status }),

  // 设置主机信息
  setHostInfo: (info) => set({ hostInfo: info }),

  // 设置会话（仅存非敏感元数据；token 由服务端 Set-Cookie 写入 httpOnly cookie，02a-S11）
  setSession: (sessionId) => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('sessionId', sessionId);
    }
    set({ sessionId });
  },

  // 清除会话（localStorage 非敏感项；httpOnly cookie 由 POST /auth/logout 清除）
  clearSession: () => {
    if (typeof window !== 'undefined') {
      localStorage.removeItem('sessionId');
      localStorage.removeItem('hostInfo');
    }
    set({
      sessionId: null,
      hostInfo: null,
      connectionStatus: 'disconnected',
      sharedRoots: [],
      pendingRootsRefreshIds: [],
    });
  },

  // 设置 WebSocket 实例
  setWsInstance: (ws) => set({ wsInstance: ws }),

  // 设置当前路径
  setCurrentPath: (path) => set({ currentPath: path }),

  setRequestedPath: (path) => set({ requestedPath: path }),

  setDirError: (error) => set({ dirError: error }),

  // 设置目录条目
  setDirEntries: (entries) => set({ dirEntries: entries }),

  // 设置允许目录
  setAllowedDirs: (dirs) => set({ allowedDirs: dirs }),

  setSharedRoots: (roots) => set({ sharedRoots: roots }),

  // 设置加载状态
  setIsLoadingDir: (loading) => set({ isLoadingDir: loading }),

  // 添加消息（未读数只统计主机来向的消息——自己发的不算"未读"）
  addMessage: (message) =>
    set((state) => {
      // 上传生命周期寄生在 messages 上（streamUpload 按 uploadId 查找状态）；
      // 截断不得丢掉未完成上传的占位消息，否则在传大文件会被聊天量「顶掉」
      const capped = [...state.messages, message].slice(-500);
      const unfinished = state.messages.filter(
        (m) => m.uploadId && m.uploadStatus !== undefined &&
          m.uploadStatus !== 'completed' && m.uploadStatus !== 'error' && m.uploadStatus !== 'skipped',
      );
      const cappedIds = new Set(capped.map((m) => m.id));
      return {
        messages: [...unfinished.filter((m) => !cappedIds.has(m.id)), ...capped],
        unreadCount: message.direction === 'host_to_client' ? state.unreadCount + 1 : state.unreadCount,
      };
    }),

  // 标记消息已读：本地未读数清零，同时把服务端 readAt 同步过去，
  // 这样换设备/重装后历史里的已读状态仍然正确
  markMessagesRead: () => {
    set({ unreadCount: 0 });
    const { sessionId } = get();
    if (!sessionId) return;
    // 失败不影响本地已读（离线时也允许阅读），下次进入会话再补
    void api.post(`/messages/${sessionId}/read`).catch(() => {});
  },

  // 更新文件传输消息（按 uploadId 匹配）
  updateFileMessage: (uploadId, updates) =>
    set((state) => ({
      messages: state.messages.map((m) =>
        m.uploadId === uploadId ? { ...m, ...updates } : m
      ),
    })),

  // 添加下载
  addDownload: (download) =>
    set((state) => ({
      activeDownloads: [...state.activeDownloads, download],
    })),

  // 更新下载状态
  updateDownload: (id, updates) =>
    set((state) => ({
      activeDownloads: state.activeDownloads.map((d) =>
        d.id === id ? { ...d, ...updates } : d
      ),
    })),

  // 清空已完成的下载
  clearCompletedDownloads: () =>
    set((state) => ({
      activeDownloads: state.activeDownloads.filter((d) => d.status !== 'completed'),
    })),

  // 发送消息
  sendMessage: (content) => {
    const { wsInstance, sessionId } = get();
    if (!sessionId) return false;
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return false;

    const messageId = crypto.randomUUID();
    const now = Date.now();

    // 先入 outbox：断线后重连仍能重发，且服务端按幂等键只落库一次
    putOutboxEntry({
      id: messageId,
      sessionId,
      content,
      createdAt: now,
      state: 'queued',
      attempts: 0,
    });

    const message: WSMessage = {
      id: messageId,
      type: WSMessageType.MSG_TEXT,
      payload: {
        content,
        // 幂等键与消息 id 相同：重发保持不变，服务端据此去重
        idempotencyKey: messageId,
        clientTimestamp: now,
      },
      timestamp: now,
      sessionId,
    };

    wsInstance.send(JSON.stringify(message));

    // 添加到本地消息列表
    get().addMessage({
      id: messageId,
      content,
      direction: 'client_to_host',
      type: 'text',
      timestamp: now,
      deliveryState: 'queued',
    });
    return true;
  },

  /**
   * 重连后重发仍为 queued 的消息。
   *
   * 幂等键保证服务端不会重复落库；返回重发条数，供调用方决定是否提示。
   */
  flushMessageOutbox: () => {
    const { wsInstance, sessionId } = get();
    if (!sessionId) return 0;
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return 0;

    let sent = 0;
    for (const entry of listPendingOutboxEntries(sessionId)) {
      if (!noteSendAttempt(entry.id)) {
        // 超过重发上限：本地标记失败，不再无限重试
        get().updateMessageDelivery(entry.id, 'failed');
        continue;
      }
      wsInstance.send(JSON.stringify({
        id: entry.id,
        type: WSMessageType.MSG_TEXT,
        payload: {
          content: entry.content,
          idempotencyKey: entry.id,
          clientTimestamp: entry.createdAt,
        },
        timestamp: entry.createdAt,
        sessionId,
      }));
      sent++;
    }
    return sent;
  },

  redeliverMessageOutbox: () => {
    const { wsInstance, sessionId } = get();
    if (!sessionId) return 0;
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return 0;

    let sent = 0;
    for (const entry of listUndeliveredOutboxEntries(sessionId)) {
      if (!noteSendAttempt(entry.id)) {
        get().updateMessageDelivery(entry.id, 'failed');
        continue;
      }
      // 与 flushMessageOutbox 用同一份载荷：幂等键不变，Relay 命中已有行，
      // 只把落库过的消息重新投递一次
      wsInstance.send(JSON.stringify({
        id: entry.id,
        type: WSMessageType.MSG_TEXT,
        payload: {
          content: entry.content,
          idempotencyKey: entry.id,
          clientTimestamp: entry.createdAt,
        },
        timestamp: entry.createdAt,
        sessionId,
      }));
      sent++;
    }
    return sent;
  },

  /** 回写消息投递状态（MSG_ACCEPTED / MSG_DELIVERY_RECEIPT / 失败） */
  updateMessageDelivery: (messageId, state, seq) => {
    updateOutboxEntry(messageId, {
      state,
      ...(seq !== undefined ? { seq } : {}),
    });
    set((prev) => ({
      messages: prev.messages.map((m) =>
        m.id === messageId
          ? { ...m, deliveryState: state, ...(seq !== undefined ? { seq } : {}) }
          : m,
      ),
    }));
  },

  /** 确认对端送达时上报（收到 Host 消息并本地持久化后调用） */
  reportMessageDelivered: (messageId) => {
    const { wsInstance, sessionId } = get();
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return;
    wsInstance.send(JSON.stringify({
      id: crypto.randomUUID(),
      type: WSMessageType.MSG_DELIVERED,
      payload: { messageId, deliveredAt: Date.now(), sessionId: sessionId || undefined },
      timestamp: Date.now(),
      sessionId: sessionId || undefined,
    }));
  },

  /** 读取本地 outbox 条目（用于刷新后恢复列表状态） */
  getOutboxState: (messageId) => getOutboxEntry(messageId)?.state,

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

  connect: async (pin, clientLabel) => {
    set({ connectionStatus: 'connecting' });

    try {
      // 1. 调用 REST API 连接（clientId 设备级持久，跨会话稳定）
      const response = await api.post('/auth/connect', {
        pin: pin.replace(/-/g, '').toUpperCase(),
        clientId: getOrCreateClientId(),
        clientLabel,
      });

      // 服务端通过 Set-Cookie 写入 rb_access/rb_refresh（httpOnly，02a-S11）
      // body 里的 accessToken/refreshToken 过渡期仍存在但客户端不再读取
      const { sessionId, hostInfo } = response.data.data;

      // 2. 保存会话信息。
      // 状态保持 connecting：REST 认证成功只代表拿到了会话，
      // 'connected' 由 WS 真正建立时（useWebSocket onopen）置位——
      // 否则文件/消息页会在 WS 就绪前误判为可操作
      get().setSession(sessionId);
      set({ hostInfo });

      // 3. 保存 hostInfo
      // 已知限制（01a-L9）：localStorage 在同源所有标签页间共享且无 cross-tab 同步——
      // 若用户同时在多个标签页连接到不同 Host，最后一次 connect 会覆盖这里的快照，
      // 但各标签页自身的 Zustand 内存状态不受影响，仍指向各自连接的 Host。
      // 单实例 Relay 场景下极少出现，severity 已评估为低，此处仅作说明。
      if (typeof window !== 'undefined') {
        localStorage.setItem('hostInfo', JSON.stringify(hostInfo));
      }

      // 4. Save to host connection history
      if (hostInfo) {
        saveHostHistory({
          hostId: hostInfo.hostId,
          name: hostInfo.name || clientLabel,
          os: hostInfo.os || '',
          lastConnected: Date.now(),
        });
      }
    } catch (err: any) {
      logger.error('连接失败:', err);
      // 失败后恢复为 disconnected（而非 error）：连接码错误属于输入问题而非网络断连，
      // 首页据此在输入框旁内联展示中文原因（不弹重复 toast），用户改码后可立即重试。
      set({ connectionStatus: 'disconnected' });
      throw err;
    }
  },

  // 断开连接
  disconnect: () => {
    const { wsInstance } = get();
    if (wsInstance) {
      wsInstance.close();
    }
    // 释放待续传/待重试文件的引用；临时文件由 Host 的续传 TTL 清理
    beginSessionTeardown();
    clearPendingUploads();
    clearRetryableUploads();
    // 清除 httpOnly cookie（fire-and-forget，失败不影响本地清理）
    api.post('/auth/logout').catch(() => {});
    // 中止仍在进行的下载；动态导入避免 app-store ↔ download-manager 静态循环依赖
    void import('@/lib/download-manager')
      .then(({ cancelAllDownloads }) => cancelAllDownloads())
      .catch(() => {});
    // 清除静态资源缓存（PWA service worker），退出会话后不留下共享设备上的旧资源
    void clearRuntimeCaches();
    get().clearSession();
    set({
      dirEntries: [],
      allowedDirs: [],
      sharedRoots: [],
      pendingRootsRefreshIds: [],
      currentPath: null,
      requestedPath: null,
      dirError: null,
      messages: [],
      unreadCount: 0,
      activeDownloads: [],
      isLoadingDir: false,
      wsInstance: null,
    });
  },

  // 列出共享目录白名单（文件浏览入口 —— Client 不知道 Host 上哪些目录被共享）
  listAllowed: () => {
    const { wsInstance, sessionId } = get();
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) {
      set({ dirError: { path: null, message: '尚未连接到远程主机，请等待连接恢复后重试' } });
      return;
    }

    // 根白名单请求不再乐观清空 currentPath：请求失败时保留原目录内容与面包屑
    set({ isLoadingDir: true, requestedPath: null, dirError: null });

    const message: WSMessage = {
      id: crypto.randomUUID(),
      type: WSMessageType.CMD_LIST_ALLOWED,
      payload: {
        requestId: crypto.randomUUID(),
      },
      timestamp: Date.now(),
      sessionId: sessionId || undefined,
    };

    wsInstance.send(JSON.stringify(message));
  },

  // 浏览子目录时静默刷新根白名单：只同步 sharedRoots，不触碰 currentPath / dirEntries / dirError
  refreshSharedRoots: () => {
    const { wsInstance, sessionId } = get();
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return;
    const requestId = crypto.randomUUID();
    set({ pendingRootsRefreshIds: [...get().pendingRootsRefreshIds, requestId] });
    const message: WSMessage = {
      id: crypto.randomUUID(),
      type: WSMessageType.CMD_LIST_ALLOWED,
      payload: { requestId },
      timestamp: Date.now(),
      sessionId: sessionId || undefined,
    };
    wsInstance.send(JSON.stringify(message));
  },

  consumeRootsRefresh: (requestId) => {
    if (!requestId) return false;
    const pending = get().pendingRootsRefreshIds;
    if (!pending.includes(requestId)) return false;
    set({ pendingRootsRefreshIds: pending.filter((id) => id !== requestId) });
    return true;
  },

  // 列出目录
  listDir: (path) => {
    const { wsInstance, sessionId } = get();
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) {
      set({ dirError: { path, message: '尚未连接到远程主机，请等待连接恢复后重试' } });
      return;
    }

    // 乐观只记录「想去的目录」，不提前改写 currentPath：
    // 否则目录被拒（RESP_DIR_ERROR）后面包屑指向被拒绝路径、列表却仍是旧目录内容
    set({ isLoadingDir: true, requestedPath: path, dirError: null });

    const message: WSMessage = {
      id: crypto.randomUUID(),
      type: WSMessageType.CMD_LIST_DIR,
      payload: {
        path,
        requestId: crypto.randomUUID(),
      },
      timestamp: Date.now(),
      sessionId: sessionId || undefined,
    };

    wsInstance.send(JSON.stringify(message));
  },

  // 请求下载（V2: P1-04 — relay 签发 opaque resourceId，URL 中不再出现 filePath）
  requestDownload: (filePath, options) => {
    const { wsInstance, sessionId, sharedRoots } = get();
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) {
      showErrorToast('下载失败', '未连接到远程主机');
      return;
    }
    // 权限闸门：只读目录下的文件不发出注定被 Host 拒绝的请求（对任意入口统一兜底）。
    // 条目携带的 Host 权限优先；既无权限又无根白名单时 fail-closed，避免误放行。
    const entryPermission = options?.permission;
    if (!canDownloadFile({ path: filePath, type: 'file', permission: entryPermission }, sharedRoots)) {
      showErrorToast(
        '无法下载此文件',
        sharedRoots.length === 0 && !entryPermission
          ? '尚未获取共享目录权限，请稍后重试'
          : '该文件所在的共享目录为只读权限，仅支持在线预览',
      );
      return;
    }

    const downloadId = crypto.randomUUID();
    const fileName = filePath.split(/[\/\\]/).pop() || 'unknown';

    get().addDownload({
      id: downloadId,
      fileName,
      filePath,
      fileSize: 0,
      progress: 0,
      status: 'pending',
      startedAt: Date.now(),
    });

    // 保存位置选择必须在用户点击的同步调用栈里发起，不能等到 READY 到达
    if (options?.promptSaveTarget !== false) {
      clearSaveTargetCancellation(downloadId);
      beginSaveTargetPick(downloadId, fileName);
    }

    const message: WSMessage = {
      id: crypto.randomUUID(),
      type: WSMessageType.CMD_REQUEST_DOWNLOAD,
      payload: {
        filePath,
        requestId: downloadId,
        clientId: getOrCreateClientId(),
        sessionId: sessionId || undefined,
      },
      timestamp: Date.now(),
      sessionId: sessionId || undefined,
    };

    wsInstance.send(JSON.stringify(message));
  },

  // 断点续传：复用原 downloadId 作为 requestId，新的 RESP_DOWNLOAD_READY
  // 仍由同一下载记录消费；文件路径只取自已记录的状态，不接受外部覆盖
  requestDownloadResume: (downloadId) => {
    const { wsInstance, sessionId, activeDownloads } = get();
    const download = activeDownloads.find((d) => d.id === downloadId);
    if (!download) return false;
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return false;

    const message: WSMessage = {
      id: crypto.randomUUID(),
      type: WSMessageType.CMD_REQUEST_DOWNLOAD,
      payload: {
        filePath: download.filePath,
        requestId: downloadId,
        clientId: getOrCreateClientId(),
        sessionId: sessionId || undefined,
      },
      timestamp: Date.now(),
      sessionId: sessionId || undefined,
    };

    wsInstance.send(JSON.stringify(message));
    return true;
  },

  /**
   * 页面刷新后恢复未完成的下载。
   *
   * 数据仍在 OPFS 暂存里，这里只把下载条目放回列表并用原 downloadId
   * 重新申请授权；Host 按 Range 从暂存已写入的位置继续。
   * 返回恢复的条数。
   */
  restorePersistedDownloads: () => {
    const { sessionId, wsInstance, activeDownloads } = get();
    if (!sessionId) return 0;
    if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return 0;

    const known = new Set(activeDownloads.map((d) => d.id));
    let restored = 0;
    for (const record of loadPersistedDownloads(sessionId)) {
      if (known.has(record.downloadId)) continue;
      get().addDownload({
        id: record.downloadId,
        fileName: record.fileName,
        filePath: record.filePath,
        fileSize: record.fileSize,
        progress: 0,
        status: 'pending',
        resumed: true,
        startedAt: Date.now(),
      });
      if (get().requestDownloadResume(record.downloadId)) {
        restored++;
      } else {
        // 无法重新申请授权：标记失败并清掉记录，避免每次刷新都重试
        removePersistedDownload(record.downloadId);
        get().updateDownload(record.downloadId, {
          status: 'error',
          error: '刷新后无法恢复下载，请重新下载',
        });
      }
    }
    return restored;
  },


  // 加载消息历史
  // sessionId 保留在签名中（调用方按会话语义传入），实际按 cookie 的 JWT
  // 跨会话聚合，参数本身不参与查询
  loadMessageHistory: async (_sessionId) => {
    try {
      if (!get().sessionId) return;

      // 跨会话聚合：服务端用 cookie 里的 JWT（clientId+hostId）查所有未吊销会话的消息
      const response = await api.get('/messages/client/history', {
        // 固定取第一页 50 条：此前 page 参数所有调用方恒为 1（死参数）
        params: { page: 1, limit: 50 },
        // withCredentials 已在 axios 实例上全局启用，cookie 自动携带
      });

      const historyMessages = response.data.data as Array<{
        id: string;
        content: string;
        direction: 'host_to_client' | 'client_to_host';
        type: MessageType;
        createdAt: number;
      }>;

      if (historyMessages && historyMessages.length > 0) {
        // 转换格式并追加到消息列表（避免重复）
        set((state) => {
          const existingIds = new Set(state.messages.map((m) => m.id));
          const newMessages = historyMessages
            .filter((m) => !existingIds.has(m.id))
            .map((m) => ({
              id: m.id,
              content: m.content,
              direction: m.direction,
              type: m.type,
              // 服务端 createdAt 是 Unix 秒，统一归一为毫秒
              //（实时消息走 WS 顶层 timestamp，本就是毫秒）
              timestamp: m.createdAt < 1e12 ? m.createdAt * 1000 : m.createdAt,
              // 文件消息：content 字段存的就是 fileName（见服务端持久化逻辑），
              // MessageBubble 渲染 type==='file' 时单独取 fileName 属性，
              // 不回填的话历史里的文件气泡会显示文件图标但文件名是空的。
              // uploadStatus 标记为 completed——持久化的前提就是上传已成功。
              ...(m.type === 'file' ? { fileName: m.content, uploadStatus: 'completed' as const } : {}),
            }))
            .sort((a, b) => a.timestamp - b.timestamp);

          const merged = [...newMessages, ...state.messages]
            .sort((a, b) => a.timestamp - b.timestamp);
          const capped = merged.slice(-500); // keep most recent 500
          return { messages: capped };
        });
      }
    } catch (err) {
      logger.error('加载消息历史失败:', err);
      showErrorToast('加载消息历史失败', '请检查网络连接后重试');
      // 向上抛出：调用方（消息页）据此显示内联错误与重试入口，而不是误显示「暂无消息」
      throw err;
    }
  },

  syncMessagesSinceSeq: async (sessionId) => {
    if (!sessionId) return 0;

    // 本地已知的最大序号；历史行 seq 可能为空（升级前的旧消息）
    const maxSeq = get().messages.reduce(
      (max, m) => (typeof m.seq === 'number' && m.seq > max ? m.seq : max),
      0,
    );
    if (maxSeq === 0) {
      // 没有任何序号锚点：只能按时间拉一页，后续靠实时消息推进
      await get().loadMessageHistory(sessionId).catch(() => {});
      return 0;
    }

    try {
      const response = await api.get(`/messages/${sessionId}`, {
        params: { sinceSeq: maxSeq, limit: 200 },
      });
      const rows = response.data.data as Array<{
        id: string;
        content: string;
        direction: 'host_to_client' | 'client_to_host';
        type: MessageType;
        createdAt: number;
        seq?: number;
        readAt?: number;
      }>;
      if (!Array.isArray(rows) || rows.length === 0) return 0;

      let added = 0;
      set((state) => {
        const existing = new Set(state.messages.map((m) => m.id));
        const fresh = rows
          .filter((row) => !existing.has(row.id))
          .map((row) => ({
            id: row.id,
            content: row.content,
            direction: row.direction,
            type: row.type,
            // 服务端 createdAt 是 Unix 秒；实时消息是毫秒
            timestamp: row.createdAt < 1e12 ? row.createdAt * 1000 : row.createdAt,
            ...(row.seq !== undefined ? { seq: row.seq } : {}),
            ...(row.type === 'file' ? { fileName: row.content, uploadStatus: 'completed' as const } : {}),
          }));
        added = fresh.length;
        if (fresh.length === 0) return {};
        return {
          messages: [...fresh, ...state.messages]
            .sort((a, b) => a.timestamp - b.timestamp)
            .slice(-500),
        };
      });
      return added;
    } catch (err) {
      // 增量同步失败不阻塞连接：实时消息仍可到达
      logger.info('增量同步消息失败', err);
      return 0;
    }
  },
}));
