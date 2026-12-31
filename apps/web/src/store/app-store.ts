import { create } from 'zustand';
import {
  WSMessage,
  WSMessageType,
  FileEntry,
  HostInfo,
  AllowedDirectory,
  MessageType,
  MessageDeliveryState,
} from '@remotebridge/shared';
import api from '@/lib/api';
import { logger } from '@/lib/logger';
import { clearRuntimeCaches } from '@/lib/pwa';
import { clearRetryableUploads } from '@/lib/upload-retry';
import { createMessageSlice } from './slices/message';
import { createDownloadSlice } from './slices/download';
import {
  bindUploadSliceStore,
  beginSessionTeardown,
  clearPendingUploads,
  createUploadSlice,
} from './slices/upload';
import { getOrCreateClientId } from './identity';
import type { SendFileOptions } from './slices/upload';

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

  ...createMessageSlice({ set, get }),
  ...createDownloadSlice({ set, get }),
  ...createUploadSlice({ get }),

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
}));

// 上传模块级 helper（streamUpload / 重连恢复等）通过 store 实例读写响应式投影
bindUploadSliceStore({
  getState: () => useAppStore.getState(),
  setState: (partial) => useAppStore.setState(partial as Partial<AppState>),
});

export {
  pendingUploadCountForTests,
  finishPendingUpload,
  cancelPendingUpload,
  hasPendingUpload,
  pausePendingUploads,
  movePendingUploadToRetry,
  clearPendingUploads,
  beginSessionTeardown,
} from './slices/upload';
export type { SendFileOptions } from './slices/upload';
export { getOrCreateClientId } from './identity';
