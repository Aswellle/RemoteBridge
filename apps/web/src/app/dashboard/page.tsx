'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useShallow } from 'zustand/react/shallow';
import { useEffect } from 'react';
import { motion } from 'framer-motion';
import { Wifi, WifiOff, Loader2, Monitor, MessageSquare, Download, FolderOpen, ShieldCheck, ArrowUp, ArrowDown, Info } from 'lucide-react';
import { useAppStore } from '@/store/app-store';
import { useWebSocket } from '@/hooks/useWebSocket';
import { useHydrated } from '@/hooks/useHydrated';
import { deriveWebConnectionView, formatRelativeTime, MESSAGE_STATUS_HINTS, MESSAGE_STATUS_LABELS } from '@remotebridge/shared';

const statCardVariants = {
  hidden: { opacity: 0, y: 20, scale: 0.95 },
  visible: (i: number) => ({
    opacity: 1,
    y: 0,
    scale: 1,
    transition: {
      delay: i * 0.1,
      duration: 0.4,
      ease: [0.25, 0.46, 0.45, 0.94],
    },
  }),
};

const quickActionVariants = {
  hidden: { opacity: 0, y: 15 },
  visible: (i: number) => ({
    opacity: 1,
    y: 0,
    transition: { delay: 0.4 + i * 0.1, duration: 0.35 },
  }),
};

