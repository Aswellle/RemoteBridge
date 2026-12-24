'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion, AnimatePresence } from 'framer-motion';
import { LayoutDashboard, FolderOpen, MessageSquare, ShieldCheck, Settings, Menu, X, Unlink } from 'lucide-react';
import { useAppStore } from '@/store/app-store';
import { useWebSocket } from '@/hooks/useWebSocket';
import { initTheme } from '@/lib/theme';
import { ResumeUploadsPrompt } from '@/components/ResumeUploadsPrompt';
import { GlobalTransferChip, GlobalTransferDialog, SidebarTransferEntry } from '@/components/GlobalTransferCenter';
import { useDialogA11y } from '@/components/ui/Dialog';
import { deriveWebConnectionView } from '@remotebridge/shared';
import { useHydrated } from '@/hooks/useHydrated';

const NAV_ITEMS = [
  { href: '/dashboard', label: '概览', icon: LayoutDashboard, exact: true },
  { href: '/dashboard/files', label: '文件浏览', icon: FolderOpen },
  { href: '/dashboard/messages', label: '消息', icon: MessageSquare },
  { href: '/dashboard/security', label: '安全审计', icon: ShieldCheck },
  { href: '/dashboard/settings', label: '设置', icon: Settings },
];

type ConnectionStatus = ReturnType<typeof useAppStore.getState>['connectionStatus'];

