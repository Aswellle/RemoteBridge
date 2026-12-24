'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { MessageSquare, ArrowUp, ArrowDown, Paperclip, File, CheckCircle2, XCircle, Loader2, MinusCircle } from 'lucide-react';
import { toast } from 'sonner';
import NotConnected from '@/components/ui/NotConnected';
import UploadDialog from '@/components/UploadDialog';
import type { UploadPlan } from '@/lib/upload-plan';
import { useAppStore } from '@/store/app-store';
import {
  formatRelativeTime,
  formatFileSize,
  MESSAGE_STATUS_LABELS,
  MESSAGE_STATUS_HINTS,
  type MessageType,
  type MessageDeliveryState,
} from '@remotebridge/shared';
import { Skeleton } from '@/components/ui/Skeleton';
import { logger } from '@/lib/logger';

const ACCEPTED_FILE_TYPES = [
  'image/*',
  'video/*',
  '.doc', '.docx',
  '.xls', '.xlsx',
  '.ppt', '.pptx',
  '.pdf',
  '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz',
  '.md', '.markdown',
].join(',');


export default function MessagesPage() {
  const { connectionStatus, hostOnline, messages, sendMessage, sendFile, markMessagesRead, sessionId, loadMessageHistory } = useAppStore(
    useShallow((s) => ({
      connectionStatus: s.connectionStatus,
      hostOnline: s.hostInfo?.online ?? null,
      messages: s.messages,
      sendMessage: s.sendMessage,
      sendFile: s.sendFile,
      markMessagesRead: s.markMessagesRead,
      sessionId: s.sessionId,
      loadMessageHistory: s.loadMessageHistory,
    })),
  );
  const [inputValue, setInputValue] = useState('');
  const [sendError, setSendError] = useState('');
  const [keyboardInset, setKeyboardInset] = useState(0);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<File[] | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 用户是否停在底部附近：向上翻历史时新消息不应劫持滚动位置 */
  const pinnedToBottomRef = useRef(true);
  /** 上一次渲染时消息数量，用于计算翻历史期间新增的消息数 */
  const prevMessageCountRef = useRef(0);
  /** 翻历史期间到达的新消息数；为 0 时不显示「跳到最新」 */
  const [pendingNewCount, setPendingNewCount] = useState(0);

  // 移动端软键盘：iOS Safari 弹出键盘时只缩小 visualViewport，布局视口不变，
  // 底部输入栏会被键盘遮住。按两者的高度差让消息页收缩到键盘上方；Android
  // 由根布局 viewport 的 interactiveWidget=resizes-content 处理。
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    const updateInset = () => {
      const inset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKeyboardInset(inset > 1 ? Math.round(inset) : 0);
    };
    vv.addEventListener('resize', updateInset);
    vv.addEventListener('scroll', updateInset);
    updateInset();
    return () => {
      vv.removeEventListener('resize', updateInset);
      vv.removeEventListener('scroll', updateInset);
    };
  }, []);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    // 必须先复制 FileList：把 input.value 置空会同步清空 e.target.files，
    // 之后再读 length 会得到 0，导致选择文件后确认框不出现。
    const selected = Array.from(e.target.files ?? []);
    // 清空 input，允许重复选同一文件
    e.target.value = '';
    if (selected.length === 0) return;
    // 先在弹窗里确认保存位置与同名文件策略，再开始发送
    setPendingFiles(selected);
  };

  /**
   * 优先用 File System Access 选择文件：选出的 File 带持久化句柄，
   * 页面刷新后可以自动续传。不支持时退回隐藏 input（无句柄，刷新后需重选）。
   */
  const handlePickFiles = async () => {
    const picker = (window as unknown as {
      showOpenFilePicker?: (options?: {
        multiple?: boolean;
        types?: Array<{ description?: string; accept: Record<string, string[]> }>;
      }) => Promise<Array<{ getFile(): Promise<File> }>>;
    }).showOpenFilePicker;
    if (typeof picker !== 'function') {
      fileInputRef.current?.click();
      return;
    }
    try {
      const handles = await picker.call(window, { multiple: true });
      // 把句柄挂到 File 上：sendFile 据此把句柄持久化，刷新后可自动续传
      const selected = await Promise.all(handles.map(async (handle) => {
        const file = await handle.getFile();
        try {
          Object.defineProperty(file, 'handle', { value: handle, configurable: true });
        } catch {
          // 部分环境 File 不可扩展；没有句柄时退回「刷新后重选文件」的流程
        }
        return file;
      }));
      if (selected.length === 0) return;
      setPendingFiles(selected);
    } catch (err) {
      // AbortError = 用户取消；其它错误（不支持/无权限）退回 input
      if ((err as { name?: string } | null)?.name !== 'AbortError') {
        fileInputRef.current?.click();
      }
    }
  };

  const handleUploadConfirm = async (plan: UploadPlan) => {
    setPendingFiles(null);
    if (plan.skipped.length > 0) {
      toast.info('已跳过同名文件', {
        description: `${plan.skipped.length} 个文件在目标目录中已存在`,
      });
    }
    for (const file of plan.files) {
      try {
        await sendFile(file, {
          targetCategory: plan.targetCategory,
          conflictPolicy: plan.conflictPolicy,
        });
      } catch (err) {
        logger.error('发送文件失败:', err);
      }
    }
  };

  // 记录用户是否停在底部。只看滚动位置，不看消息数量：
  // 之前按「当前是否接近底部」判断，但新消息插入后容器已经变高，
  // 距离底部自然超过阈值，于是每条新消息都把用户从历史里拽回底部。
  const handleScroll = () => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 100;
    pinnedToBottomRef.current = atBottom;
    if (atBottom) setPendingNewCount(0);
  };

  const scrollToLatest = () => {
    const container = scrollContainerRef.current;
    if (container) container.scrollTop = container.scrollHeight;
    pinnedToBottomRef.current = true;
    setPendingNewCount(0);
  };

  // 切换会话时重置滚动跟随与未读提示
  useEffect(() => {
    pinnedToBottomRef.current = true;
    prevMessageCountRef.current = messages.length;
    setPendingNewCount(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // 自动滚动到底部：仅当用户原本就在底部时才跟随新消息；
  // 用户正在翻历史时只累计新消息数，由「跳到最新」按钮提供出口
  useEffect(() => {
    const nextCount = messages.length;
    const grewBy = nextCount - prevMessageCountRef.current;
    prevMessageCountRef.current = nextCount;
    if (pinnedToBottomRef.current) {
      setPendingNewCount(0);
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    } else if (grewBy > 0) {
      setPendingNewCount((count) => count + grewBy);
    }
  }, [messages]);

  // 键盘弹出改变了可视高度：停在底部时保持最新消息与输入栏可见
  useEffect(() => {
    if (keyboardInset <= 0 || !pinnedToBottomRef.current) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [keyboardInset]);

  // 仅在最新消息来自主机时清零未读：用户自己发的消息不会使未读+1，
  // 但若在用户回复期间主机新消息到达，应等用户看到后再清零，避免角标提前消失。
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (last && last.direction === 'host_to_client') markMessagesRead();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  // 加载历史消息（可重试）
  const retryHistory = useCallback(async () => {
    if (!sessionId || connectionStatus !== 'connected') return;
    setIsLoadingHistory(true);
    setHistoryError(false);
    try {
      await loadMessageHistory(sessionId);
    } catch (err) {
      logger.error('加载消息历史失败:', err);
      setHistoryError(true);
    } finally {
      setIsLoadingHistory(false);
    }
  }, [sessionId, connectionStatus, loadMessageHistory]);

  useEffect(() => {
    void retryHistory();
  }, [retryHistory]);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    const content = inputValue.trim();
    if (!content) return;

    const queued = sendMessage(content);
    if (queued === false) {
      // 消息未进入 outbox（无会话或连接不可用）：保留草稿，方便稍后重试
      setSendError('发送失败：当前连接不可用，消息未发送。草稿已保留，可稍后重试。');
      return;
    }
    setSendError('');
    setInputValue('');
    // 自己刚发出的消息应保持可见：无论此前是否在翻历史，发送成功后回到最新消息
    pinnedToBottomRef.current = true;
    setPendingNewCount(0);
  };

  if (connectionStatus !== 'connected' || hostOnline === false) {
    return <NotConnected icon={MessageSquare} description="连接后可与远程主机实时发送消息和传输文件" />;
  }

  return (
    <div
      className="flex flex-col h-full min-h-0"
      style={keyboardInset > 0 ? { height: `calc(100% - ${keyboardInset}px)` } : undefined}
    >
      {/* 聊天标题 */}
      <div className="px-3 py-3 sm:px-6 sm:py-4 border-b border-border">
        <h1 className="text-xl sm:text-2xl font-semibold">消息中心</h1>
        <p className="text-sm text-muted-foreground">与远程主机实时通信</p>
      </div>

      {/* 消息列表：可聚焦，键盘/读屏用户也能滚动查看历史 */}
      <div className="relative flex-1 min-h-0">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="h-full overflow-y-auto overscroll-contain px-3 py-3 sm:px-6 sm:py-4 space-y-4"
          role="log"
          aria-live="polite"
          aria-label="消息列表"
          tabIndex={0}
        >
          {isLoadingHistory && (
            <div role="status" aria-label="正在加载历史消息" className="space-y-4">
              {[0, 1, 2, 3, 4].map((i) => (
                <div key={i} className={`flex ${i % 2 === 0 ? 'justify-start' : 'justify-end'}`}>
                  <div className={`max-w-[70%] px-4 py-3 rounded-2xl ${i % 2 === 0 ? 'rounded-bl-md' : 'rounded-br-md'}`}>
                    <Skeleton className="h-4 w-32 mb-2" />
                    <Skeleton className="h-3 w-16" />
                  </div>
                </div>
              ))}
            </div>
          )}
          {messages.length === 0 && !isLoadingHistory && historyError ? (
            <div className="text-center text-muted-foreground py-12" role="alert">
              <MessageSquare className="w-10 h-10 mx-auto mb-2 text-muted-foreground" aria-hidden="true" />
              <p className="font-medium text-foreground">历史消息加载失败</p>
              <p className="text-sm mt-1">请检查网络连接后重试；历史加载成功前不代表当前没有消息。</p>
              <button
                type="button"
                onClick={() => void retryHistory()}
                className="mt-4 inline-flex min-h-[36px] items-center justify-center rounded-md border border-border bg-secondary px-4 text-sm text-foreground transition-colors hover:bg-secondary/80 pointer-coarse:min-h-[44px]"
              >
                重试加载
              </button>
            </div>
          ) : messages.length === 0 && !isLoadingHistory ? (
            <div className="text-center text-muted-foreground py-12">
              <MessageSquare className="w-10 h-10 mx-auto mb-2 text-muted-foreground" aria-hidden="true" />
              <p>暂无消息</p>
              <p className="text-sm mt-1">发送消息与主机通信</p>
            </div>
          ) : (
            messages.map((msg) => (
              <MessageBubble key={msg.id} message={msg} />
            ))
          )}
          <div ref={messagesEndRef} />
        </div>
        {pendingNewCount > 0 && (
          <button
            type="button"
            onClick={scrollToLatest}
            className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-accent-border/30 bg-surface-raised px-3 py-1.5 text-xs font-medium text-accent-text shadow-md transition-colors hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowDown className="size-3.5" aria-hidden="true" />
            有新消息（{pendingNewCount} 条），跳到最新
          </button>
        )}
      </div>

      {/* 输入框：底部预留 iOS home indicator 安全区 */}
      <div className="px-3 pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom))] sm:px-6 sm:py-4">
        {pendingFiles && (
          <UploadDialog
            files={pendingFiles}
            onCancel={() => setPendingFiles(null)}
            onConfirm={handleUploadConfirm}
          />
        )}
        {/* 隐藏文件 input */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ACCEPTED_FILE_TYPES}
          className="hidden"
          onChange={handleFileSelect}
          aria-label="选择要发送的文件"
        />
        {sendError && (
          <p
            id="message-send-error"
            role="alert"
            className="mb-2 flex items-start gap-1.5 text-sm text-danger-text"
          >
            <XCircle className="mt-0.5 w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{sendError}</span>
          </p>
        )}
        <form onSubmit={handleSend} className="flex gap-2">
          <button
            type="button"
            onClick={() => void handlePickFiles()}
            title="发送文件"
            aria-label="发送文件"
            className="shrink-0 flex items-center justify-center w-12 h-12 bg-card border border-border rounded-lg text-muted-foreground hover:text-accent-text hover:border-accent-border/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring transition-colors"
          >
            <Paperclip className="w-5 h-5" aria-hidden="true" />
          </button>
          <input
            type="text"
            value={inputValue}
            onChange={(e) => {
              setInputValue(e.target.value);
              if (sendError) setSendError('');
            }}
            placeholder="输入消息…"
            aria-label="消息输入"
            aria-invalid={sendError ? true : undefined}
            aria-describedby={sendError ? 'message-send-error' : undefined}
            enterKeyHint="send"
            autoComplete="off"
            className="flex-1 min-w-0 px-4 py-3 bg-card border border-border rounded-lg text-foreground placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-ring focus:border-transparent"
          />
          <button
            type="submit"
            disabled={!inputValue.trim()}
            className="shrink-0 flex items-center gap-1.5 px-4 sm:px-6 py-3 bg-primary hover:bg-primary/90 disabled:bg-secondary disabled:cursor-not-allowed text-primary-foreground font-medium rounded-lg transition-colors"
          >
            <ArrowUp className="w-4 h-4" aria-hidden="true" />
            发送
          </button>
        </form>
      </div>
    </div>
  );
}

// ===== 消息气泡组件 =====
interface MessageBubbleProps {
  message: {
    id: string;
    content: string;
    direction: 'host_to_client' | 'client_to_host';
    type: MessageType;
    timestamp: number;
    uploadId?: string;
    fileName?: string;
    fileSize?: number;
    uploadStatus?: 'uploading' | 'completed' | 'error' | 'skipped' | 'paused';
    /** uploading 内部的阶段：hashing = 校验中，transferring = 已开始传输 */
    uploadPhase?: 'hashing' | 'transferring';
    uploadProgress?: number;
    uploadError?: string;
    savedPath?: string;
    deliveryState?: MessageDeliveryState;
  };
}

// 投递状态文案由 @remotebridge/shared 提供（MESSAGE_STATUS_LABELS/HINTS），
// 与 Desktop 共用同一份词汇；这里只负责映射底层实际回执状态。

function MessageBubble({ message }: MessageBubbleProps) {
  const isMe = message.direction === 'client_to_host';
  const isSystem = message.type === 'system';

  if (isSystem) {
    return (
      <div className="text-center">
        <span className="inline-block px-3 py-1 bg-secondary text-muted-foreground text-sm rounded-full">
          {message.content}
        </span>
      </div>
    );
  }

  if (message.type === 'file') {
    const { fileName, fileSize, uploadStatus, uploadPhase, uploadProgress, uploadError, savedPath } = message;
    return (
      <div className={`flex ${isMe ? 'justify-end' : 'justify-start'}`}>
        <div
          className={`max-w-[75%] px-4 py-3 rounded-2xl ${
            isMe
              ? 'bg-primary/10 border border-primary/30 rounded-br-md'
              : 'bg-secondary rounded-bl-md'
          }`}
        >
          <div className="flex items-start gap-3">
            <File className="w-8 h-8 shrink-0 text-accent-text mt-0.5" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium truncate" title={fileName}>{fileName}</p>
              {fileSize !== undefined && (
                <p className="text-xs text-muted-foreground">{formatFileSize(fileSize)}</p>
              )}
              {uploadStatus === 'uploading' && (
                <div className="mt-2">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground mb-1">
                    <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                    {uploadPhase === 'hashing'
                      ? '校验文件中…'
                      : (uploadProgress ?? 0) >= 99
                        ? `等待主机确认 ${uploadProgress ?? 0}%`
                        : `发送中 ${uploadProgress ?? 0}%`}
                  </div>
                  <div className="h-1 bg-secondary rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-[width] ${
                        uploadPhase === 'hashing' ? 'bg-primary/50 animate-pulse' : 'bg-primary'
                      }`}
                      style={{ width: `${uploadPhase === 'hashing' ? 100 : uploadProgress ?? 0}%` }}
                    />
                  </div>
                </div>
              )}
              {uploadStatus === 'paused' && (
                <div className="mt-2">
                  <div className="flex items-center gap-1.5 text-xs text-warning mb-1">
                    <Loader2 className="w-3 h-3" aria-hidden="true" />
                    等待重连后继续 {uploadProgress ?? 0}%
                  </div>
                  <div className="h-1 bg-secondary rounded-full overflow-hidden">
                    <div
                      className="h-full bg-warning rounded-full transition-[width]"
                      style={{ width: `${uploadProgress ?? 0}%` }}
                    />
                  </div>
                </div>
              )}
              {uploadStatus === 'completed' && (
                <div className="flex items-center gap-1 mt-1 text-xs text-success">
                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>已送达桌面端</span>
                  {savedPath && (
                    <span className="text-muted-foreground truncate max-w-[160px]" title={savedPath}>
                      · {savedPath.split(/[/\\]/).pop()}
                    </span>
                  )}
                </div>
              )}
              {uploadStatus === 'error' && (
                <div className="flex items-center gap-1 mt-1 text-xs text-danger-text">
                  <XCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate" title={uploadError}>
                    发送失败{uploadError ? `：${uploadError}` : ''}
                  </span>
                </div>
              )}
              {uploadStatus === 'skipped' && (
                <div className="flex items-center gap-1 mt-1 text-xs text-muted-foreground">
                  <MinusCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate" title={uploadError}>
                    已跳过{uploadError ? `：${uploadError}` : ''}
                  </span>
                </div>
              )}
            </div>
          </div>
          <p className="text-xs mt-2 text-muted-foreground">
            {formatRelativeTime(message.timestamp)}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={`flex ${isMe ? 'justify-end' : 'justify-start'}`}>
      <div
        className={`max-w-[70%] px-4 py-3 rounded-2xl ${
          isMe
            ? 'bg-primary text-primary-foreground rounded-br-md'
            : 'bg-secondary text-foreground rounded-bl-md'
        }`}
      >
        <p className="text-sm">{message.content}</p>
        {/* isMe 气泡背景是纯色 bg-primary：时间戳与状态若叠加透明度或用浅红色，
            在暗色主色上达不到 AA 对比度；统一用 primary-foreground 实色，
            「发送失败」通过字重和文字本身区分 */}
        <p className={`text-xs mt-1 flex items-center gap-1.5 ${isMe ? 'text-primary-foreground' : 'text-muted-foreground'}`}>
          <span>{formatRelativeTime(message.timestamp)}</span>
          {/* 只在自己发出的消息上显示投递状态；Host 发来的消息没有 outbox 跟踪 */}
          {isMe && message.deliveryState && (
            <span
              className={message.deliveryState === 'failed' ? 'font-semibold' : undefined}
              title={MESSAGE_STATUS_HINTS[message.deliveryState]}
              aria-label={MESSAGE_STATUS_HINTS[message.deliveryState]}
            >
              {MESSAGE_STATUS_LABELS[message.deliveryState]}
            </span>
          )}
        </p>
      </div>
    </div>
  );
}
