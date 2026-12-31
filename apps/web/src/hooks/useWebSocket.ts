'use client';

import { useCallback } from 'react';
import { toast } from 'sonner';
import { WSMessage, WSMessageType, RespUploadAckPayload, RespUploadErrorPayload, RespUploadPrecheckPayload, RespUploadProgressPayload, RespUploadResumePayload, RespUploadTargetsPayload, type RespP2pTransferAckPayload, type RtcSignalPayload } from '@remotebridge/shared';
import {
  useAppStore,
  finishPendingUpload,
  getOrCreateClientId,
  movePendingUploadToRetry,
  pausePendingUploads,
} from '@/store/app-store';
import api, { refreshAccessToken } from '@/lib/api';
import { handleDownloadReady, handleDownloadError, pruneExpiredStaging } from '@/lib/download-manager';
import { resolveUploadPrecheck, resolveUploadResume, resolveUploadTargets } from '@/lib/upload-negotiation';
import { resolveUploadAck } from '@/lib/upload-ack';
import { logger } from '@/lib/logger';
import { RELAY_WS_URL, APP_VERSION, RTC_ENABLED, TELEMETRY_ENABLED } from '@/lib/env';
import {
  classifyBrowserIceFailure,
  getBrowserIceConfigAsync,
  isBrowserIceConfigUsable,
  pickNextRegion,
} from '@/lib/peer/ice-config';
import {
  closeWebPeerSession,
  degradeWebPeerSession,
  getWebPeerSession,
  resumeWebPeerSession,
  startWebPeerSession,
} from '@/lib/peer/session';

// ===== WebSocket 管理器 =====
export class WebSocketManager {
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = 1000;
  private maxReconnectDelay = 30000;
  private reconnectAttempts = 0;
  // 主动断开（用户操作/会话终结）后置位，阻止任何后续自动重连
  private stopped = false;
  // 防止 connect() 被并发重入：this.ws 只在换票+建连完成后才赋值，
  // 期间（尤其是 await fetchWsTicket() 那段）第二次 connect() 调用会绕过
  // 上面那个"已连接/正在连接"判断（this.ws 此时仍是 null），各自换一张票据、
  // 各建一条 WS——React StrictMode 的双重 effect、或 layout 与某个页面各自调用
  // 一次 connect() 都会触发，结果是同一个 clientId 建两条连接，Host 端收到两次
  // CLIENT_JOINED 通知。用这个字段把并发调用收敛到同一个 in-flight Promise 上。
  private connectPromise: Promise<void> | null = null;
  /**
   * 本次 WS 连接的标识，每次建连重新生成。
   *
   * 遥测样本带这个值，运维才能把「某次连接」与它的 Peer 生命周期、
   * 回退原因关联起来；重连后旧样本不会被误认为同一条连接。
   */
  private connectionId: string | null = null;
  private hasOpenedOnce = false;
  /** 每次 doConnect/disconnect 递增，用于丢弃换票期间已过期的建连结果 */
  private connectGeneration = 0;

  constructor(
    private url: string,
    private store: typeof useAppStore
  ) {}

  // 获取 30 秒一次性 WS 票据（02a-S11）
  // api 实例已配置 withCredentials，rb_access cookie 自动携带
  private async fetchWsTicket(): Promise<string> {
    const response = await api.get('/auth/ws-ticket');
    return (response.data.data as { ticket: string }).ticket;
  }

