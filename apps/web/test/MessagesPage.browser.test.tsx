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
      fileName?: string;
      fileSize?: number;
      uploadStatus?: 'uploading' | 'completed' | 'error' | 'skipped' | 'paused';
      uploadPhase?: 'hashing' | 'transferring';
      uploadProgress?: number;
      uploadError?: string;
      savedPath?: string;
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

// UploadDialog 依赖 framer-motion 的进出场动画；happy-dom 没有真实动画时钟，
// 退出动画会被 cancel 成未处理拒绝。这里只保留 DOM 结构，动画行为交给浏览器 E2E。
vi.mock('framer-motion', () => {
  const motion = new Proxy({}, {
    get: (_target, tag: string) => {
      const Component = ({ children, ...rest }: Record<string, unknown>) => {
        const {
          initial: _initial,
          animate: _animate,
          exit: _exit,
          transition: _transition,
          whileHover: _whileHover,
          layoutId: _layoutId,
          ...domProps
        } = rest;
        return React.createElement(tag, domProps, children as React.ReactNode);
      };
      return Component;
    },
  });
  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
    motion,
  };
});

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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  flushSync(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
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

  it('keeps the draft and shows an alert when sending fails, and clears it on retry edit', () => {
    mockState.sendMessage.mockReturnValue(false);
    const container = render(<MessagesPage />);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="消息输入"]')!;
    const form = container.querySelector('form')!;

    setInputValue(input, 'important draft');
    flushSync(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(mockState.sendMessage).toHaveBeenCalledWith('important draft');
    // 发送失败：草稿保留，输入框标记无效并关联错误说明
    expect(input.value).toBe('important draft');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe('message-send-error');
    const alert = container.querySelector('#message-send-error');
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('发送失败');
    expect(alert?.textContent).toContain('草稿已保留');

    // 用户继续编辑后错误提示消失，避免陈旧错误常驻
    setInputValue(input, 'important draft 2');
    expect(container.querySelector('#message-send-error')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  it('clears the draft and shows no error when the message is queued successfully', () => {
    mockState.sendMessage.mockReturnValue(true);
    const container = render(<MessagesPage />);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="消息输入"]')!;
    const form = container.querySelector('form')!;

    setInputValue(input, 'queued message');
    flushSync(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(mockState.sendMessage).toHaveBeenCalledWith('queued message');
    expect(input.value).toBe('');
    expect(container.querySelector('#message-send-error')).toBeNull();
  });

  it('reserves bottom safe-area padding, exposes keyboard hints and names the attachment button', () => {
    const container = render(<MessagesPage />);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="消息输入"]')!;
    expect(input.getAttribute('enterkeyhint')).toBe('send');
    expect(input.getAttribute('autocomplete')).toBe('off');

    const attach = container.querySelector<HTMLButtonElement>('button[aria-label="发送文件"]');
    expect(attach).not.toBeNull();
    expect(attach?.getAttribute('title')).toBe('发送文件');

    const inputBar = attach?.closest('div');
    expect(inputBar?.className).toContain('safe-area-inset-bottom');

    // 消息列表可聚焦，键盘用户也能滚动查看历史
    const log = container.querySelector('[role="log"][aria-label="消息列表"]');
    expect(log?.getAttribute('tabindex')).toBe('0');
  });

  it('uses solid foreground colors for own-bubble timestamp and delivery status', () => {
    mockState.messages = [
      {
        id: 'mine',
        content: 'mine',
        direction: 'client_to_host',
        type: 'text',
        timestamp: 1000,
        deliveryState: 'failed',
      },
    ];
    const container = render(<MessagesPage />);

    // 暗色主色背景上叠加透明度的白字/浅红字达不到 AA；统一用 primary-foreground 实色
    const bubble = container.querySelector('.bg-primary');
    expect(bubble?.className).toContain('text-primary-foreground');
    expect(container.innerHTML).not.toContain('text-white/85');
    expect(container.innerHTML).not.toContain('text-red-200');
    const status = Array.from(bubble?.querySelectorAll('span') ?? []).find(
      (el) => el.textContent === '发送失败',
    );
    expect(status?.className).toContain('font-semibold');
    expect(container.textContent).toContain('发送失败');
  });

  it('shrinks above the software keyboard when visualViewport height shrinks', () => {
    const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const vv = new EventTarget() as EventTarget & { height: number; offsetTop: number };
    vv.height = 800;
    vv.offsetTop = 0;
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true, writable: true });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });

    try {
      const container = render(<MessagesPage />);
      const page = container.firstElementChild as HTMLElement;
      expect(page.style.height).toBe('');

      // iOS 键盘弹出：布局视口仍为 800，可视视口缩到 500
      vv.height = 500;
      flushSync(() => {
        vv.dispatchEvent(new Event('resize'));
      });
      expect(page.style.height).toBe('calc(100% - 300px)');

      // 键盘收起后恢复自适应高度
      vv.height = 800;
      flushSync(() => {
        vv.dispatchEvent(new Event('resize'));
      });
      expect(page.style.height).toBe('');
    } finally {
      if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight);
      if (originalVisualViewport) Object.defineProperty(window, 'visualViewport', originalVisualViewport);
      else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    }
  });

  it('opens the attachment dialog after choosing a file', () => {
    const container = render(<MessagesPage />);
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['hello'], 'report.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    flushSync(() => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const dialog = container.querySelector('[role="dialog"][aria-label="发送文件"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('report.txt');
    expect(dialog?.textContent).toContain('保存位置');
    expect(dialog?.querySelector('button[aria-label="关闭"]')).not.toBeNull();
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

  it('shows a jump-to-latest button for messages arriving while scrolled up, and clears it on click', () => {
    mockState.messages = [
      { id: 'm1', content: 'older', direction: 'host_to_client', type: 'text', timestamp: 1000 },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = mount(container, <MessagesPage />);
    const log = container.querySelector<HTMLElement>('[role="log"]')!;

    // 模拟用户向上翻历史：距离底部超过阈值
    Object.defineProperty(log, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 400, configurable: true });
    log.scrollTop = 0;
    flushSync(() => {
      log.dispatchEvent(new Event('scroll'));
    });
    expect(container.textContent).not.toContain('跳到最新');

    // 翻历史期间收到两条新消息：不自动跟随，改为显示计数按钮
    mockState.messages = [
      ...mockState.messages,
      { id: 'm2', content: 'new one', direction: 'host_to_client', type: 'text', timestamp: 2000 },
      { id: 'm3', content: 'new two', direction: 'host_to_client', type: 'text', timestamp: 3000 },
    ];
    rerender(root, <MessagesPage />);
    // effect 内的 setState 在下一次渲染中落地，再渲染一次拿到最新 DOM
    rerender(root, <MessagesPage />);

    const jump = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('跳到最新'),
    ) as HTMLButtonElement | undefined;
    expect(jump).toBeTruthy();
    expect(jump?.textContent).toContain('有新消息（2 条）');

    flushSync(() => {
      jump!.click();
    });
    expect(container.textContent).not.toContain('跳到最新');
    expect(log.scrollTop).toBe(1000);
  });

  it('clears the pending new-message indicator when the user scrolls back to the bottom', () => {
    mockState.messages = [
      { id: 'm1', content: 'older', direction: 'host_to_client', type: 'text', timestamp: 1000 },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = mount(container, <MessagesPage />);
    const log = container.querySelector<HTMLElement>('[role="log"]')!;

    Object.defineProperty(log, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 400, configurable: true });
    log.scrollTop = 0;
    flushSync(() => {
      log.dispatchEvent(new Event('scroll'));
    });

    mockState.messages = [
      ...mockState.messages,
      { id: 'm2', content: 'new one', direction: 'host_to_client', type: 'text', timestamp: 2000 },
    ];
    rerender(root, <MessagesPage />);
    rerender(root, <MessagesPage />);
    expect(container.textContent).toContain('跳到最新');

    log.scrollTop = 600;
    flushSync(() => {
      log.dispatchEvent(new Event('scroll'));
    });
    rerender(root, <MessagesPage />);
    expect(container.textContent).not.toContain('跳到最新');
  });

  it('uses semantic colors for file upload states and exposes the full filename via title', () => {
    const longName = '季度报告-最终版本-含附录与全部财务报表汇总-2026.pdf';
    mockState.messages = [
      {
        id: 'f1',
        content: '',
        direction: 'client_to_host',
        type: 'file',
        timestamp: 1000,
        fileName: longName,
        fileSize: 1024,
        uploadStatus: 'paused',
        uploadProgress: 40,
      },
      {
        id: 'f2',
        content: '',
        direction: 'client_to_host',
        type: 'file',
        timestamp: 2000,
        fileName: 'done.txt',
        fileSize: 10,
        uploadStatus: 'completed',
      },
      {
        id: 'f3',
        content: '',
        direction: 'client_to_host',
        type: 'file',
        timestamp: 3000,
        fileName: 'failed.txt',
        fileSize: 10,
        uploadStatus: 'error',
        uploadError: 'HASH_MISMATCH',
      },
    ];
    const container = render(<MessagesPage />);

    const nameEl = Array.from(container.querySelectorAll('p')).find((p) => p.textContent === longName);
    expect(nameEl?.getAttribute('title')).toBe(longName);
    expect(container.querySelector('.text-warning')).not.toBeNull();
    expect(container.querySelector('.bg-warning')).not.toBeNull();
    expect(container.querySelector('.text-success')).not.toBeNull();
    const errorLine = Array.from(container.querySelectorAll('.text-danger-text')).find((el) =>
      el.textContent?.includes('发送失败'),
    );
    expect(errorLine).toBeTruthy();
    expect(container.innerHTML).not.toContain('text-amber-600');
    expect(container.innerHTML).not.toContain('bg-amber-500');
    expect(container.innerHTML).not.toContain('text-green-500');
  });
});
