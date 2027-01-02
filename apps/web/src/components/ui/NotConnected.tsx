'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { WifiOff, RefreshCw, Loader2, AlertTriangle, MonitorOff, type LucideIcon } from 'lucide-react';
import { deriveWebConnectionView } from '@remotebridge/shared';
import { useAppStore } from '@/store/app-store';
import { useHydrated } from '@/hooks/useHydrated';
import { useWebSocket } from '@/hooks/useWebSocket';

interface NotConnectedProps {
  icon?: LucideIcon;
  title?: string;
  description?: string;
}

/**
 * 连接不可用状态面板（按真实状态分层，不再把所有非 connected 状态合并成「前往连接」）。
 *
 * 设计依据：指南 H（System States）——
 * - 已有会话时断线/连接中：显示自动重连与「立即重试」，明确会话已保留、无需重输连接码；
 *   绝不把用户引导到 `/`（`/` 检测到 sessionId 会立刻弹回 `/dashboard`，形成死循环）。
 * - 只有真正没有会话（或用户主动断开清除会话）时，才提供「前往连接」入口。
 */
export default function NotConnected({
  icon: Icon = WifiOff,
  title,
  description,
}: NotConnectedProps) {
  const connectionStatus = useAppStore((s) => s.connectionStatus);
  const sessionId = useAppStore((s) => s.sessionId);
  const hostInfo = useAppStore((s) => s.hostInfo);
  const setConnectionStatus = useAppStore((s) => s.setConnectionStatus);
  const router = useRouter();
  const { connect, disconnect: wsDisconnect } = useWebSocket();
  // SSR 预渲染 HTML 没有 localStorage 会话；首帧 hydrate 必须与 SSR 渲染同一个分支，
  // 否则触发 hydration mismatch 导致 React 卸载重建整棵页面树（首屏卡顿并打断列表请求）
  const hydrated = useHydrated();

  const view = deriveWebConnectionView({
    connectionStatus: hydrated ? connectionStatus : 'disconnected',
    sessionId: hydrated ? sessionId : null,
    hostOnline: hydrated ? hostInfo?.online : null,
  });

  // 无会话：保留原有引导外观与文案（兼容既有测试与首次使用心智）
  if (view.key === 'no_session') {
    return (
      <div className="flex h-full items-center justify-center p-6 sm:p-8">
        <div className="max-w-xs text-center">
          <div
            className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-muted/50"
            aria-hidden="true"
          >
            <Icon className="h-8 w-8 text-muted-foreground" />
          </div>
          <p className="mb-2 text-base font-semibold text-foreground">{title || '未连接到远程主机'}</p>
          <p className="mb-6 text-sm leading-relaxed text-muted-foreground">
            {description || '请先在连接页面输入连接码，建立与远程主机的连接'}
          </p>
          <Link
            href="/"
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            前往连接
          </Link>
        </div>
      </div>
    );
  }

  const isConnecting = view.key === 'connecting';
  const isOfflineHost = view.key === 'host_offline';
  const StatusIcon = isConnecting ? Loader2 : isOfflineHost ? MonitorOff : view.key === 'error' ? AlertTriangle : WifiOff;

  // 「重新输入连接码」必须真正结束当前会话：/ 检测到 sessionId 会立刻跳回 /dashboard，
  // 只做路由跳转会形成死循环；断开 WS 并清除本地会话后再跳转。
  const handleReenterPin = () => {
    wsDisconnect();
    useAppStore.getState().disconnect();
    router.push('/');
  };

  const handleRetry = () => {
    const ws = useAppStore.getState().wsInstance;
    // WS 仍在线/正在连接时 connect() 是幂等 no-op：此时把状态置为 connecting
    // 不会有任何事件再把它改回 connected（例如主机离线态点击重试会永久卡住）。
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    setConnectionStatus('connecting');
    connect();
  };

  return (
    <div className="flex h-full items-center justify-center p-6 sm:p-8">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 text-left">
        <div className="flex items-start gap-4">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${
              view.tone === 'danger'
                ? 'bg-destructive/10 text-danger-text'
                : isConnecting
                  ? 'bg-accent-surface/10 text-accent-text'
                  : 'bg-warning/10 text-warning'
            }`}
            aria-hidden="true"
          >
            <StatusIcon className={`h-5 w-5 ${isConnecting ? 'animate-spin' : ''}`} />
          </div>
          <div className="min-w-0 flex-1">
            {/* 实时区域只包状态文案：扩到按钮上会把按钮名称当成状态一起播报，
                重新连接时还会重复念一遍操作入口 */}
            <div role="status" aria-live="polite">
              <p className="text-base font-semibold text-foreground">{view.title}</p>
              {hostInfo?.name && (
                <p className="mt-0.5 text-xs text-muted-foreground">目标主机：{hostInfo.name}</p>
              )}
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{view.description}</p>
              <p className="mt-2 text-xs text-muted-foreground">
                会话仍然保留，恢复后本页会自动更新，无需重新输入连接码。
              </p>
            </div>

            <div className="mt-5 flex flex-wrap items-center gap-2">
              {view.canRetry && (
                <button
                  type="button"
                  onClick={handleRetry}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-accent-solid px-4 text-sm font-medium text-primary-foreground transition-colors hover:brightness-110 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  立即重试连接
                </button>
              )}
              {isConnecting && (
                <span className="inline-flex min-h-[44px] items-center text-xs text-muted-foreground">
                  自动重连进行中…
                </span>
              )}
              <button
                type="button"
                onClick={handleReenterPin}
                className="inline-flex min-h-[44px] items-center rounded-lg border border-border px-4 text-sm font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                重新输入连接码
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