  async connect(): Promise<void> {
    // 已连接或正在连接时为幂等 no-op —— 这让 connect() 可以被
    // layout / 各页面 / online 事件随意调用而不会重复建连
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    // 已有一次 connect() 在途（还没到给 this.ws 赋值那一步）：复用同一个
    // Promise，而不是各自换票各建一条连接
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.doConnect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async doConnect(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopped = false;
    const generation = ++this.connectGeneration;

    // 以 sessionId 在 localStorage 中的存在作为"已有会话"的判断依据
    const sessionId = typeof window !== 'undefined' ? localStorage.getItem('sessionId') : null;
    if (!sessionId) {
      this.store.getState().setConnectionStatus('disconnected');
      return;
    }

    // 换取短生命期 WS 票据（服务端用 httpOnly cookie 中的 rb_access 验证身份）
    let ticket: string;
    try {
      ticket = await this.fetchWsTicket();
    } catch (err: any) {
      if (err?.response?.status === 401) {
        // cookie 可能已过期，先刷新再重试
        try {
          await refreshAccessToken();
          ticket = await this.fetchWsTicket();
        } catch {
          this.terminateSession('expired', '会话已过期，请重新连接');
          return;
        }
      } else {
        // 网络错误或服务端暂不可达 → 退避重连
        this.scheduleReconnect();
        return;
      }
    }

    // SEC: fetchWsTicket 期间用户可能已点击断开（disconnect 置位 stopped=true）。
    // 此时必须中止建连，否则会在用户主动断开后仍创建 WS 并翻转 store 为 connected，
    // 形成僵尸连接；后续再次 connect 会建第二条 WS，导致双连接与状态不一致。
    if (this.stopped || generation !== this.connectGeneration) {
      logger.info('doConnect: 票据获取后检测到连接已失效，中止建连');
      return;
    }

    // 带上 Web 端版本号：Relay 会把它记录在内存连接注册表中，供 Host 端的
    // "已连接客户端"与版本信息展示（不回写数据库，无需迁移）
    const wsUrl = `${this.url}?ticket=${encodeURIComponent(ticket)}&type=client&ver=${encodeURIComponent(APP_VERSION)}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      // 已被新连接替换/主动断开后，旧 socket 的迟到事件一律忽略
      if (this.ws !== ws || generation !== this.connectGeneration) return;
      logger.info('WebSocket 连接成功');
      const isReconnect = this.hasOpenedOnce;
      this.hasOpenedOnce = true;
      this.reconnectAttempts = 0;
      this.reconnectDelay = 1000;
      this.connectionId = crypto.randomUUID();
      this.store.getState().setConnectionStatus('connected');
      this.store.getState().setWsInstance(ws);
      // 断线重连成功后主动刷新当前目录（含非根子目录）：
      // 此前只在收到 HOST_ONLINE 且目录为空时才补拉，WS 单独抖动重连后列表会长期停留在过期内容
      if (isReconnect) {
        const { currentPath, listDir: reloadDir, listAllowed: reloadAllowed } = this.store.getState();
        if (currentPath) reloadDir(currentPath);
        else reloadAllowed();
      }
      // 刷新前未完成、且有持久化源句柄的上传：权限仍在时自动恢复
      void this.store.getState().restoreUploadSources();
      // 断线前未完成的可续传上传：连接就绪后立即向 Host 查询已写入位置
      this.store.getState().resumePendingUploads();
      // 断线期间未确认的消息：按幂等键重发，服务端不会重复落库
      this.store.getState().flushMessageOutbox();
      // 断线期间对端发出的消息：按本地最大序号补齐
      {
        const sessionId = this.store.getState().sessionId;
        if (sessionId) void this.store.getState().syncMessagesSinceSeq(sessionId);
      }
      // 刷新前未完成的下载：数据仍在 OPFS 暂存，用原 downloadId 重新申请授权
      this.store.getState().restorePersistedDownloads();
      // 顺手清理超过 TTL 的暂存（不阻塞连接建立，失败静默）
      void pruneExpiredStaging();
      // RTC 默认关闭；开启后每个 WS 会话建立一条 rb-file-v1 DataChannel，
      // 下载/上传按能力协商结果决定是否使用 P2P。
      if (RTC_ENABLED) {
        const sessionId = this.store.getState().sessionId;
        // 同一会话重连成功：保留原 PeerConnection/DataChannel，只取消宽限期。
        // 会话的 sendSignal/sendControl 通过 this.send 走当前 socket，不会
        // 绑死在断开前那条连接上。
        const existing = getWebPeerSession();
        if (existing && sessionId && existing.getSessionId() === sessionId) {
          resumeWebPeerSession();
        } else if (sessionId) {
          void (async () => {
            // Server 下发短时 TURN 凭证与灰度结论；失败时退回构建期 STUN 配置。
            const { config: iceConfig, p2pAllowed } = await getBrowserIceConfigAsync();
            if (this.ws?.readyState !== WebSocket.OPEN) return;
            if (!p2pAllowed) {
              logger.info('服务端灰度未启用 P2P，本次会话使用 Legacy WSS');
              return;
            }
            if (!isBrowserIceConfigUsable(iceConfig)) {
              // 明确失败原因：relay-only 缺 TURN 与「完全没有 TURN」要区分，
              // 否则运维只能看到笼统的「P2P 不可用」。
              logger.warn('ICE 配置不可用，P2P 关闭，继续使用 Legacy WSS', {
                reason: classifyBrowserIceFailure(iceConfig) ?? 'ICE_CONFIG_UNAVAILABLE',
              });
              return;
            }
            const hostId = this.store.getState().hostInfo?.hostId;
            if (!hostId) {
              // 没有 hostId 就无法做 Host 身份签名校验，fail-closed 留在 Legacy WSS
              logger.warn('缺少 Host 身份标识，P2P 关闭，继续使用 Legacy WSS');
              return;
            }
            startWebPeerSession({
              sessionId,
              clientId: getOrCreateClientId(),
              ...(this.connectionId ? { connectionId: this.connectionId } : {}),
              hostId,
              iceConfig,
              // TURN 凭证短时有效：重建 Peer 前强制刷新，避免拿过期凭证重连
              refreshIceConfig: async () => {
                const next = await getBrowserIceConfigAsync(true);
                return next.p2pAllowed && isBrowserIceConfigUsable(next.config)
                  ? next.config
                  : null;
              },
              // 当前区域连不通：按服务端下发的区域列表换一个再试
              requestRegionFailover: async () => {
                const current = await getBrowserIceConfigAsync(true);
                const next = pickNextRegion(current.region, current.availableRegions);
                if (!next) return null;
                const switched = await getBrowserIceConfigAsync(true, next);
                if (!switched.p2pAllowed || !isBrowserIceConfigUsable(switched.config)) {
                  return null;
                }
                logger.info('P2P TURN 区域切换', { from: current.region, to: next });
                return switched.config;
              },
              sendSignal: (payload) => {
                this.send({ type: WSMessageType.RTC_SIGNAL, payload, sessionId });
              },
              sendControl: (message) => {
                if (this.ws?.readyState !== WebSocket.OPEN) return false;
                this.send(message);
                return true;
              },
              onError: (err) => logger.warn('P2P 会话错误:', err),
              reportStats: (payload) => {
                // 服务端会丢弃样本（RB_TELEMETRY_ENABLED=0），端侧也没必要发
                if (!TELEMETRY_ENABLED) return;
                this.send({
                  type: WSMessageType.RTC_STATS,
                  payload: { version: 1, role: 'client', ...payload },
                  sessionId,
                });
              },
            });
          })();
        }
      }
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      // Relay 只会发送小型 JSON 控制消息；超限消息直接忽略，避免无界解析
      if (typeof event.data === 'string' && event.data.length > 1024 * 1024) {
        logger.warn('WebSocket 消息超过大小上限，已忽略');
        return;
      }
      try {
        const message: WSMessage = JSON.parse(event.data);
        this.handleMessage(message);
      } catch (err) {
        logger.error('解析 WebSocket 消息失败:', err);
      }
    };

    ws.onclose = (event) => {
      // 旧 socket 的迟到 close 不能覆盖新连接的状态，也不能触发重复重连
      if (this.ws !== ws) return;
      logger.info('WebSocket 连接关闭:', event.code, event.reason);
      this.ws = null;
      // 控制面断开先保留 DataChannel：数据面是独立链路，短暂抖动不应打断
      // 正在传输的文件；用户主动断开或会话吊销则立即关闭 P2P。
      if (this.stopped || event.code === 4003) {
        closeWebPeerSession('ws closed');
      } else {
        degradeWebPeerSession('ws closed');
      }
      this.store.getState().setConnectionStatus('disconnected');
      this.store.getState().setWsInstance(null);

      // 用户主动断开由 stopped 覆盖；对 1000（正常关闭，如 Relay 优雅重启）
      // 也重连——此前豁免导致服务端正常下线后客户端永远停在 disconnected，
      // 而页面各处的 connect() 仅在 connected 时触发（实为 no-op）
      if (this.stopped) return;

      if (event.code === 4003) {
        // 握手阶段就被拒：会话已被主机吊销
        this.terminateSession('revoked', '会话已被主机吊销');
        return;
      }

      if (event.code === 4001) {
        // 票据过期或 token 失效：直接重新 connect()，内部会重新换票并在必要时刷新 cookie
        void this.connect();
        return;
      }

      // 其他异常关闭：持续重连（指数退避、30s 封顶、不设次数上限）
      this.scheduleReconnect();
    };

    ws.onerror = (error) => {
      if (this.ws !== ws) return;
      logger.error('WebSocket 错误:', error);
      this.store.getState().setConnectionStatus('error');
    };
  }

  private handleMessage(message: WSMessage): void {
    // P2P 控制消息先交给当前会话的传输客户端（下载完成/上传 ACK 等）；
    // 常规 RESP_UPLOAD_* 仍由下方 switch 更新 UI 状态，两者互不排斥。
    getWebPeerSession()?.handleControlMessage(message);

    switch (message.type) {
      case WSMessageType.RTC_SIGNAL:
        getWebPeerSession()?.handleSignal(message.payload as RtcSignalPayload);
        break;
      case WSMessageType.PING:
        this.send({ ...message, type: WSMessageType.PONG });
        break;

      case WSMessageType.RESP_DIR_LIST: {
        // path 为 null 表示白名单根列表；只有成功返回才提交 currentPath
        const dirPayload = message.payload as { path?: string | null; entries?: unknown; requestId?: string };
        // 异常响应（entries 缺失/非数组）不得进 store——FileList .map 会白屏
        const entries = Array.isArray(dirPayload.entries) ? dirPayload.entries : [];
        // 根白名单（path === null）条目携带各共享目录的 permission，同步到 sharedRoots
        // 供缺少条目权限（旧版 Host）时推算只读/可下载权限
        if (dirPayload.path == null) {
          this.store.getState().setSharedRoots?.(entries);
          // 后台静默刷新（HOST_DIRS_UPDATED）：只同步根权限，不覆盖当前正在浏览的目录与错误态
          if (this.store.getState().consumeRootsRefresh?.(dirPayload.requestId)) {
            break;
          }
        }
        this.store.getState().setCurrentPath(dirPayload.path ?? null);
        this.store.getState().setDirEntries(entries);
        this.store.getState().setDirError?.(null);
        this.store.getState().setRequestedPath?.(null);
        this.store.getState().setIsLoadingDir(false);
        break;
      }

      case WSMessageType.RESP_DIR_ERROR: {
        const errPayload = message.payload as { requestId?: string; code?: string; message?: string };
        // 后台静默刷新根白名单失败：保持现有权限与目录视图，不弹错也不影响 loading 态
        if (this.store.getState().consumeRootsRefresh?.(errPayload.requestId)) {
          break;
        }
        this.store.getState().setIsLoadingDir(false);
        const rawMsg = errPayload.message || '目录访问被拒绝';
        const failedPath = this.store.getState().requestedPath ?? this.store.getState().currentPath;
        this.store.getState().setDirError?.({ path: failedPath, message: rawMsg });
        logger.error('目录访问错误:', rawMsg);
        // currentPath 未被提前改写，面包屑与列表仍指向原目录，页内错误条提供重试
        toast.error('无法打开目录', { description: rawMsg, id: 'dir-error' });
        break;
      }

      // 下载响应统一交给 download-manager（含 127.0.0.1 → relay 代理改写、
      // 鉴权流式下载与真实进度回写）
      case WSMessageType.RESP_DOWNLOAD_READY:
        void handleDownloadReady(message.payload as any);
        break;

      case WSMessageType.RESP_DOWNLOAD_ERROR:
        handleDownloadError(message.payload as any);
        break;

      case WSMessageType.MSG_TEXT: {
        const payload = message.payload as {
          content?: string;
          messageId?: string;
          seq?: number;
          clientTimestamp?: number;
        };
        const direction = (message.senderType === 'host' || (message.payload as any).senderType === 'host')
          ? 'host_to_client' : 'client_to_host';
        const messageId = payload.messageId || message.id;

        // 自己发出的消息已由 sendMessage 写进列表（带 outbox 状态），
        // Relay 回显时不能重复插入，只更新序号与投递状态
        if (direction === 'client_to_host' && this.store.getState().messages.some((m) => m.id === messageId)) {
          this.store.getState().updateMessageDelivery(
            messageId,
            'accepted',
            payload.seq,
          );
          break;
        }
        // 幂等重投可能把同一条 Host 消息再次送到：按 id 去重，但仍回送达确认
        if (direction === 'host_to_client' && this.store.getState().messages.some((m) => m.id === messageId)) {
          this.store.getState().reportMessageDelivered(messageId);
          break;
        }

        this.store.getState().addMessage({
          id: messageId,
          content: payload.content ?? '',
          direction,
          type: 'text',
          // 发送端时刻比 Relay 收到时刻更接近真实发送时间
          timestamp: payload.clientTimestamp ?? message.timestamp,
          ...(payload.seq !== undefined ? { seq: payload.seq } : {}),
        });

        // 对端消息已本地持久化：回送达确认，发送端据此显示「已送达」
        if (direction === 'host_to_client') {
          this.store.getState().reportMessageDelivered(messageId);
        }
        break;
      }

      case WSMessageType.MSG_ACCEPTED: {
        const payload = message.payload as { messageId?: string; seq?: number };
        if (payload.messageId) {
          this.store.getState().updateMessageDelivery(
            payload.messageId,
            'accepted',
            payload.seq,
          );
        }
        break;
      }

      case WSMessageType.MSG_DELIVERY_RECEIPT: {
        const payload = message.payload as { messageId?: string };
        if (payload.messageId) {
          this.store.getState().updateMessageDelivery(payload.messageId, 'delivered');
        }
        break;
      }

      case WSMessageType.HOST_OFFLINE:
        this.store.getState().setIsLoadingDir(false);
        this.store.getState().setHostInfo(
          this.store.getState().hostInfo
            ? { ...this.store.getState().hostInfo!, online: false }
            : null
        );
        this.store.getState().addMessage({
          id: message.id,
          content: '远程主机已离线',
          direction: 'host_to_client',
          type: 'system',
          timestamp: message.timestamp,
        });
        toast.warning('远程主机已离线', { description: '主机恢复在线后会自动通知', id: 'host-offline' });
        // Host 进程可能重启：停止发送，保留文件等待 HOST_ONLINE 后恢复
        pausePendingUploads();
        break;

      case WSMessageType.HOST_ONLINE:
        // 服务端在 Host 重连时会重建路由并广播本消息
        this.store.getState().setHostInfo(
          this.store.getState().hostInfo
            ? { ...this.store.getState().hostInfo!, online: true }
            : null
        );
        this.store.getState().addMessage({
          id: message.id,
          content: '远程主机已重新上线',
          direction: 'host_to_client',
          type: 'system',
          timestamp: message.timestamp,
        });
        toast.success('远程主机已重新上线', { id: 'host-online' });
        // Host 启动时已从 sidecar 恢复暂停上传；重新查询续传位置
        this.store.getState().resumePendingUploads();
        // Host 离线期间发出的消息：Relay 已落库并回了 MSG_ACCEPTED，但投递失败，
        // 消息停在「已保存」。Host 回来后补投一次，幂等键保证不会重复落库
        this.store.getState().redeliverMessageOutbox();
        // 主机离线期间发出的目录请求只会收到 PEER_OFFLINE，列表仍是空的；
        // 主机回来后自动补一次，用户不用手动刷新页面。
        // 若离线前目录请求失败留下了 dirError，按失败目标（根列表 path 为 null）重试并清错
        {
          const { isLoadingDir, currentPath, dirEntries, dirError, listAllowed, listDir } =
            this.store.getState();
          if (dirError) {
            if (dirError.path) listDir(dirError.path);
            else listAllowed();
          } else if (currentPath) {
            if (isLoadingDir || dirEntries.length === 0) listDir(currentPath);
          } else if (isLoadingDir || dirEntries.length === 0) {
            listAllowed();
          }
        }
        break;

      case WSMessageType.MSG_SYSTEM:
        this.store.getState().addMessage({
          id: message.id,
          content: (message.payload as any).content,
          direction: 'host_to_client',
          type: 'system',
          timestamp: message.timestamp,
        });
        break;

      case WSMessageType.SESSION_REVOKED: {
        // 同一 clientId 可能已建立新会话：只处理当前会话的吊销通知，
        // 避免旧会话迟到的 SESSION_REVOKED 把新会话踢下线。
        const revokedSessionId = (message.payload as { sessionId?: string } | undefined)?.sessionId;
        const currentSessionId = this.store.getState().sessionId;
        if (revokedSessionId && currentSessionId && revokedSessionId !== currentSessionId) {
          break;
        }
        closeWebPeerSession('session revoked');
        this.terminateSession('revoked', '会话已被主机吊销');
        break;
      }

      case WSMessageType.RESP_UPLOAD_ACK: {
        const p = message.payload as RespUploadAckPayload;
        // 迟到的 ACK 不得把已取消/失败的终态翻转成 completed
        const ackMessages = this.store.getState().messages;
        const ackCurrent = Array.isArray(ackMessages)
          ? ackMessages.find((m) => m.uploadId === p.uploadId)
          : undefined;
        if (
          ackCurrent &&
          (ackCurrent.uploadStatus === 'error' ||
            ackCurrent.uploadStatus === 'skipped' ||
            ackCurrent.uploadStatus === 'completed')
        ) {
          break;
        }
        this.store.getState().updateFileMessage(p.uploadId, {
          uploadStatus: 'completed',
          savedPath: p.savedPath,
          uploadProgress: 100,
        });
        finishPendingUpload(p.uploadId);
        toast.success('文件已接收', { description: `${p.fileName} 已保存至桌面端`, id: `file-rcvd-${p.uploadId||p.fileName}` });
        break;
      }

      case WSMessageType.RESP_UPLOAD_ERROR: {
        const p = message.payload as RespUploadErrorPayload;
        const skipped = p.code === 'UPLOAD_SKIPPED';
        // 迟到的响应（Relay 重排/重投）不得翻转终态：已完成的被翻成 error、
        // 已失败的被翻成 completed 都会破坏「终态不可逆」约定
        const messages = this.store.getState().messages;
        const currentEntry = Array.isArray(messages)
          ? messages.find((m) => m.uploadId === p.uploadId)
          : undefined;
        if (
          currentEntry?.uploadStatus === 'completed' ||
          currentEntry?.uploadStatus === 'skipped' ||
          currentEntry?.uploadStatus === 'error'
        ) {
          break;
        }
        this.store.getState().updateFileMessage(p.uploadId, {
          uploadStatus: skipped ? 'skipped' : 'error',
          uploadError: p.message,
        });
        if (skipped) {
          finishPendingUpload(p.uploadId);
        } else {
          // 失败时保留 File 引用，传输中心可发起重试
          movePendingUploadToRetry(p.uploadId);
        }
        if (skipped) {
          toast.info('已跳过同名文件', { description: p.message, id: `file-skip-${p.uploadId}` });
        } else {
          toast.error('文件发送失败', { description: p.message, id: 'file-send-err' });
        }
        break;
      }

      case WSMessageType.RESP_UPLOAD_PROGRESS: {
        const p = message.payload as RespUploadProgressPayload;
        // 进度使用 Host 已确认写入的字节数，而不是 Web 端已发送的字节数
        const percent = p.totalSize > 0
          ? Math.min(99, Math.floor((p.receivedBytes / p.totalSize) * 100))
          : 0;
        this.store.getState().updateFileMessage(p.uploadId, { uploadProgress: percent });
        break;
      }

      case WSMessageType.RESP_UPLOAD_TARGETS: {
        resolveUploadTargets(message.payload as RespUploadTargetsPayload);
        break;
      }

      case WSMessageType.RESP_UPLOAD_RESUME: {
        resolveUploadResume(message.payload as RespUploadResumePayload);
        break;
      }

      case WSMessageType.RESP_P2P_TRANSFER_ACK: {
        // 应用层 ACK：推进上传窗口与持久化续传点（不直接改 UI 进度）
        resolveUploadAck(message.payload as RespP2pTransferAckPayload);
        break;
      }

      case WSMessageType.RESP_UPLOAD_PRECHECK: {
        resolveUploadPrecheck(message.payload as RespUploadPrecheckPayload);
        break;
      }

      case WSMessageType.HOST_DIRS_UPDATED: {
        // Host 目录/权限发生变更：根视图直接重新拉取；浏览子目录时静默刷新根白名单，
        // 让权限徽章与下载/只读入口立即与 Host 最新权限同步，且不打断当前目录
        const { currentPath, listAllowed, refreshSharedRoots } = this.store.getState();
        if (currentPath === null) {
          listAllowed();
        } else {
          refreshSharedRoots?.();
        }
        break;
      }

      case WSMessageType.ERROR: {
        // Relay 无法投递（PEER_OFFLINE）或限流时只会回 ERROR，不会回 RESP_DIR_ERROR。
        // 之前这里没有分支，目录请求的 loading 态就永远清不掉，文件页停在“加载中…”。
        // 只有确有目录请求在途（isLoadingDir）时才把 ERROR 记成目录错误：
        // 消息限流/上传失败等无关 ERROR 不应让文件页显示「无法打开该目录」。
        const p = message.payload as { code?: string; message?: string };
        const wasLoadingDir = this.store.getState().isLoadingDir;
        this.store.getState().setIsLoadingDir(false);
        if (wasLoadingDir) {
          this.store.getState().setDirError?.({
            path: this.store.getState().requestedPath ?? this.store.getState().currentPath,
            message: p?.message || (p?.code === 'PEER_OFFLINE' ? '远程主机未连接，暂时无法打开目录' : '目录请求失败，请稍后重试'),
          });
        }
        if (p?.code === 'PEER_OFFLINE') {
          const currentHost = this.store.getState().hostInfo;
          if (currentHost && currentHost.online !== false) {
            this.store.getState().setHostInfo({ ...currentHost, online: false });
          }
          toast.error('远程主机未连接', {
            description: '主机端需要保持在线，恢复后会自动刷新文件列表',
            id: 'peer-offline',
          });
        } else if (p?.code === 'RATE_LIMITED') {
          toast.warning('操作过于频繁', { description: p.message, id: 'rate-limited' });
        } else {
          logger.error('Relay 返回错误:', p?.code, p?.message);
          toast.error('操作失败', { description: p?.message || '请稍后重试', id: 'ws-error' });
        }
        break;
      }
    }
  }

  // ===== 会话终结（吊销/过期）：清理 + 提示 + 回连接页 =====
  // 之前的处理是静默踢回首页，用户不知道发生了什么；
  // reason 通过 query 传给首页，刷新后提示也不丢
  private terminateSession(reason: 'revoked' | 'expired', description: string): void {
    this.stopped = true;
    closeWebPeerSession(`session ${reason}`);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
        // 首页会通过 ?reason= 展示可关闭的页内说明横幅，这里不再叠加永不过期的 toast
    toast.error('连接已断开', { description, id: 'session-terminated' });
    this.store.getState().disconnect();
    if (typeof window !== 'undefined') {
      window.location.href = `/?reason=${reason}`;
    }
  }

  private scheduleReconnect(): void {
    this.reconnectAttempts++;
    this.reconnectDelay = Math.min(
      this.reconnectDelay * 2,
      this.maxReconnectDelay
    );

    // PM4: 加 0-1000ms 随机抖动，防止服务重启时大量客户端同步重连
    const delay = this.reconnectDelay + Math.random() * 1000;
    logger.debug(`将在 ${Math.round(delay)}ms 后重连 (第 ${this.reconnectAttempts} 次)`);

    this.reconnectTimer = setTimeout(() => {
      void this.connect();
    }, delay);
  }

  send(message: Partial<WSMessage>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        id: message.id || crypto.randomUUID(),
        type: message.type,
        payload: message.payload || {},
        timestamp: message.timestamp || Date.now(),
        sessionId: message.sessionId,
      }));
    }
  }

  disconnect(): void {
    this.stopped = true;
    // 使仍在换票中的 doConnect 失效
    this.connectGeneration++;
    closeWebPeerSession('user disconnected');
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, 'User disconnected');
      this.ws = null;
    }
  }
}

// ===== 模块级单例 =====
// manager 必须全局唯一：layout 和各页面都会调用 connect()，
// 组件级实例会导致重复建连；组件卸载时也不能断开共享连接
// （否则从文件页切到消息页时 WS 就被杀掉了）。
let sharedManager: WebSocketManager | null = null;

// 网络恢复时立即重连，不等退避计时器走完
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (sharedManager && localStorage.getItem('sessionId')) {
      void sharedManager.connect();
    }
  });
}

// ===== React Hook =====
export function useWebSocket() {
  const store = useAppStore;

  const connect = useCallback(() => {
    const { sessionId } = store.getState();
    if (!sessionId) return;

    // manager 可复用：connect() 对已连接/连接中的实例是 no-op，
    // 对断开的实例则重新建连（之前"已有 manager 就直接 return"——
    // 断开后重新登录时永远不会再建连，必须刷新页面）
    if (!sharedManager) {
      sharedManager = new WebSocketManager(RELAY_WS_URL, store);
    }
    void sharedManager.connect();
  }, [store]);

  const disconnect = useCallback(() => {
    if (sharedManager) {
      sharedManager.disconnect();
      sharedManager = null;
    }
  }, []);

  const send = useCallback((message: Partial<WSMessage>) => {
    if (sharedManager) {
      sharedManager.send(message);
    }
  }, []);

  return { connect, disconnect, send };
}
