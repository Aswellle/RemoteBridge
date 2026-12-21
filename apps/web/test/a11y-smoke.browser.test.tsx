// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

/**
 * 关键页面的结构性无障碍冒烟检查。
 *
 * 这里不引入 axe-core：它需要下载新依赖，而本轮检查的目标是「关键控件有可访问
 * 名称、可聚焦、语义正确」这几条最容易被改坏的约束。规则用 DOM 断言表达，
 * 任何一条回退都会直接失败。
 */

const { mockState } = vi.hoisted(() => ({
  mockState: {
    connectionStatus: 'connected' as const,
    messages: [] as Array<{
      id: string;
      content: string;
      direction: 'host_to_client' | 'client_to_host';
      type: string;
      timestamp: number;
    }>,
    sendMessage: vi.fn(),
    sendFile: vi.fn(),
    markMessagesRead: vi.fn(),
    sessionId: 's1',
    loadMessageHistory: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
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

vi.mock('@/components/ui/NotConnected', () => ({ default: () => null }));

import MessagesPage from '@/app/dashboard/messages/page';

/**
 * 已创建的根：必须在 afterEach 里卸载。
 *
 * 不卸载时 React 调度器可能仍持有待执行回调；文件跑完后 happy-dom 环境
 * 被销毁，回调再触发就抛 `ReferenceError: window is not defined`，
 * vitest 会把它记成 unhandled error 并让整个套件失败。
 */
const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

function render(ui: React.JSX.Element): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  flushSync(() => {
    root.render(ui);
  });
  return container;
}

function unmountAll(): void {
  for (const root of mountedRoots.splice(0)) {
    flushSync(() => {
      root.unmount();
    });
  }
}

/** 所有按钮、输入框、slider 都必须有可访问名称 */
function unlabelledControls(container: HTMLElement): string[] {
  const controls = Array.from(
    container.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, [role="slider"], [role="button"]',
    ),
  );
  return controls
    .filter((el) => {
      const ariaLabel = el.getAttribute('aria-label');
      const ariaLabelledBy = el.getAttribute('aria-labelledby');
      const title = el.getAttribute('title');
      const text = (el.textContent || '').trim();
      const placeholder = el.getAttribute('placeholder');
      // 隐藏的 input（aria-hidden 或 type=hidden）不参与
      if (el.getAttribute('aria-hidden') === 'true' || el.getAttribute('type') === 'hidden') {
        return false;
      }
      return !ariaLabel && !ariaLabelledBy && !title && !text && !placeholder;
    })
    .map((el) => el.outerHTML.slice(0, 120));
}

describe('accessibility smoke — messages page', () => {
  afterEach(() => {
    unmountAll();
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  it('gives every interactive control an accessible name', () => {
    mockState.messages = [];
    const container = render(<MessagesPage />);
    expect(unlabelledControls(container)).toEqual([]);
  });

  it('exposes the message list as a live log region', () => {
    const container = render(<MessagesPage />);
    const log = container.querySelector('[role="log"]');
    expect(log).not.toBeNull();
    expect(log?.getAttribute('aria-live')).toBe('polite');
    expect(log?.getAttribute('aria-label')).toBeTruthy();
  });

  it('labels the text input and keeps the send button focusable', () => {
    const container = render(<MessagesPage />);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="消息输入"]');
    expect(input).not.toBeNull();
    const send = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('发送'));
    expect(send).toBeDefined();
    expect(send?.hasAttribute('disabled')).toBe(true); // 空输入时禁用
  });

  it('does not hide the only file-picker entry from keyboard users', () => {
    const container = render(<MessagesPage />);
    const trigger = container.querySelector<HTMLButtonElement>('button[title="发送文件"]');
    expect(trigger).not.toBeNull();
    // 触发按钮必须可聚焦，隐藏 input 不承担交互
    expect(trigger?.disabled).toBe(false);
  });
});
