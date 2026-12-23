/**
 * 消息中心页面
 * 完整聊天 UI：消息列表 + 输入框 + 通知徽标 + 消息历史加载
 */

import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { StatusDot, Badge, Input, Button, EmptyState } from '../components/ui';
import type { ElectronAPI } from '../../preload/index';
import { MessageSquare, File, ArrowDown } from 'lucide-react';
import {
  MESSAGE_STATUS_HINTS,
  MESSAGE_STATUS_LABELS,
  MESSAGE_TYPES,
  type MessageType,
} from '@remotebridge/shared';

/** 距底部多少像素以内仍视为「停在底部」，与 Web 端采用同一阈值 */
const NEAR_BOTTOM_THRESHOLD = 100;

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

/**
 * 任意来源（DB 行 / WS 事件）的 type 字段按 shared 白名单收敛，
 * 未知取值回落 'text'，避免历史库中的脏数据撑破渲染分支。
 */
function toMessageType(value: unknown): MessageType {
  return (MESSAGE_TYPES as readonly string[]).includes(value as string)
    ? (value as MessageType)
    : 'text';
}

interface MessageRecord {
  id: string;
  sessionId: string;
  direction: 'host_to_client' | 'client_to_host';
  content: string;
  type: MessageType;
  createdAt: number;
  readAt?: number;
  senderId?: string;
  senderLabel?: string;
  /**
   * 仅本次会话内刚发送成功的消息可确认「已提交」：`messages:send` 只返回
   * 是否已交给 Relay，没有已保存/已送达/已读回执，历史记录也不带投递状态。
   */
  deliveryState?: 'submitted';
}

interface ClientInfo {
  clientId: string;
  sessionId: string | null;
  label: string | null;
  lastSeenAt: number;
  online: boolean;
  isTrusted: boolean;
}

export interface IncomingMessageEvent {
  seq: number;
  data: any;
}

interface MessagesPageProps {
  /** 由 App 统一维护的按客户端未读数；缺省时页面内部自行维护（独立渲染/测试） */
  unreadMap?: Record<string, number>;
  /** 选中或自动进入某会话时通知上层清除该客户端未读 */
  onSelectClient?: (clientId: string) => void;
  /** 当前正在查看的会话变化（null 表示未查看任何会话） */
  onActiveClientChange?: (clientId: string | null) => void;
  /** 由 App 转发的实时新消息；缺省时页面自行订阅 event:new-message */
  incomingMessage?: IncomingMessageEvent | null;
}

