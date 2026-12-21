// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

// ===== 共享的 mock 状态（vi.hoisted 保证在 vi.mock 工厂与测试用例间共享）=====
const { mockState } = vi.hoisted(() => {
  const state = {
    connectionStatus: 'connected' as 'disconnected' | 'connecting' | 'connected' | 'error',
    messages: [] as Array<{
      id: string;
      content: string;
      direction: 'host_to_client' | 'client_to_host';
      type: string;
      timestamp: number;
      deliveryState?: 'queued' | 'accepted' | 'delivered' | 'read' | 'failed';
    }>,
    sendMessage: vi.fn(),
    sendFile: vi.fn(),
    markMessagesRead: vi.fn(),
    sessionId: 's1',
    loadMessageHistory: vi.fn().mockResolvedValue(undefined),
  };
  return { mockState: state };
});

// ===== 模块 mock =====
const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  usePathname: () => '/dashboard/messages',
}));

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector?: (s: typeof mockState) => unknown) =>
    selector ? selector(mockState) : mockState;
  useAppStore.getState = () => mockState;
  return { useAppStore };
});

vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connect: vi.fn(), disconnect: vi.fn(), send: vi.fn() }),
}));

vi.mock('@/components/ui/NotConnected', () => ({
  default: () => null,
}));

import MessagesPage from '@/app/dashboard/messages/page';

// ===== 渲染辅助（flushSync 同步冲洗 effect，无需 act 全局）=====
/**
 * 已创建的根：必须在 afterEach 里卸载。
 *
 * 不卸载时 React 调度器可能仍持有待执行回调；文件跑完后 happy-dom 环境
 * 被销毁，回调再触发就抛 `ReferenceError: window is not defined`，
 * vitest 会把它记成 unhandled error 并让整个套件失败（CI 上偶发）。
 */
const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

function mount(container: HTMLElement, ui: React.JSX.Element): ReturnType<typeof createRoot> {
  const root = createRoot(container);
  mountedRoots.push(root);
  flushSync(() => {
    root.render(ui);
  });
  return root;
}

function render(ui: React.JSX.Element): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  mount(container, ui);
  return container;
}

function rerender(root: ReturnType<typeof createRoot>, ui: React.JSX.Element): void {
  flushSync(() => {
    root.render(ui);
  });
}

function unmountAll(): void {
  for (const root of mountedRoots.splice(0)) {
    flushSync(() => {
      root.unmount();
    });
  }
}

describe('MessagesPage (component)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.connectionStatus = 'connected';
    mockState.messages = [];
    mockState.sessionId = 's1';
    push.mockClear();
  });

  afterEach(() => {
    unmountAll();
    document.body.innerHTML = '';
  });

  it('renders the empty-state prompt when there are no messages', () => {
    const container = render(<MessagesPage />);
    expect(container.textContent).toContain('暂无消息');
  });

  it('renders one bubble per message and shows the input form', () => {
    mockState.messages = [
      { id: 'a', content: 'hi from host', direction: 'host_to_client', type: 'text', timestamp: 1000 },
      { id: 'b', content: 'hi back', direction: 'client_to_host', type: 'text', timestamp: 2000 },
    ];

    const container = render(<MessagesPage />);

    expect(container.textContent).toContain('hi from host');
    expect(container.textContent).toContain('hi back');
    // 输入框 + 发送按钮都在
    expect(container.querySelector('input[aria-label="消息输入"]')).not.toBeNull();
    expect(container.textContent).toContain('发送');
  });

  it('marks messages read only when a host message arrives (not on empty mount)', () => {
    // 空状态挂载：无最新消息，不应调用清零
    render(<MessagesPage />);
    expect(mockState.markMessagesRead).not.toHaveBeenCalled();

    // 收到一条来自主机的消息 → 应触发清零
    mockState.messages = [
      { id: 'h1', content: 'from host', direction: 'host_to_client', type: 'text', timestamp: 4000 },
    ];
    // 重新渲染以触发 effect（messages 引用变化）
    const container = render(<MessagesPage />);
    expect(mockState.markMessagesRead).toHaveBeenCalled();
    expect(container.textContent).toContain('from host');
  });
  it('shows the delivery state only on messages sent by this client', () => {
    mockState.messages = [
      { id: 'a', content: 'mine', direction: 'client_to_host', type: 'text', timestamp: 1000, deliveryState: 'accepted' },
      { id: 'b', content: 'theirs', direction: 'host_to_client', type: 'text', timestamp: 2000 },
    ];

    const container = render(<MessagesPage />);

    // 自己发的消息标出服务端已保存；对端消息没有 outbox 状态，
    // 因此整个列表里只出现一次状态文案
    const labels = Array.from(container.querySelectorAll('[aria-label]'))
      .map((el) => el.getAttribute('aria-label'))
      .filter((label) => label?.includes('服务端已保存') || label?.includes('对端已'));
    expect(labels).toHaveLength(1);
    expect(labels[0]).toContain('服务端已保存');
  });

  it('marks a failed delivery visibly', () => {
    mockState.messages = [
      { id: 'f', content: 'lost', direction: 'client_to_host', type: 'text', timestamp: 1000, deliveryState: 'failed' },
    ];
    const container = render(<MessagesPage />);
    expect(container.textContent).toContain('发送失败');
  });

  it('does not throw when messages change repeatedly (regression: effect must not loop)', () => {
    // 模拟 effect 依赖 messages 变化时的重渲染 —— 如果 effect 错误地 setState 触发
    // 无限循环，flushSync 内的渲染会抛出 "Maximum update depth exceeded"
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = mount(container, <MessagesPage />);

    mockState.messages = [
      { id: 'x', content: 'new', direction: 'host_to_client', type: 'text', timestamp: 3000 },
    ];
    expect(() => rerender(root, <MessagesPage />)).not.toThrow();
    expect(container.textContent).toContain('new');
  });
});
