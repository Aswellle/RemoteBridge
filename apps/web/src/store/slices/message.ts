import {
  WSMessage,
  WSMessageType,
  MessageType,
} from '@remotebridge/shared';
import api from '@/lib/api';
import { logger } from '@/lib/logger';
import {
  getOutboxEntry,
  listPendingOutboxEntries,
  listUndeliveredOutboxEntries,
  noteSendAttempt,
  putOutboxEntry,
  updateOutboxEntry,
} from '@/lib/message-outbox';
import { showErrorToast } from '../feedback';
import type { AppState } from '../app-store';
import type { StoreSliceContext } from './context';

type MessageActions = Pick<
  AppState,
  | 'addMessage'
  | 'markMessagesRead'
  | 'updateFileMessage'
  | 'sendMessage'
  | 'flushMessageOutbox'
  | 'redeliverMessageOutbox'
  | 'updateMessageDelivery'
  | 'reportMessageDelivered'
  | 'getOutboxState'
  | 'loadMessageHistory'
  | 'syncMessagesSinceSeq'
>;

export function createMessageSlice({ set, get }: StoreSliceContext): MessageActions {
  return {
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
  };
}
