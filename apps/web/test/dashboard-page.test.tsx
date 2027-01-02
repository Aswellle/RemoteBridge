// @vitest-environment happy-dom
/**
 * 连接概览页未连接状态测试。
 *
 * 覆盖：连接中 / 已断开 / 出错 / 无会话 分别展示明确标题、说明与恢复入口，
 * 而不再长期停留在骨架屏；「重试连接」会把状态切到连接中并触发重连。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';

const mocks = vi.hoisted(() => {
  const connect = vi.fn();
  const wsDisconnect = vi.fn();
  const disconnectSession = vi.fn();
  const routerPush = vi.fn();
  const setConnectionStatus = vi.fn();
  const state = {
    connectionStatus: 'disconnected' as 'disconnected' | 'connecting' | 'connected' | 'error',
    hostInfo: null as { name?: string; os?: string; online?: boolean } | null,
    messages: [] as Array<{
      id: string;
      type: string;
      content: string;
      direction: string;
      timestamp: number;
      deliveryState?: 'queued' | 'accepted' | 'delivered' | 'read' | 'failed';
    }>,
    activeDownloads: [] as Array<{ status: string }>,
    unreadCount: 0,
    sessionId: null as string | null,
    setConnectionStatus,
    connect,
  };
  return { connect, wsDisconnect, disconnectSession, routerPush, setConnectionStatus, state };
});

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.routerPush, replace: vi.fn() }),
}));

vi.mock('framer-motion', async () => {
  const React = await import('react');
  const componentCache = new Map<PropertyKey, unknown>();
  const motion = new Proxy(
    {},
    {
      get: (_target, tag) => {
        if (!componentCache.has(tag)) {
          componentCache.set(tag, function MotionElement({
            children,
            initial: _initial,
            animate: _animate,
            transition: _transition,
            whileHover: _whileHover,
            variants: _variants,
            custom: _custom,
            ...rest
          }: { children?: ReactNode } & Record<string, unknown>) {
            return React.createElement(tag as string, rest, children);
          });
        }
        return componentCache.get(tag);
      },
    },
  );
  return { motion };
});

vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connect: mocks.connect, disconnect: mocks.wsDisconnect, send: vi.fn() }),
}));

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state);
  useAppStore.getState = () => ({ ...mocks.state, disconnect: mocks.disconnectSession });
  return { useAppStore };
});

import DashboardPage from '@/app/dashboard/page';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

async function renderPage(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  await act(async () => {
    root.render(<DashboardPage />);
  });
  return container;
}

function unmountAll(): void {
  for (const root of roots.splice(0)) {
    flushSync(() => root.unmount());
  }
  for (const container of containers.splice(0)) container.remove();
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
}

describe('DashboardPage 未连接状态', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.connectionStatus = 'disconnected';
    mocks.state.sessionId = null;
    mocks.state.hostInfo = null;
    mocks.state.messages = [];
    mocks.state.activeDownloads = [];
    mocks.state.unreadCount = 0;
  });

  afterEach(() => {
    unmountAll();
  });

  it('无会话时给出引导和前往连接页入口，而不是骨架屏', async () => {
    const container = await renderPage();
    expect(container.querySelector('h1')?.textContent).toBe('连接概览');
    expect(container.textContent).toContain('未连接到远程主机');
    expect(container.textContent).toContain('8 位连接码');
    const link = Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.includes('前往连接页'));
    expect(link?.getAttribute('href')).toBe('/');
    expect(findButton(container, '重试连接')).toBeUndefined();
    expect(container.querySelector('.animate-pulse')).toBeNull();
  });

  it('正在连接时展示进行中状态且不提供重试', async () => {
    mocks.state.connectionStatus = 'connecting';
    mocks.state.sessionId = 'session-1';
    const container = await renderPage();
    expect(container.textContent).toContain('正在连接中继服务器…');
    expect(findButton(container, '重试连接')).toBeUndefined();
    const back = findButton(container, '返回连接页');
    expect(back).toBeTruthy();
    expect(container.querySelector('a[href="/"]')).toBeNull();
    // 返回连接页需先结束会话，避免 / 因 sessionId 立刻跳回 /dashboard
    await act(async () => { back!.click(); });
    expect(mocks.wsDisconnect).toHaveBeenCalledTimes(1);
    expect(mocks.disconnectSession).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledWith('/');
  });

  it('断线时展示自动重连说明，重试按钮会先切到连接中再触发重连', async () => {
    mocks.state.connectionStatus = 'disconnected';
    mocks.state.sessionId = 'session-1';
    const container = await renderPage();
    expect(container.textContent).toContain('连接暂时中断，正在自动重连…');

    const retry = findButton(container, '重试连接');
    expect(retry).toBeTruthy();
    await act(async () => {
      retry!.click();
    });
    expect(mocks.setConnectionStatus).toHaveBeenCalledWith('connecting');
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.setConnectionStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.connect.mock.invocationCallOrder[0],
    );
  });

  it('连接出错时说明原因并提供重试与返回连接页', async () => {
    mocks.state.connectionStatus = 'error';
    mocks.state.sessionId = 'session-1';
    const container = await renderPage();
    expect(container.textContent).toContain('暂时无法连接到中继服务器');
    expect(container.textContent).toContain('中继服务器');
    expect(findButton(container, '重试连接')).toBeTruthy();

    await act(async () => {
      findButton(container, '重试连接')!.click();
    });
    expect(mocks.connect).toHaveBeenCalledTimes(1);
  });

  it('主机离线（WS 在线但 hostInfo.online=false）时展示离线说明且不提供重试', async () => {
    mocks.state.connectionStatus = 'connected';
    mocks.state.sessionId = 'session-1';
    mocks.state.hostInfo = { name: '书房主机', os: 'Windows 11', online: false };
    const container = await renderPage();
    expect(container.textContent).toContain('远程主机暂时离线');
    expect(findButton(container, '重试连接')).toBeUndefined();
    expect(container.textContent).toContain('返回连接页');
  });

  it('已连接时渲染概览统计与快速操作', async () => {
    mocks.state.connectionStatus = 'connected';
    mocks.state.sessionId = 'session-1';
    mocks.state.hostInfo = { name: '书房主机', os: 'Windows 11' };
    const container = await renderPage();
    expect(container.textContent).toContain('已连接');
    expect(container.textContent).toContain('书房主机');
    expect(container.textContent).toContain('快速操作');
    expect(container.textContent).toContain('暂无消息记录');
  });

  it('最近活动展示真实投递状态并为失败状态提供语义色与提示', async () => {
    mocks.state.connectionStatus = 'connected';
    mocks.state.sessionId = 'session-1';
    mocks.state.messages = [
      {
        id: 'm1',
        type: 'text',
        content: '一条非常非常长的消息内容用于验证截断后仍可通过 title 查看全文',
        direction: 'client_to_host',
        timestamp: Date.now(),
        deliveryState: 'failed',
      },
      {
        id: 'm2',
        type: 'text',
        content: '第二条消息',
        direction: 'client_to_host',
        timestamp: Date.now(),
        deliveryState: 'delivered',
      },
      {
        id: 'm3',
        type: 'text',
        content: '主机回复',
        direction: 'host_to_client',
        timestamp: Date.now(),
      },
    ] as typeof mocks.state.messages;

    const container = await renderPage();
    const items = container.querySelectorAll('li');
    expect(items).toHaveLength(3);

    const failedStatus = items[0].querySelector('p.text-danger-text');
    expect(failedStatus?.textContent).toBe('发送失败');
    expect(failedStatus?.getAttribute('title')).toContain('重试');

    expect(items[1].textContent).toContain('已送达');
    expect(items[2].textContent).toContain('收到');
    expect(items[0].querySelector('p.truncate')?.getAttribute('title')).toBe(
      '一条非常非常长的消息内容用于验证截断后仍可通过 title 查看全文',
    );
  });
});
