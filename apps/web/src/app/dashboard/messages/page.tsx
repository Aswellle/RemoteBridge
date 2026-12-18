'use client';

import { useState, useRef, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { MessageSquare, ArrowUp, Paperclip, File, CheckCircle2, XCircle, Loader2, MinusCircle } from 'lucide-react';
import { toast } from 'sonner';
import NotConnected from '@/components/ui/NotConnected';
import UploadDialog from '@/components/UploadDialog';
import type { UploadPlan } from '@/lib/upload-plan';
import { useAppStore } from '@/store/app-store';
import { formatRelativeTime, formatFileSize, type MessageType, type MessageDeliveryState } from '@remotebridge/shared';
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
  const { connectionStatus, messages, sendMessage, sendFile, markMessagesRead, sessionId, loadMessageHistory } = useAppStore(
    useShallow((s) => ({
      connectionStatus: s.connectionStatus,
      messages: s.messages,
      sendMessage: s.sendMessage,
      sendFile: s.sendFile,
      markMessagesRead: s.markMessagesRead,
      sessionId: s.sessionId,
      loadMessageHistory: s.loadMessageHistory,
    })),
  );
  const [inputValue, setInputValue] = useState('');
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<File[] | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 用户是否停在底部附近：向上翻历史时新消息不应劫持滚动位置 */
  const pinnedToBottomRef = useRef(true);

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
    pinnedToBottomRef.current =
      container.scrollHeight - container.scrollTop - container.clientHeight <= 100;
  };

  // 自动滚动到底部：仅当用户原本就在底部时才跟随新消息
  useEffect(() => {
    if (!pinnedToBottomRef.current) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // 仅在最新消息来自主机时清零未读：用户自己发的消息不会使未读+1，
  // 但若在用户回复期间主机新消息到达，应等用户看到后再清零，避免角标提前消失。
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (last && last.direction === 'host_to_client') markMessagesRead();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  // 加载历史消息
  useEffect(() => {
    async function loadHistory() {
      if (!sessionId || connectionStatus !== 'connected') return;
      try {
        setIsLoadingHistory(true);
        await loadMessageHistory(sessionId);
      } catch (err) {
        logger.error('加载消息历史失败:', err);
      } finally {
        setIsLoadingHistory(false);
      }
    }
    loadHistory();
  }, [sessionId, connectionStatus, loadMessageHistory]);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    const content = inputValue.trim();
    if (!content) return;

    sendMessage(content);
    setInputValue('');
  };

  if (connectionStatus !== 'connected') {
    return <NotConnected icon={MessageSquare} description="连接后可与远程主机实时发送消息和传输文件" />;
  }

  return (
    <div className="flex flex-col h-full">
      {/* 聊天标题 */}
      <div className="px-3 py-3 sm:px-6 sm:py-4 border-b border-border">
        <h2 className="text-lg font-semibold">消息中心</h2>
        <p className="text-sm text-muted-foreground">与远程主机实时通信</p>
      </div>

      {/* 消息列表 */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-3 py-3 sm:px-6 sm:py-4 space-y-4"
        role="log"
        aria-live="polite"
        aria-label="消息列表"
      >
        {isLoadingHistory && (
          <div className="space-y-4">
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
        {messages.length === 0 && !isLoadingHistory ? (
          <div className="text-center text-muted-foreground py-12">
            <MessageSquare className="w-10 h-10 mx-auto mb-2 text-muted-foreground" />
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

      {/* 输入框 */}
      <div className="px-3 py-3 sm:px-6 sm:py-4">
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
        <form onSubmit={handleSend} className="flex gap-2">
          <button
            type="button"
            onClick={() => void handlePickFiles()}
            title="发送文件"
            className="shrink-0 flex items-center justify-center w-12 h-12 bg-card border border-border rounded-lg text-muted-foreground hover:text-primary hover:border-primary/50 transition-colors"
          >
            <Paperclip className="w-5 h-5" />
          </button>
          <input
            type="text"
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            placeholder="输入消息…"
            aria-label="消息输入"
            className="flex-1 px-4 py-3 bg-card border border-border rounded-lg text-foreground placeholder-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-ring focus:border-transparent"
          />
          <button
            type="submit"
            disabled={!inputValue.trim()}
            className="shrink-0 flex items-center gap-1.5 px-4 sm:px-6 py-3 bg-primary hover:bg-primary/90 disabled:bg-secondary disabled:cursor-not-allowed text-white font-medium rounded-lg transition-colors"
          >
            <ArrowUp className="w-4 h-4" />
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
    uploadProgress?: number;
    uploadError?: string;
    savedPath?: string;
    deliveryState?: MessageDeliveryState;
  };
}

// 投递状态文案：区分「服务端已收下」与「对端已收到」，
// 前者断线也不会丢（可重发），后者才是真正的送达
const DELIVERY_STATE_LABELS: Record<MessageDeliveryState, string> = {
  queued: '待发送',
  accepted: '已保存',
  delivered: '已送达',
  read: '已读',
  failed: '发送失败',
};

const DELIVERY_STATE_HINTS: Record<MessageDeliveryState, string> = {
  queued: '尚未确认服务端已保存，重连后会自动重发',
  accepted: '服务端已保存，对端上线后可拉取',
  delivered: '对端已收到并保存在本地',
  read: '对端已读',
  failed: '多次重发失败，请检查连接后重试',
};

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
    const { fileName, fileSize, uploadStatus, uploadProgress, uploadError, savedPath } = message;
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
            <File className="w-8 h-8 shrink-0 text-primary mt-0.5" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium truncate">{fileName}</p>
              {fileSize !== undefined && (
                <p className="text-xs text-muted-foreground">{formatFileSize(fileSize)}</p>
              )}
              {uploadStatus === 'uploading' && (
                <div className="mt-2">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground mb-1">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    发送中 {uploadProgress ?? 0}%
                  </div>
                  <div className="h-1 bg-secondary rounded-full overflow-hidden">
                    <div
                      className="h-full bg-primary rounded-full transition-[width]"
                      style={{ width: `${uploadProgress ?? 0}%` }}
                    />
                  </div>
                </div>
              )}
              {uploadStatus === 'paused' && (
                <div className="mt-2">
                  <div className="flex items-center gap-1.5 text-xs text-amber-600 mb-1">
                    <Loader2 className="w-3 h-3" />
                    等待重连后继续 {uploadProgress ?? 0}%
                  </div>
                  <div className="h-1 bg-secondary rounded-full overflow-hidden">
                    <div
                      className="h-full bg-amber-500 rounded-full transition-[width]"
                      style={{ width: `${uploadProgress ?? 0}%` }}
                    />
                  </div>
                </div>
              )}
              {uploadStatus === 'completed' && (
                <div className="flex items-center gap-1 mt-1 text-xs text-green-500">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>已送达桌面端</span>
                  {savedPath && (
                    <span className="text-muted-foreground truncate max-w-[160px]" title={savedPath}>
                      · {savedPath.split(/[/\\]/).pop()}
                    </span>
                  )}
                </div>
              )}
              {uploadStatus === 'error' && (
                <div className="flex items-center gap-1 mt-1 text-xs text-destructive">
                  <XCircle className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate" title={uploadError}>
                    发送失败{uploadError ? `：${uploadError}` : ''}
                  </span>
                </div>
              )}
              {uploadStatus === 'skipped' && (
                <div className="flex items-center gap-1 mt-1 text-xs text-muted-foreground">
                  <MinusCircle className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate" title={uploadError}>
                    已跳过{uploadError ? `：${uploadError}` : ''}
                  </span>
                </div>
              )}
            </div>
          </div>
          <p className={`text-xs mt-2 ${isMe ? 'text-muted-foreground' : 'text-muted-foreground'}`}>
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
            ? 'bg-primary text-white rounded-br-md'
            : 'bg-secondary text-foreground rounded-bl-md'
        }`}
      >
        <p className="text-sm">{message.content}</p>
        {/* isMe 气泡背景是纯色 bg-primary，正文靠外层 text-white 撑出对比度——
            时间戳之前用 text-primary/70（primary 色叠加透明度）盖在同色背景上，
            几乎不可读；改成 text-white/70，和正文同一套白字配色，仅降低透明度
            做层级区分 */}
        <p className={`text-xs mt-1 flex items-center gap-1.5 ${isMe ? 'text-white/70' : 'text-muted-foreground'}`}>
          <span>{formatRelativeTime(message.timestamp)}</span>
          {/* 只在自己发出的消息上显示投递状态；Host 发来的消息没有 outbox 跟踪 */}
          {isMe && message.deliveryState && (
            <span
              className={message.deliveryState === 'failed' ? 'text-red-200' : undefined}
              title={DELIVERY_STATE_HINTS[message.deliveryState]}
              aria-label={DELIVERY_STATE_HINTS[message.deliveryState]}
            >
              {DELIVERY_STATE_LABELS[message.deliveryState]}
            </span>
          )}
        </p>
      </div>
    </div>
  );
}
