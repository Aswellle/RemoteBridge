'use client';

import { useState, useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion, AnimatePresence } from 'framer-motion';
import { LayoutDashboard, FolderOpen, MessageSquare, ShieldCheck, Settings, Menu, X, Unlink } from 'lucide-react';
import { useAppStore } from '@/store/app-store';
import { useWebSocket } from '@/hooks/useWebSocket';
import { initTheme } from '@/lib/theme';
import { ResumeUploadsPrompt } from '@/components/ResumeUploadsPrompt';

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
// 组件类型，React 会整棵卸载重建侧边栏 —— framer-motion 的 layoutId 指示条
// 因此丢失上一位置，切换标签时动画总是从顶部飘下来。
// indicatorId 区分桌面/移动两个实例，避免 layoutId 冲突。
function SidebarContent({
  indicatorId,
  pathname,
  connectionStatus,
  unreadCount,
  onNavClick,
  onDisconnect,
  onReturnToConnect,
  onClose,
}: {
  indicatorId: string;
  pathname: string;
  connectionStatus: ConnectionStatus;
  unreadCount: number;
  onNavClick: () => void;
  onDisconnect: () => void;
  onReturnToConnect: () => void;
  onClose: () => void;
}) {
  const [confirmingReturn, setConfirmingReturn] = useState(false);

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
          <h1 className="text-xl font-bold text-primary font-system">RemoteBridge</h1>
          <p className="text-xs text-muted-foreground mt-1">Web Client</p>
        </div>
        {/* Close button - mobile only */}
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭导航菜单"
          className="lg:hidden p-1 rounded hover:bg-secondary text-muted-foreground"
        >
          <X className="w-5 h-5" aria-hidden="true" />
        </button>
      </div>

      {/* 导航（始终可见 —— 不依赖连接状态，重连期间也能正常切换页面） */}
      <nav className="flex-1 mt-2" role="navigation">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          return (
            <motion.div
              key={item.href}
              whileHover={{ x: 4 }}
              transition={{ type: 'spring', stiffness: 400, damping: 25 }}
            >
              <Link
                href={item.href}
                onClick={onNavClick}
                aria-current={isActive(item) ? 'page' : undefined}
                className={`relative flex items-center px-4 py-3 transition-colors ${
                  isActive(item)
                    ? 'bg-secondary text-foreground'
                    : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
                }`}
              >
                {/* 活跃指示条 */}
                {isActive(item) && (
                  <motion.div
                    className="absolute left-0 top-1/2 -translate-y-1/2 w-1 h-6 bg-primary rounded-r"
                    layoutId={indicatorId}
                    transition={{ type: 'spring', stiffness: 350, damping: 30 }}
                  />
                )}
                <Icon className="w-5 h-5 mr-3 shrink-0" />
                <span className="text-sm font-medium">{item.label}</span>

                {/* 消息未读数 */}
                {item.href === '/dashboard/messages' && unreadCount > 0 && (
                  <span className="ml-auto bg-red-500 text-white text-xs font-bold rounded-full w-5 h-5 flex items-center justify-center">
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </span>
                )}
              </Link>
            </motion.div>
          );
        })}
      </nav>

      {/* 底部: 连接状态 + 断开 */}
      <div className="p-4 border-t border-border">
        <div className="flex items-center mb-3" aria-live="polite">
          <div
            className={`w-2 h-2 rounded-full mr-2 ${
              connectionStatus === 'connected'
                ? 'bg-green-500 animate-pulse'
                : connectionStatus === 'connecting'
                ? 'bg-yellow-500 animate-pulse'
                : connectionStatus === 'error'
                ? 'bg-red-500'
                : 'bg-muted-foreground'
            }`}
          />
          <span className="text-xs text-muted-foreground">
            {connectionStatus === 'connected'
              ? '已连接'
              : connectionStatus === 'connecting'
              ? '连接中...'
              : connectionStatus === 'error'
              ? '连接错误'
              : '未连接'}
          </span>
        </div>

        {connectionStatus === 'connected' && !confirmingReturn && (
          <button
            onClick={onDisconnect}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 bg-destructive/20 hover:bg-destructive/40 text-destructive text-sm rounded-lg transition-colors"
          >
            <Unlink className="w-4 h-4" />
            断开连接
          </button>
        )}

        {confirmingReturn ? (
          <div className="space-y-2 mt-2">
            <p className="text-xs text-muted-foreground text-center">断开当前连接并切换设备？</p>
            <div className="flex gap-2">
              <button
                onClick={() => setConfirmingReturn(false)}
                className="flex-1 px-2 py-1.5 text-xs rounded-lg bg-secondary hover:bg-secondary/80 text-foreground transition-colors"
              >
                取消
              </button>
              <button
                onClick={onReturnToConnect}
                className="flex-1 px-2 py-1.5 text-xs rounded-lg bg-primary hover:bg-primary/90 text-white transition-colors"
              >
                断开并返回连接页
              </button>
            </div>
          </div>
        ) : (
          <button
            onClick={() => connectionStatus === 'connected' ? setConfirmingReturn(true) : onReturnToConnect()}
            className={`mt-2 w-full px-3 py-2 text-foreground text-sm rounded-lg border border-primary/30 transition-colors ${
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
  const { connectionStatus, sessionId, disconnect, unreadCount } = useAppStore(
    useShallow((s) => ({
      connectionStatus: s.connectionStatus,
      sessionId: s.sessionId,
      disconnect: s.disconnect,
      unreadCount: s.unreadCount,
    })),
  );
  const { connect: wsConnect, disconnect: wsDisconnect } = useWebSocket();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const hamburgerRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);

  // 移动端抽屉的键盘可达性：打开时移焦进抽屉、Tab/Shift+Tab 在抽屉内循环、
  // Escape 关闭、关闭后把焦点返还给汉堡按钮。焦点元素每次按键时重新查询，
  // 以覆盖动态出现/消失或禁用的控件。
  useEffect(() => {
    if (!sidebarOpen) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    drawerRef.current?.focus();

    const getFocusableElements = () =>
      Array.from(
        drawerRef.current?.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((el) => !el.hasAttribute('disabled') && el.offsetParent !== null);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setSidebarOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;

      const items = getFocusableElements();
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const activeIsItem =
        active !== null &&
        active !== drawerRef.current &&
        !!drawerRef.current?.contains(active);

      if (!activeIsItem) {
        // 焦点还在抽屉容器上或意外落到背景：Tab 进首项，Shift+Tab 进末项
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      (previouslyFocused ?? hamburgerRef.current)?.focus?.();
    };
  }, [sidebarOpen]);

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
      {/* Desktop sidebar */}
      <aside className="hidden lg:flex w-64 bg-card border-r border-border flex-col shrink-0">
        <SidebarContent
          indicatorId="sidebar-indicator-desktop"
          pathname={pathname}
          connectionStatus={connectionStatus}
          unreadCount={unreadCount}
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
          className="p-2 rounded-lg bg-card border border-border text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors"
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
                indicatorId="sidebar-indicator-mobile"
                pathname={pathname}
                connectionStatus={connectionStatus}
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
      <main className="flex-1 min-w-0 overflow-auto pt-14 lg:pt-0" inert={sidebarOpen}>
        <ResumeUploadsPrompt />
        {children}
      </main>
    </div>
  );
}