export default function DashboardPage() {
  const {
    connectionStatus,
    hostInfo,
    messages,
    activeDownloads,
    unreadCount,
    sessionId,
  } = useAppStore(
    useShallow((s) => ({
      connectionStatus: s.connectionStatus,
      hostInfo: s.hostInfo,
      messages: s.messages,
      activeDownloads: s.activeDownloads,
      unreadCount: s.unreadCount,
      sessionId: s.sessionId,
    })),
  );
  const router = useRouter();
  const { connect, disconnect: wsDisconnect } = useWebSocket();
  // sessionId 由 store 从 localStorage 同步恢复，服务端预渲染时为 null；
  // 水合前按无会话渲染，避免首帧与预渲染 HTML 不一致
  const hydrated = useHydrated();

  // 建立 WebSocket 连接
  useEffect(() => {
    if (connectionStatus === 'connected' && sessionId) {
      connect();
    }
  }, [connectionStatus, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // 最近 5 条消息
  const recentMessages = messages.slice(-5);

  // 返回连接页需要先真正结束当前会话（/ 检测到 sessionId 会立即跳回 /dashboard）
  const handleReturnToConnect = () => {
    wsDisconnect();
    useAppStore.getState().disconnect();
    router.push('/');
  };

  const handleRetry = () => {
    // 立即发起重连并把状态切到连接中，避免点击后界面停在「已断开」没有任何反馈；
    // useWebSocket 的 connect() 对进行中的连接是幂等的，重复点击不会建多条连接。
    // 但 WS 仍在线/正在连接时 connect() 不会建连，此时不能把状态置为 connecting。
    const ws = useAppStore.getState().wsInstance;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    useAppStore.getState().setConnectionStatus('connecting');
    connect();
  };

  // 未连接/重连/出错/主机离线时展示明确的状态与恢复入口（此前无论连接中、断线还是出错都渲染无限骨架屏，
  // 用户只能盯着加载占位，既不知道发生了什么也没有可操作的出口）。
  // 状态文案统一由 shared deriveWebConnectionView 提供，与侧栏/文件页等保持一致。
  const view = deriveWebConnectionView({
    connectionStatus,
    sessionId: hydrated ? sessionId : null,
    hostOnline: hydrated ? (hostInfo?.online ?? null) : null,
  });

  if (view.key !== 'connected') {
    const hasSession = hydrated && Boolean(sessionId);
    const showSpinner = hasSession && (view.key === 'connecting' || view.key === 'reconnecting');
    const toneClass =
      view.tone === 'danger'
        ? 'bg-destructive/10 text-danger-text'
        : view.tone === 'warning' || view.tone === 'connecting'
          ? 'bg-warning/10 text-warning'
          : 'bg-secondary text-muted-foreground';

    return (
      <div className="px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <h1 className="text-2xl font-semibold mb-6">连接概览</h1>
        <div className="bg-card rounded-xl border border-border/50 p-6 sm:p-8 max-w-xl">
          <div className="flex items-start gap-4">
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${toneClass}`}>
              {showSpinner ? (
                <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
              ) : (
                <WifiOff className="w-5 h-5" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold text-foreground">{view.title}</h2>
              <p className="text-sm text-muted-foreground mt-1.5">{view.description}</p>
              <div className="mt-5 flex flex-wrap items-center gap-3">
                {hasSession && view.canRetry && (
                  <button
                    type="button"
                    onClick={handleRetry}
                    className="inline-flex items-center gap-1.5 px-4 py-2 bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium rounded-lg transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    重试连接
                  </button>
                )}
                {hasSession ? (
                  <button
                    type="button"
                    onClick={handleReturnToConnect}
                    className="inline-flex items-center px-4 py-2 text-sm font-medium rounded-lg border border-border text-foreground hover:bg-secondary transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    返回连接页
                  </button>
                ) : (
                  <Link
                    href="/"
                    className="inline-flex items-center px-4 py-2 text-sm font-medium rounded-lg border border-border text-foreground hover:bg-secondary transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    前往连接页
                  </Link>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
      <h1 className="text-2xl font-semibold mb-6">连接概览</h1>

      {/* 统计卡片 */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5 mb-8">
        {/* 连接状态 */}
        <motion.div
          className="bg-card rounded-xl p-5 border border-border/50"
          aria-label="连接状态: 已连接"
          custom={0}
          variants={statCardVariants}
          initial="hidden"
          animate="visible"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-sm text-muted-foreground">连接状态</span>
            <div className="w-8 h-8 rounded-lg bg-success/10 flex items-center justify-center">
              <Wifi className="w-4 h-4 text-success" aria-hidden="true" />
            </div>
          </div>
          <p className="text-lg font-semibold text-success">已连接</p>
          <p className="text-xs text-muted-foreground mt-1">WebSocket 活跃</p>
        </motion.div>

        {/* 远程主机 */}
        <motion.div
          className="bg-card rounded-xl p-5 border border-border/50"
          aria-label={`远程主机: ${hostInfo?.name || '未知主机'}`}
          custom={1}
          variants={statCardVariants}
          initial="hidden"
          animate="visible"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-sm text-muted-foreground">远程主机</span>
            <div className="w-8 h-8 rounded-lg bg-accent-surface/10 flex items-center justify-center">
              <Monitor className="w-4 h-4 text-accent-text" aria-hidden="true" />
            </div>
          </div>
          <p className="text-lg font-semibold text-foreground truncate">
            {hostInfo?.name || '未知主机'}
          </p>
          <p className="text-xs text-muted-foreground mt-1 font-mono">
            {hostInfo?.os || '-'}
          </p>
        </motion.div>

        {/* 消息数 */}
        <motion.div
          className="bg-card rounded-xl p-5 border border-border/50"
          aria-label={`消息数: ${messages.length}`}
          custom={2}
          variants={statCardVariants}
          initial="hidden"
          animate="visible"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-sm text-muted-foreground">消息数</span>
            <div className="w-8 h-8 rounded-lg bg-secondary flex items-center justify-center">
              <MessageSquare className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
            </div>
          </div>
          <p className="text-lg font-semibold text-foreground">{messages.length}</p>
          <p className="text-xs text-muted-foreground mt-1">
            {unreadCount > 0 ? `${unreadCount} 条未读` : '全部已读'}
          </p>
        </motion.div>

        {/* 下载数 */}
        <motion.div
          className="bg-card rounded-xl p-5 border border-border/50"
          aria-label={`活跃下载: ${activeDownloads.length}`}
          custom={3}
          variants={statCardVariants}
          initial="hidden"
          animate="visible"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-sm text-muted-foreground">活跃下载</span>
            <div className="w-8 h-8 rounded-lg bg-secondary flex items-center justify-center">
              <Download className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
            </div>
          </div>
          <p className="text-lg font-semibold text-foreground">{activeDownloads.length}</p>
          <p className="text-xs text-muted-foreground mt-1">
            {activeDownloads.filter(d => d.status === 'downloading').length} 个进行中
          </p>
        </motion.div>
      </div>

      {/* 快速操作区 */}
      <div className="mb-8">
        <h2 className="text-lg font-medium text-foreground mb-4">快速操作</h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <motion.div custom={0} variants={quickActionVariants} initial="hidden" animate="visible">
            <Link
              href="/dashboard/files"
              aria-label="浏览文件"
              className="group block bg-card rounded-xl p-5 border border-border/50 hover:border-primary/50 transition-colors"
            >
              <div className="w-10 h-10 rounded-lg bg-accent-surface/10 flex items-center justify-center mb-3 group-hover:bg-accent-surface/20 transition-colors">
                <FolderOpen className="w-5 h-5 text-accent-text" aria-hidden="true" />
              </div>
              <p className="font-medium text-foreground">浏览文件</p>
              <p className="text-sm text-muted-foreground mt-1">查看和下载远程文件</p>
            </Link>
          </motion.div>

          <motion.div custom={1} variants={quickActionVariants} initial="hidden" animate="visible">
            <Link
              href="/dashboard/messages"
              aria-label="发送消息"
              className="group block bg-card rounded-xl p-5 border border-border/50 hover:border-primary/50 transition-colors"
            >
              <div className="w-10 h-10 rounded-lg bg-accent-surface/10 flex items-center justify-center mb-3 group-hover:bg-accent-surface/20 transition-colors">
                <MessageSquare className="w-5 h-5 text-accent-text" aria-hidden="true" />
              </div>
              <p className="font-medium text-foreground">发送消息</p>
              <p className="text-sm text-muted-foreground mt-1">与远程主机实时通信</p>
            </Link>
          </motion.div>

          <motion.div custom={2} variants={quickActionVariants} initial="hidden" animate="visible">
            <Link
              href="/dashboard/security"
              aria-label="安全审计"
              className="group block bg-card rounded-xl p-5 border border-border/50 hover:border-primary/50 transition-colors"
            >
              <div className="w-10 h-10 rounded-lg bg-accent-surface/10 flex items-center justify-center mb-3 group-hover:bg-accent-surface/20 transition-colors">
                <ShieldCheck className="w-5 h-5 text-accent-text" aria-hidden="true" />
              </div>
              <p className="font-medium text-foreground">安全审计</p>
              <p className="text-sm text-muted-foreground mt-1">查看安全事件日志</p>
            </Link>
          </motion.div>
        </div>
      </div>

      {/* 最近活动 */}
      <div>
        <h2 className="text-lg font-medium text-foreground mb-4">最近活动</h2>
        <div className="bg-card rounded-xl border border-border/50 overflow-hidden">
          {recentMessages.length === 0 ? (
            <div className="text-center py-12 text-muted-foreground">
              <MessageSquare className="w-10 h-10 mx-auto mb-3 text-muted-foreground" aria-hidden="true" />
              <p>暂无消息记录</p>
              <p className="text-sm mt-1">消息交互将在这里显示</p>
            </div>
          ) : (
            <ul className="[&>*+*]:border-t [&>*+*]:border-border/50" role="list">
              {recentMessages.map((msg) => {
                const isOutgoing = msg.direction === 'client_to_host';
                const deliveryState = msg.deliveryState;
                const statusLabel = isOutgoing
                  ? (deliveryState ? MESSAGE_STATUS_LABELS[deliveryState] : '已发送')
                  : msg.type === 'system'
                    ? '系统'
                    : '收到';
                const statusHint = isOutgoing && deliveryState ? MESSAGE_STATUS_HINTS[deliveryState] : undefined;
                const isFailed = isOutgoing && deliveryState === 'failed';
                return (
                  <li key={msg.id} className="px-5 py-3.5 flex items-center gap-4 hover:bg-secondary/30 transition-colors">
                    {/* 方向指示 */}
                    <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${
                      isOutgoing
                        ? 'bg-accent-surface/10 text-accent-text'
                        : msg.type === 'system'
                          ? 'bg-warning/10 text-warning'
                          : 'bg-success/10 text-success'
                    }`}>
                      {isOutgoing ? (
                        <ArrowUp className="w-4 h-4" aria-hidden="true" />
                      ) : msg.type === 'system' ? (
                        <Info className="w-4 h-4" aria-hidden="true" />
                      ) : (
                        <ArrowDown className="w-4 h-4" aria-hidden="true" />
                      )}
                    </div>

                    {/* 消息内容 */}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-foreground truncate" title={msg.content}>{msg.content}</p>
                      <p
                        className={`text-xs mt-0.5 ${isFailed ? 'text-danger-text font-medium' : 'text-muted-foreground'}`}
                        title={statusHint}
                      >
                        {statusLabel}
                      </p>
                    </div>

                    {/* 时间 */}
                    <span className="text-xs text-muted-foreground shrink-0 tabular-nums">
                      {formatRelativeTime(msg.timestamp)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
