// @vitest-environment happy-dom
/**
 * 连接状态分层展示测试（指南 H：区分会话不存在、重连中、连接出错、主机离线）。
 * - 已有会话断线重连时不引导「前往连接」死循环，保留会话并提供立即重试与换码入口；
 * - 无会话时才显示「前往连接」；
 * - 侧栏底部状态在 WS 在线但主机离线时显示「主机离线」而非绿色「已连接」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  wsDisconnect: vi.fn(),
  disconnectSession: vi.fn(),
  routerPush: vi.fn(),
  setConnectionStatus: vi.fn(),
  pathname: '/dashboard/files',
  state: {
    setConnectionStatus: vi.fn(),
    disconnect: vi.fn(),
    connectionStatus: 'disconnected' as 'disconnected' | 'connecting' | 'connected' | 'error',
    sessionId: 's-1' as string | null,
    hostInfo: { name: 'Office-PC', online: true } as { name: string; online: boolean } | null,
    unreadCount: 0,
    activeDownloads: [] as Array<{ status: string }>,
    messages: [] as Array<{ id: string }>,
    wsInstance: null as { readyState: number } | null,
  },
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ push: mocks.routerPush, replace: vi.fn() }),
}));
vi.mock('framer-motion', async () => {
  const React = await import('react');
  const cache = new Map<PropertyKey, unknown>();
  const motion = new Proxy({}, {
    get: (_t, tag) => {
      if (!cache.has(tag)) {
        cache.set(tag, function Motion({ children, initial: _i, animate: _a, exit: _e, transition: _tr, ...rest }: Record<string, unknown>) {
          return React.createElement(tag as string, rest, children as ReactNode);
        });
      }
      return cache.get(tag);
    },
  });
  return { motion, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});
vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connect: mocks.connect, disconnect: mocks.wsDisconnect, send: vi.fn() }),
}));
vi.mock('@/store/app-store', () => {
  const useAppStore = (selector?: (s: unknown) => unknown) => selector ? selector(mocks.state) : mocks.state;
  useAppStore.getState = () => ({
    ...mocks.state,
    setConnectionStatus: mocks.setConnectionStatus,
    disconnect: mocks.disconnectSession,
  });
  return { useAppStore };
});
vi.mock('@/lib/theme', () => ({ initTheme: vi.fn() }));
vi.mock('@/components/ResumeUploadsPrompt', () => ({ ResumeUploadsPrompt: () => null }));
vi.mock('@/components/GlobalTransferCenter', () => ({
  GlobalTransferChip: () => null,
  GlobalTransferDialog: () => null,
  SidebarTransferEntry: () => null,
}));

import NotConnected from '@/components/ui/NotConnected';
import DashboardLayout from '@/app/dashboard/layout';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function render(node: ReactNode): Promise<HTMLElement> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
  return host;
}

describe('Web 连接状态分层与透明度', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.setConnectionStatus = mocks.setConnectionStatus;
    mocks.state.disconnect = mocks.disconnectSession;
    mocks.state.connectionStatus = 'disconnected';
    mocks.state.sessionId = 's-1';
    mocks.state.hostInfo = { name: 'Office-PC', online: true };
    mocks.state.wsInstance = null;
  });

  afterEach(async () => {
    if (root) {
      flushSync(() => root!.unmount());
      root = null;
    }
    host?.remove();
    host = null;
  });

  it('有会话且断线重连时不把用户踢回连接页死循环，提供立即重试并保留会话说明', async () => {
    const container = await render(<NotConnected />);
    expect(container.textContent).not.toContain('前往连接');
    expect(container.textContent).toContain('无需重新输入连接码');
    // 「重新输入连接码」必须是结束会话的动作而不是指向 / 的链接（/ 会因 sessionId 立刻弹回）
    const reenter = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('重新输入连接码'))!;
    expect(reenter).toBeTruthy();
    await act(async () => { reenter.click(); });
    expect(mocks.wsDisconnect).toHaveBeenCalledTimes(1);
    expect(mocks.disconnectSession).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledWith('/');

    const retry = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('立即重试连接'))!;
    expect(retry).toBeTruthy();
    await act(async () => { retry.click(); });
    expect(mocks.setConnectionStatus).toHaveBeenCalledWith('connecting');
    expect(mocks.connect).toHaveBeenCalledTimes(1);
  });

  it('无会话时保留前往连接引导，不显示重试按钮', async () => {
    mocks.state.sessionId = null;
    mocks.state.hostInfo = null;
    const container = await render(<NotConnected />);
    expect(container.textContent).toContain('前往连接');
    expect(container.textContent).not.toContain('立即重试连接');
  });

  it('主机离线态不显示立即重试连接按钮，不会把连接状态卡在 connecting', async () => {
    mocks.state.connectionStatus = 'connected';
    mocks.state.hostInfo = { name: 'Office-PC', online: false };
    const container = await render(<NotConnected />);
    expect(container.textContent).toContain('远程主机暂时离线');
    expect(container.textContent).not.toContain('立即重试连接');
    expect(mocks.setConnectionStatus).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('WS 仍在线时点击立即重试连接不会把连接状态切成 connecting', async () => {
    mocks.state.connectionStatus = 'error';
    mocks.state.wsInstance = { readyState: WebSocket.OPEN };
    const container = await render(<NotConnected />);
    const retry = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('立即重试连接'))!;
    expect(retry).toBeTruthy();
    await act(async () => { retry.click(); });
    expect(mocks.setConnectionStatus).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('侧栏区分「主机离线」（WS 在线但 hostInfo.online=false）与「重连中」', async () => {
    mocks.state.connectionStatus = 'connected';
    mocks.state.hostInfo = { name: 'Office-PC', online: false };
    const container = await render(<DashboardLayout><div>child</div></DashboardLayout>);
    expect(container.querySelector('nav[aria-label="主导航"]')).not.toBeNull();
    expect(container.textContent).toContain('主机离线');
    expect(container.textContent).not.toContain('中继在线，等待桌面端上线 已连接');

    mocks.state.hostInfo = { name: 'Office-PC', online: true };
    mocks.state.connectionStatus = 'disconnected';
    await act(async () => {
      root!.render(<DashboardLayout><div>child</div></DashboardLayout>);
    });
    expect(container.textContent).toContain('重连中');
    expect(container.textContent).toContain('会话已保留，恢复后自动更新');
  });

  it('侧栏断开连接先确认并说明后果，取消不结束会话，确认后才断开', async () => {
    mocks.state.connectionStatus = 'connected';
    const container = await render(<DashboardLayout><div>child</div></DashboardLayout>);

    const buttons = () => Array.from(container.querySelectorAll('button'));
    const disconnect = buttons().find((b) => b.textContent?.trim() === '断开连接')!;
    expect(disconnect).toBeTruthy();
    // 已连接时只保留一个离开入口，不再并列一个无确认的同义按钮
    expect(buttons().filter((b) => b.textContent?.includes('返回连接页'))).toHaveLength(0);

    await act(async () => {
      disconnect.click();
    });
    // 未确认前不得结束会话
    expect(mocks.wsDisconnect).not.toHaveBeenCalled();
    expect(mocks.disconnectSession).not.toHaveBeenCalled();
    expect(container.textContent).toContain('断开当前连接？');
    expect(container.textContent).toContain('需要重新输入桌面端生成的连接码才能再次连接');

    // 危险操作的初始焦点落在取消上，回车不会误确认
    const cancel = buttons().find((b) => b.textContent?.trim() === '取消')!;
    expect(document.activeElement).toBe(cancel);

    await act(async () => {
      cancel.click();
    });
    expect(container.textContent).not.toContain('断开当前连接？');
    expect(document.activeElement).toBe(disconnect);

    await act(async () => {
      disconnect.click();
    });
    const confirm = buttons().find((b) => b.textContent?.trim() === '断开并返回连接页')!;
    await act(async () => {
      confirm.click();
    });
    expect(mocks.wsDisconnect).toHaveBeenCalledTimes(1);
    expect(mocks.disconnectSession).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledWith('/');
  });
});