// ===== 侧边栏内容 =====
// 必须是模块级组件：若定义在 DashboardLayout 函数体内，每次渲染都会产生新的
// 组件类型，React 会整棵卸载重建侧边栏，导航项会闪烁并丢失焦点状态。
function SidebarContent({
  pathname,
  connectionStatus,
  sessionId,
  hostName,
  hostOnline,
  unreadCount,
  transferEntry,
  onNavClick,
  onDisconnect,
  onReturnToConnect,
  onClose,
}: {
  pathname: string;
  connectionStatus: ConnectionStatus;
  sessionId: string | null;
  hostName?: string | null;
  hostOnline?: boolean | null;
  unreadCount: number;
  transferEntry?: React.ReactNode;
  onNavClick: () => void;
  onDisconnect: () => void;
  onReturnToConnect: () => void;
  onClose: () => void;
}) {
  const [confirmingReturn, setConfirmingReturn] = useState(false);
  // SSR 预渲染时 sessionId/hostInfo 为空，客户端首帧会从 localStorage 恢复；
  // 使用 hydrated 门控避免服务端/客户端首屏文本不一致导致 hydration mismatch
  const hydrated = useHydrated();

  // 连接状态变化时重置确认步骤（避免重连后还留着确认框）
  useEffect(() => { setConfirmingReturn(false); }, [connectionStatus]);

  const isActive = (item: (typeof NAV_ITEMS)[0]) => {
    if (item.exact) return pathname === item.href;
    return pathname.startsWith(item.href);
  };

  return (
    <>
      {/* Logo */}
      <div className="p-4 border-b border-border flex items-center justify-between">
        <div>
          <p className="text-xl font-bold text-primary font-system">RemoteBridge</p>
          <p className="text-xs text-muted-foreground mt-1">Web Client</p>
        </div>
        {/* Close button - mobile only */}
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭导航菜单"
          className="rounded p-1 text-muted-foreground hover:bg-secondary pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] lg:hidden"
        >
          <X className="w-5 h-5" aria-hidden="true" />
        </button>
      </div>

      {/* 导航（始终可见 —— 不依赖连接状态，重连期间也能正常切换页面）。
          悬停/选中只用颜色与背景的平稳过渡，不做位移和滑动动画 */}
      <nav aria-label="主导航" className="mt-2 flex-1">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = isActive(item);
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavClick}
              aria-current={active ? 'page' : undefined}
              className={`relative flex items-center px-4 py-3 transition-colors duration-150 ${
                active
                  ? 'bg-secondary text-foreground'
                  : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
              }`}
            >
              {/* 活跃指示条（静态标记，切换页面时不播放滑动动画） */}
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute left-0 top-1/2 h-6 w-1 -translate-y-1/2 rounded-r bg-primary"
                />
              )}
              <Icon className="w-5 h-5 mr-3 shrink-0" aria-hidden="true" />
              <span className="text-sm font-medium">{item.label}</span>

              {/* 消息未读数 */}
              {item.href === '/dashboard/messages' && unreadCount > 0 && (
                <span className="ml-auto bg-destructive text-destructive-foreground text-xs font-bold rounded-full min-w-5 h-5 px-1 flex items-center justify-center">
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              )}
            </Link>
          );
        })}
      </nav>

      {transferEntry}

      {/* 底部: 连接状态 + 断开（区分「WS 已连但 Host 离线」「自动重连中」「无会话」，不再一概显示绿色已连接） */}
      <div className="p-4 border-t border-border">
        <div className="mb-3" aria-live="polite">
          {(() => {
            const view = deriveWebConnectionView({
              connectionStatus,
              sessionId: hydrated ? sessionId : null,
              hostOnline: hydrated ? hostOnline : null,
            });
            const dotClass =
              view.tone === 'online'
                ? 'bg-success'
                : view.tone === 'danger'
                  ? 'bg-destructive'
                  : view.tone === 'warning' || view.tone === 'connecting'
                    ? 'bg-warning'
                    : 'bg-muted-foreground';
            return (
              <>
                <div className="flex items-center">
                  <span aria-hidden="true" className={`mr-2 h-2 w-2 shrink-0 rounded-full ${dotClass} ${view.tone === 'connecting' ? 'animate-pulse' : ''}`} />
                  <span className="text-xs font-medium text-foreground">{view.statusLabel}</span>
                </div>
                {hydrated && sessionId && view.key !== 'connected' && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {view.key === 'host_offline' ? '中继在线，等待桌面端上线' : '会话已保留，恢复后自动更新'}
                  </p>
                )}
                {hydrated && hostName && (
                  <p className="mt-1 truncate text-xs text-muted-foreground" title={hostName}>
                    目标：{hostName}
                  </p>
                )}
              </>
            );
          })()}
        </div>

        {connectionStatus === 'connected' && !confirmingReturn && (
          <button
            onClick={onDisconnect}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 bg-destructive/20 hover:bg-destructive/25 text-danger-text text-sm rounded-lg transition-colors pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Unlink className="w-4 h-4" aria-hidden="true" />
            断开连接
          </button>
        )}

        {confirmingReturn ? (
          <div className="space-y-2 mt-2">
            <p className="text-xs text-muted-foreground text-center">断开当前连接并切换设备？</p>
            <div className="flex gap-2">
              <button
                onClick={() => setConfirmingReturn(false)}
                className="flex-1 px-2 py-1.5 text-xs rounded-lg bg-secondary hover:bg-secondary/80 text-foreground transition-colors pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                取消
              </button>
              <button
                onClick={onReturnToConnect}
                className="flex-1 px-2 py-1.5 text-xs rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground transition-colors pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                断开并返回连接页
              </button>
            </div>
          </div>
        ) : (
          <button
            onClick={() => connectionStatus === 'connected' ? setConfirmingReturn(true) : onReturnToConnect()}
            className={`mt-2 w-full px-3 py-2 text-foreground text-sm rounded-lg border border-primary/30 transition-colors pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${
              connectionStatus === 'connected' ? 'bg-primary/10 hover:bg-primary/20' : 'bg-primary/20 hover:bg-primary/30'
            }`}
          >
            返回连接页
          </button>
        )}
      </div>
    </>
  );
}

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { connectionStatus, sessionId, hostName, hostOnline, disconnect, unreadCount } = useAppStore(
    useShallow((s) => ({
      connectionStatus: s.connectionStatus,
      sessionId: s.sessionId,
      hostName: s.hostInfo?.name ?? null,
      hostOnline: s.hostInfo?.online ?? null,
      disconnect: s.disconnect,
      unreadCount: s.unreadCount,
    })),
  );
  const { connect: wsConnect, disconnect: wsDisconnect } = useWebSocket();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const hamburgerRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);

  // 传输中心不再只属于文件页：其他页面也能随时查看进行中的传输。
  // 文件页自带固定侧栏 / 底部摘要条，这里不再重复挂一份入口与对话框。
  const isFilesPage = pathname.startsWith('/dashboard/files');
  // 面板「对哪个路径打开」直接由 pathname 派生：路由一变面板自然关闭，
  // 无需在 effect 里回写状态（也会触发 set-state-in-effect 告警）。
  const [transferOpenAt, setTransferOpenAt] = useState<string | null>(null);
  const transferOpen = transferOpenAt === pathname;
  const transferTriggerRef = useRef<HTMLButtonElement | null>(null);
  const closeTransfer = useCallback(() => setTransferOpenAt(null), []);

  const openTransfer = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      const trigger = event.currentTarget;
      // 入口在移动端抽屉里时会随抽屉一起卸载：关闭面板后焦点要还给汉堡按钮，
      // 否则会落到 body 上，键盘用户得从头 Tab 一遍。
      transferTriggerRef.current = trigger.closest('#mobile-nav-drawer')
        ? hamburgerRef.current
        : trigger;
      // 从移动端抽屉里打开时先收起抽屉，避免两层模态叠在一起
      setSidebarOpen(false);
      setTransferOpenAt(pathname);
    },
    [pathname],
  );

  // 文件页已有固定侧栏与底部摘要条，不再重复挂一份入口
  const transferEntry = isFilesPage ? undefined : <SidebarTransferEntry onOpen={openTransfer} />;

  // 移动端抽屉的键盘可达性：打开时移焦进抽屉、Tab/Shift+Tab 在抽屉内循环、
  // Escape 关闭、关闭后把焦点返还给汉堡按钮。
  useDialogA11y({
    open: sidebarOpen,
    containerRef: drawerRef,
    onClose: () => setSidebarOpen(false),
    returnFocusRef: hamburgerRef,
    focusContainer: true,
  });

  // 抽屉打开时窗口放大到桌面断点：抽屉被 CSS 隐藏但状态仍在，
  // 必须关闭它，否则主内容区会因为 inert 持续不可交互
  useEffect(() => {
    if (!sidebarOpen) return;
    const desktopQuery = window.matchMedia('(min-width: 1024px)');
    const onDesktopChange = (event: MediaQueryListEvent) => {
      if (event.matches) setSidebarOpen(false);
    };
    desktopQuery.addEventListener('change', onDesktopChange);
    return () => desktopQuery.removeEventListener('change', onDesktopChange);
  }, [sidebarOpen]);

  // 应用持久化主题（设置页切换时即时生效，这里保证刷新/直达不丢）
  useEffect(() => {
    initTheme();
  }, []);

  // 进入 dashboard 时若已有会话（含刷新页面后从 localStorage 恢复的会话）则建立 WS 连接
  // sessionId 存在说明已认证（token 在 httpOnly cookie 中，无需 JS 可读，02a-S11）
  useEffect(() => {
    if (sessionId && connectionStatus !== 'connected') {
      useAppStore.getState().setConnectionStatus('connecting');
      wsConnect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const handleDisconnect = () => {
    wsDisconnect();
    disconnect();
    // 断开后留在 dashboard 只剩一屏失效数据 —— 直接回连接页
    router.push('/');
  };

  const handleNavClick = () => {
    // Close sidebar on mobile after nav click
    if (window.innerWidth < 1024) {
      setSidebarOpen(false);
    }
  };

  return (
    <div className="flex h-dvh bg-background text-foreground overflow-hidden">
      {/* 键盘用户首选跳转链接：侧栏有 5+ 个可聚焦项，跳过它直接到主内容 */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-lg focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-lg"
      >
        跳到主要内容
      </a>
      {/* Desktop sidebar */}
      <aside className="hidden lg:flex w-64 bg-card border-r border-border flex-col shrink-0">
        <SidebarContent
          pathname={pathname}
          connectionStatus={connectionStatus}
          sessionId={sessionId}
          hostName={hostName}
          hostOnline={hostOnline}
          unreadCount={unreadCount}
          transferEntry={transferEntry}
          onNavClick={handleNavClick}
          onDisconnect={handleDisconnect}
          onReturnToConnect={handleDisconnect}
          onClose={() => setSidebarOpen(false)}
        />
      </aside>

      {/* Mobile hamburger */}
      <div className="lg:hidden fixed top-0 left-0 z-40 p-3" inert={sidebarOpen}>
        <button
          ref={hamburgerRef}
          onClick={() => setSidebarOpen(true)}
          aria-label="打开导航菜单"
          aria-expanded={sidebarOpen}
          aria-controls="mobile-nav-drawer"
          className="rounded-lg border border-border bg-card p-2 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
        >
          <Menu className="w-5 h-5" aria-hidden="true" />
        </button>
      </div>

      {/* Mobile sidebar overlay */}
      <AnimatePresence>
        {sidebarOpen && (
          <>
            {/* Backdrop */}
            <motion.div
              className="fixed inset-0 z-40 bg-black/60 lg:hidden"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setSidebarOpen(false)}
            />
            {/* Slide-in sidebar */}
            <motion.aside
              id="mobile-nav-drawer"
              ref={drawerRef}
              tabIndex={-1}
              className="fixed inset-y-0 left-0 z-50 w-64 bg-card border-r border-border flex flex-col lg:hidden outline-hidden"
              role="dialog"
              aria-modal="true"
              aria-label="导航菜单"
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', stiffness: 350, damping: 35 }}
            >
              <SidebarContent
                pathname={pathname}
                connectionStatus={connectionStatus}
                sessionId={sessionId}
                hostName={hostName}
                hostOnline={hostOnline}
                unreadCount={unreadCount}
                onNavClick={handleNavClick}
                onDisconnect={handleDisconnect}
                onReturnToConnect={handleDisconnect}
                onClose={() => setSidebarOpen(false)}
              />
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* 主内容区 */}
      <main
        id="main-content"
        tabIndex={-1}
        className="flex-1 min-w-0 overflow-auto pt-14 lg:pt-0 focus:outline-hidden"
        inert={sidebarOpen || transferOpen}
      >
        <ResumeUploadsPrompt />
        {children}
      </main>

      {/* 全局传输入口：非文件页在侧栏 / 顶部提供入口，面板内容与文件页一致。
          文件页已有固定侧栏与底部摘要条，这里不再重复挂一份。 */}
      {!isFilesPage && (
        <>
          <div inert={transferOpen}>
            <GlobalTransferChip onOpen={openTransfer} />
          </div>
          <GlobalTransferDialog
            open={transferOpen}
            onClose={closeTransfer}
            returnFocusRef={transferTriggerRef}
          />
        </>
      )}
    </div>
  );
}