export default function MessagesPage({
  unreadMap: controlledUnreadMap,
  onSelectClient,
  onActiveClientChange,
  incomingMessage,
}: MessagesPageProps = {}) {
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [inputValue, setInputValue] = useState('');
  const [clients, setClients] = useState<ClientInfo[]>([]);
  const [selectedClient, setSelectedClient] = useState<string>('');
  const [localUnreadMap, setLocalUnreadMap] = useState<Record<string, number>>({});
  const unreadMap = controlledUnreadMap ?? localUnreadMap;
  const controlledUnread = controlledUnreadMap !== undefined;
  const controlledIncoming = incomingMessage !== undefined;
  const selectedClientRef = useRef(selectedClient);
  selectedClientRef.current = selectedClient;
  const onSelectClientRef = useRef(onSelectClient);
  onSelectClientRef.current = onSelectClient;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  /** 用户是否停在底部附近：向上翻历史时新消息不应劫持滚动位置 */
  const pinnedToBottomRef = useRef(true);
  /** 上一次渲染时可见消息的数量，用于计算翻历史期间新增的消息数 */
  const prevVisibleCountRef = useRef(0);
  /** 翻历史期间到达的新消息数；为 0 时不显示「跳到最新」 */
  const [pendingNewCount, setPendingNewCount] = useState(0);
  const [sending, setSending] = useState(false);
  /** 最近一次发送失败原因；仅在底层返回失败/拒绝时设置，成功后清空 */
  const [sendError, setSendError] = useState<string | null>(null);

  // 只展示当前在线的客户端（offline 历史会话不在消息中心主动呈现）
  const onlineClients = clients.filter((c) => c.online);
  const unreadTotal = Object.values(unreadMap).reduce((a, b) => a + b, 0);

  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
    pinnedToBottomRef.current = true;
    setPendingNewCount(0);
  }, []);

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distanceToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    const atBottom = distanceToBottom <= NEAR_BOTTOM_THRESHOLD;
    pinnedToBottomRef.current = atBottom;
    // 用户自己滚回底部时清掉未读提示，后续新消息继续跟随
    if (atBottom) {
      setPendingNewCount(0);
    }
  }, []);

  // 切换会话：回到底部跟随，并清空上一会话累积的「有新消息」提示与发送错误
  useEffect(() => {
    pinnedToBottomRef.current = true;
    prevVisibleCountRef.current = 0;
    setPendingNewCount(0);
    setSendError(null);
  }, [selectedClient]);

  // 加载客户端列表（挂载时 + 10s 轮询，新连接的客户端才会出现在会话列表里）
  // 窗口隐藏（最小化到托盘）时暂停轮询，重新可见时立即刷新一次
  useEffect(() => {
    let alive = true;
    async function loadClients() {
      try {
        const list = await window.electronAPI.listClients();
        if (!alive) return;
        setClients(list);
        const firstOnline = list.find((c) => c.online);
        const prev = selectedClientRef.current;
        // 保留已选且仍在线的客户端；否则切到第一个在线客户端；无在线客户端时清空
        const prevStillOnline = Boolean(prev) && list.some((c) => c.clientId === prev && c.online);
        const next = prevStillOnline ? prev : (firstOnline?.clientId ?? '');
        if (next !== prev) {
          selectedClientRef.current = next;
          setSelectedClient(next);
          // 自动进入的会话同样视为已读
          if (next) onSelectClientRef.current?.(next);
        }
      } catch (err) {
        console.error('加载客户端列表失败:', err);
      }
    }
    loadClients();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadClients();
      }
    }, 10000);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        loadClients();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // 加载消息历史 — 依赖 selectedClient：
  // 无选中客户端（= 无活跃连接）时清空消息，避免展示上次会话的残留记录
  useEffect(() => {
    if (!selectedClient) {
      setMessages([]);
      return;
    }
    async function loadHistory() {
      try {
        const history = await window.electronAPI.getMessageHistory(200);
        if (Array.isArray(history) && history.length > 0) {
          const mapped: MessageRecord[] = history.map((row: any) => ({
            id: row.id,
            sessionId: row.session_id || '',
            direction: row.direction,
            content: row.content,
            type: toMessageType(row.type),
            createdAt: row.created_at,
            senderId: row.sender_id,
            senderLabel: row.sender_label,
          }));
          // DB 返回 DESC（最新在前），反转为 ASC 供聊天界面从旧到新显示
          mapped.reverse();
          setMessages(mapped);
        }
      } catch (err) {
        console.error('加载消息历史失败:', err);
      }
    }
    loadHistory();
  }, [selectedClient]);

  const appendIncomingMessage = useCallback((data: any) => {
    const newMsg: MessageRecord = {
      id: data.id || `msg-${Date.now()}`,
      sessionId: data.sessionId || '',
      direction: 'client_to_host',
      content: data.content || '',
      type: toMessageType(data.type),
      createdAt: data.timestamp || Date.now(),
      senderId: data.senderId,
      senderLabel: data.senderLabel,
    };
    setMessages((prev) => [...prev, newMsg]);

    // 上层统一维护未读时不在这里重复计数；否则按发送方累计
    if (!controlledUnread && data.senderId && data.senderId !== selectedClient) {
      setLocalUnreadMap((prev) => ({
        ...prev,
        [data.senderId]: (prev[data.senderId] || 0) + 1,
      }));
    }
  }, [controlledUnread, selectedClient]);

  // 监听新消息：由 App 托管时消费转发的 incomingMessage，避免覆盖 App 的 IPC 订阅
  const initialIncomingSeqRef = useRef<number | null>(null);
  if (initialIncomingSeqRef.current === null) {
    initialIncomingSeqRef.current = incomingMessage?.seq ?? 0;
  }
  const lastIncomingSeqRef = useRef(initialIncomingSeqRef.current);
  useEffect(() => {
    if (!incomingMessage) return;
    if (incomingMessage.seq <= lastIncomingSeqRef.current) return;
    lastIncomingSeqRef.current = incomingMessage.seq;
    appendIncomingMessage(incomingMessage.data);
  }, [incomingMessage, appendIncomingMessage]);

  useEffect(() => {
    if (controlledIncoming) return;
    const handler = (data: any) => appendIncomingMessage(data);
    window.electronAPI.onNewMessage(handler);
    return () => {
      window.electronAPI.removeAllListeners('event:new-message');
    };
  }, [controlledIncoming, appendIncomingMessage]);

  // 上报当前正在查看的会话，供上层判断新消息是否计未读
  useEffect(() => {
    onActiveClientChange?.(selectedClient || null);
    return () => {
      onActiveClientChange?.(null);
    };
  }, [selectedClient, onActiveClientChange]);

  // 按 selectedClient 过滤消息，并按时间升序排列
  const filteredMessages = useMemo(() => {
    if (!selectedClient) return messages;
    return messages.filter((msg) => {
      // 显示与当前客户端相关的消息：
      // - 发送给当前客户端的消息 (host_to_client, clientId 匹配)
      // - 来自当前客户端的消息 (client_to_host, senderId 匹配)
      // - 系统消息始终显示
      if (msg.type === 'system') return true;
      if (msg.direction === 'client_to_host') {
        return msg.senderId === selectedClient;
      }
      if (msg.direction === 'host_to_client') {
        return msg.sessionId === selectedClient || msg.senderId === selectedClient;
      }
      return true;
    }).sort((a, b) => a.createdAt - b.createdAt);
  }, [messages, selectedClient]);

  // 仅在用户原本停在底部时跟随新消息；翻历史时只累计提示，不抢滚动位置
  useEffect(() => {
    const nextCount = filteredMessages.length;
    const grewBy = nextCount - prevVisibleCountRef.current;
    prevVisibleCountRef.current = nextCount;

    if (pinnedToBottomRef.current) {
      scrollToBottom();
    } else if (grewBy > 0) {
      setPendingNewCount((count) => count + grewBy);
    }
  }, [filteredMessages, scrollToBottom]);

  // 发送消息：成功才插入本地气泡并清空草稿；失败保留草稿并显示原因与重试
  const sendContent = useCallback(async (content: string) => {
    const trimmed = content.trim();
    if (!trimmed || !selectedClient || sending) return;

    setSending(true);
    setSendError(null);
    try {
      const result = await window.electronAPI.sendMessage(selectedClient, trimmed);
      if (result?.success) {
        const newMsg: MessageRecord = {
          id: `local-${Date.now()}`,
          sessionId: selectedClient,
          direction: 'host_to_client',
          content: trimmed,
          type: 'text',
          createdAt: Math.floor(Date.now() / 1000),
          senderId: selectedClient,
          deliveryState: 'submitted',
        };
        setMessages((prev) => [...prev, newMsg]);
        setInputValue('');
        // 自己刚发出的消息应保持可见：无论此前是否在翻历史，发送成功后回到最新消息
        pinnedToBottomRef.current = true;
        setPendingNewCount(0);
      } else {
        setSendError(
          result?.error
            ? `${MESSAGE_STATUS_LABELS.failed}：${result.error}`
            : `${MESSAGE_STATUS_LABELS.failed}，请检查连接后重试`,
        );
      }
    } catch (err) {
      console.error('发送消息失败:', err);
      setSendError(`${MESSAGE_STATUS_LABELS.failed}，请检查连接后重试`);
    } finally {
      setSending(false);
    }
  }, [selectedClient, sending]);

  const handleSend = useCallback((e: React.FormEvent) => {
    e.preventDefault();
    void sendContent(inputValue);
  }, [inputValue, sendContent]);

  // 切换选中客户端时清除未读
  const handleSelectClient = (clientId: string) => {
    setSelectedClient(clientId);
    selectedClientRef.current = clientId;
    setLocalUnreadMap((prev) => (prev[clientId] ? { ...prev, [clientId]: 0 } : prev));
    onSelectClient?.(clientId);
  };

  // 格式化时间：今天只显示时分，跨天补日期，跨年补年份
  const formatTime = (timestamp: number): string => {
    const ts = timestamp > 1e12 ? timestamp : timestamp * 1000;
    const date = new Date(ts);
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    const sameYear = date.getFullYear() === now.getFullYear();
    const hm = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return hm;
    const md = `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
    if (sameYear) return `${md} ${hm}`;
    return `${date.getFullYear()}/${md} ${hm}`;
  };

  const selectedClientLabel = selectedClient
    ? clients.find((c) => c.clientId === selectedClient)?.label || selectedClient.slice(0, 8)
    : '消息中心';

  return (
    <div className="flex h-full">
      {/* 客户端列表侧边栏 */}
      <aside className="w-56 bg-surface-subtle shrink-0 overflow-y-auto" aria-label="会话列表">
        <div className="px-4 py-3">
          <p className="text-sm font-semibold text-foreground">会话列表</p>
        </div>
        {onlineClients.length === 0 ? (
          <div className="px-4 py-6 text-center text-muted-foreground text-sm">
            暂无已连接客户端
          </div>
        ) : (
          <div className="space-y-0.5 px-2 pb-2">
            {onlineClients.map((client) => {
              const isSelected = selectedClient === client.clientId;
              const unread = unreadMap[client.clientId] || 0;
              return (
                <button
                  key={client.clientId}
                  type="button"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => handleSelectClient(client.clientId)}
                  className={
                    'relative flex items-center justify-between w-full px-3 py-2 rounded-lg transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring focus-visible:ring-inset ' +
                    (isSelected
                      ? 'bg-accent-surface/8 text-accent-text font-medium'
                      : 'text-foreground hover:bg-surface-hover')
                  }
                >
                  {isSelected && (
                    <span
                      className="absolute left-0 top-1/2 -translate-y-1/2 h-5 w-0.5 rounded-r bg-accent-solid"
                      aria-hidden="true"
                    />
                  )}
                  <div className="flex items-center min-w-0">
                    <StatusDot status={client.online ? 'online' : 'offline'} />
                    <span
                      className="truncate text-sm ml-2"
                      title={client.label || client.clientId.slice(0, 8)}
                    >
                      {client.label || client.clientId.slice(0, 8)}
                    </span>
                  </div>
                  {unread > 0 && (
                    <>
                      <Badge tone="info" className="min-w-[18px] justify-center" aria-hidden="true">
                        {unread}
                      </Badge>
                      <span className="sr-only">{unread} 条未读</span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </aside>
      <div className="flex-1 flex flex-col">
        {/* 聊天标题 */}
        <div className="px-6 py-3 flex items-center justify-between">
          <div>
            <h1
              className="text-lg font-semibold break-words"
              title={selectedClient ? selectedClientLabel : undefined}
            >
              {selectedClientLabel}
            </h1>
            <p className="text-xs text-muted-foreground">与远程客户端实时通信</p>
          </div>
          {unreadTotal > 0 && (
            <Badge tone="info">{unreadTotal} 条未读</Badge>
          )}
        </div>

        {/* 消息列表 */}
        <div className="relative flex-1 min-h-0">
          <div
            ref={scrollContainerRef}
            onScroll={handleScroll}
            className="h-full overflow-y-auto px-6 py-4 space-y-3 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring focus-visible:ring-inset"
            role="log"
            aria-label="消息列表"
            aria-live="polite"
            tabIndex={0}
          >
            {onlineClients.length === 0 ? (
              <EmptyState
                icon={<MessageSquare />}
                title="暂无已连接客户端"
                description="请先在「连接状态」页面生成连接码，再在网页端输入 8 位连接码连接"
              />
            ) : filteredMessages.length === 0 ? (
              <EmptyState
                icon={<MessageSquare />}
                title="暂无消息"
                description="选择左侧客户端后发送消息开始通信"
              />
            ) : (
              filteredMessages.map((msg) => (
                <MessageBubble key={msg.id} message={msg} formatTime={formatTime} />
              ))
            )}
          </div>
          {pendingNewCount > 0 && (
            <button
              type="button"
              onClick={scrollToBottom}
              className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-accent-border/30 bg-surface-raised px-3 py-1.5 text-xs font-medium text-accent-text shadow-md transition-colors hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
            >
              <ArrowDown className="size-3.5" aria-hidden="true" />
              有新消息（{pendingNewCount} 条），跳到最新
            </button>
          )}
        </div>
        {/* 输入框 */}
        <div className="px-6 py-3 border-t border-[color-mix(in_srgb,currentColor_8%,transparent)] bg-surface-canvas">
          {sendError && (
            <div
              role="alert"
              className="mb-2 flex items-center justify-between gap-3 rounded-sm border border-destructive/30 bg-surface-danger/10 px-3 py-2 text-xs text-danger-text"
            >
              <span className="min-w-0 flex-1">{sendError}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void sendContent(inputValue)}
                disabled={!inputValue.trim() || sending}
                className="shrink-0"
              >
                重试
              </Button>
            </div>
          )}
          <form onSubmit={handleSend} className="flex gap-3">
            <Input
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder={selectedClient ? '输入消息…' : '请先选择一个客户端'}
              aria-label="消息输入"
              disabled={!selectedClient}
            />
            <Button
              type="submit"
              variant="primary"
              disabled={!inputValue.trim() || !selectedClient || sending}
              className="px-5"
            >
              {sending ? (
                <span
                  className="size-3.5 border-2 border-primary-foreground/30 border-t-primary-foreground rounded-full animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {sending ? MESSAGE_STATUS_LABELS.sending : '发送'}
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}

// ===== 消息气泡组件 =====
function MessageBubble({
  message,
  formatTime,
}: {
  message: MessageRecord;
  formatTime: (ts: number) => string;
}) {
  const isMe = message.direction === 'host_to_client';
  const isSystem = message.type === 'system';

  if (isSystem) {
    return (
      <div className="text-center">
        <span className="inline-block px-3 py-1 bg-surface-subtle text-muted-foreground text-xs rounded-full">
          {message.content}
        </span>
      </div>
    );
  }

  // 'file' 消息的 content 即文件名（Host 上传确认路径写入）；本地库不存大小，仅展示名称
  if (message.type === 'file') {
    return (
      <div className={`flex ${isMe ? 'justify-end' : 'justify-start'}`}>
        <div
          className={`max-w-[70%] px-4 py-2.5 rounded-xl ${
            isMe
              ? 'bg-accent-solid text-primary-foreground rounded-br-md'
              : 'bg-surface-raised text-foreground rounded-bl-md'
          }`}
        >
          {!isMe && message.senderLabel && (
            <p className="text-xs text-muted-foreground mb-1">{message.senderLabel}</p>
          )}
          <div className="flex items-center gap-2 min-w-0">
            <File
              className={`size-5 shrink-0 ${isMe ? 'text-primary-foreground' : 'text-accent-text'}`}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="text-sm font-medium truncate" title={message.content}>
                {message.content}
              </p>
              <p className={`text-xs ${isMe ? 'text-primary-foreground' : 'text-muted-foreground'}`}>文件传输</p>
            </div>
          </div>
          <p className={`text-xs mt-1 ${isMe ? 'text-primary-foreground' : 'text-muted-foreground'}`}>
            {formatTime(message.createdAt)}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={`flex ${isMe ? 'justify-end' : 'justify-start'}`}>
      <div
        className={`max-w-[70%] px-4 py-2.5 rounded-xl ${
          isMe
            ? 'bg-accent-solid text-primary-foreground rounded-br-md'
            : 'bg-surface-raised text-foreground rounded-bl-md'
        }`}
      >
        {!isMe && message.senderLabel && (
          <p className="text-xs text-muted-foreground mb-1">{message.senderLabel}</p>
        )}
        <p className="text-sm">{message.content}</p>
        <p className={`text-xs mt-1 flex items-center ${isMe ? 'text-primary-foreground' : 'text-muted-foreground'}`}>
          <span>{formatTime(message.createdAt)}</span>
          {isMe && message.deliveryState === 'submitted' && (
            <>
              <span className="ml-1.5 font-medium" title={MESSAGE_STATUS_HINTS.submitted}>
                {MESSAGE_STATUS_LABELS.submitted}
              </span>
              <span className="sr-only">（{MESSAGE_STATUS_HINTS.submitted}）</span>
            </>
          )}
        </p>
      </div>
    </div>
  );
}
