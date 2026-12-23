// @vitest-environment happy-dom
/**
 * 消息中心页面（Desktop renderer）滚动跟随行为测试。
 *
 * 覆盖 RB-UX-001 验收判据：
 * - 用户停在底部时，新消息自动跟随；
 * - 用户上滚翻阅历史时，新消息不改变滚动位置，并累计「有新消息」提示；
 * - 点击「跳到最新」回到底部、清空提示并恢复跟随；
 * - 手动滚回底部同样清空提示；
 * - 切换会话时回到跟随状态并清空提示。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import MessagesPage from '../src/renderer/pages/Messages';

type NewMessageHandler = (data: Record<string, unknown>) => void;

interface MockClient {
  clientId: string;
  sessionId: string | null;
  label: string | null;
  lastSeenAt: number;
  online: boolean;
  isTrusted: boolean;
}

const CLIENTS: MockClient[] = [
  { clientId: 'client-a', sessionId: 'client-a', label: '设备 A', lastSeenAt: 1, online: true, isTrusted: true },
  { clientId: 'client-b', sessionId: 'client-b', label: '设备 B', lastSeenAt: 1, online: true, isTrusted: true },
];

/** 构造一行与 messages:get-history 返回结构一致的记录 */
function historyRow(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'row',
    session_id: 'client-a',
    direction: 'client_to_host',
    content: '历史消息',
    type: 'text',
    created_at: 1700000000,
    sender_id: 'client-a',
    sender_label: '设备 A',
    ...overrides,
  };
}

/** 模拟可滚动容器：scrollHeight 1000、clientHeight 400，底部 scrollTop 为 600 */
const SCROLL_HEIGHT = 1000;
const CLIENT_HEIGHT = 400;
const BOTTOM_TOP = SCROLL_HEIGHT - CLIENT_HEIGHT;

interface ScrollState {
  top: number;
}

describe('MessagesPage', () => {
  let handlers: NewMessageHandler[] = [];
  let mockClients: MockClient[] = [];
  let mockHistory: Array<Record<string, unknown>> = [];
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let sendMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    handlers = [];
    mockClients = CLIENTS.map((c) => ({ ...c }));
    mockHistory = [
      historyRow({ id: 'h2', content: '第二条', created_at: 1700000002 }),
      historyRow({ id: 'h1', content: '第一条', created_at: 1700000001 }),
    ];
    sendMessage = vi.fn().mockResolvedValue({ success: true });

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      listClients: vi.fn().mockImplementation(async () => mockClients),
      getMessageHistory: vi.fn().mockImplementation(async () => mockHistory),
      sendMessage,
      onNewMessage: (callback: NewMessageHandler) => {
        handlers.push(callback);
        return () => {
          handlers = handlers.filter((h) => h !== callback);
        };
      },
      removeAllListeners: (channel: string) => {
        if (channel === 'event:new-message') handlers = [];
      },
    };
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    document.body.innerHTML = '';
  });

  async function settle(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function renderPage(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<MessagesPage />);
    });
    await settle();
    return host;
  }

  function makeScrollable(container: HTMLElement): { log: HTMLElement; state: ScrollState } {
    const log = container.querySelector<HTMLElement>('[role="log"]');
    if (!log) throw new Error('未找到消息列表容器');
    const state: ScrollState = { top: 0 };
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => SCROLL_HEIGHT });
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => CLIENT_HEIGHT });
    Object.defineProperty(log, 'scrollTop', {
      configurable: true,
      get: () => state.top,
      set: (value: number) => {
        state.top = value;
      },
    });
    return { log, state };
  }

  /** 模拟用户滚动到指定位置并触发 scroll 事件 */
  async function userScroll(log: HTMLElement, state: ScrollState, top: number): Promise<void> {
    state.top = top;
    await act(async () => {
      log.dispatchEvent(new Event('scroll'));
    });
  }

  async function emitNewMessage(overrides: Record<string, unknown> = {}): Promise<void> {
    const data = {
      id: 'incoming-1',
      content: '新到达的消息',
      sessionId: 'client-a',
      senderId: 'client-a',
      senderLabel: '设备 A',
      type: 'text',
      timestamp: Date.now(),
      ...overrides,
    };
    await act(async () => {
      for (const handler of [...handlers]) handler(data);
    });
  }

  function findJumpButton(container: HTMLElement): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
        button.textContent?.includes('跳到最新'),
      ) ?? null
    );
  }

  async function setDraft(container: HTMLElement, text: string): Promise<void> {
    const input = container.querySelector<HTMLInputElement>('form input');
    if (!input) throw new Error('未找到消息输入框');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function submitDraft(container: HTMLElement): Promise<void> {
    const form = container.querySelector('form');
    if (!form) throw new Error('未找到消息表单');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
  }

  function findRetryButton(container: HTMLElement): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === '重试',
      ) as HTMLButtonElement | undefined ?? null
    );
  }

  it('消息输入框通过 aria-label 提供不随状态变化的名称', async () => {
    const container = await renderPage();
    const input = container.querySelector<HTMLInputElement>('form input');
    expect(input).not.toBeNull();
    expect(input!.getAttribute('aria-label')).toBe('消息输入');
  });

  it('用户停在底部时，新消息自动跟随到底部', async () => {
    const container = await renderPage();
    expect(container.textContent).toContain('第一条');
    expect(container.textContent).toContain('第二条');

    const { log, state } = makeScrollable(container);
    await userScroll(log, state, BOTTOM_TOP);

    await emitNewMessage({ id: 'incoming-1', content: '新到达的消息' });

    expect(container.textContent).toContain('新到达的消息');
    // scrollToBottom 直接写入 scrollTop = scrollHeight
    expect(state.top).toBe(SCROLL_HEIGHT);
    expect(findJumpButton(container)).toBeNull();
  });

  it('用户上滚翻阅历史时，新消息不改变滚动位置并累计提示', async () => {
    const container = await renderPage();
    const { log, state } = makeScrollable(container);
    await userScroll(log, state, BOTTOM_TOP);
    await userScroll(log, state, 0);

    await emitNewMessage({ id: 'incoming-1', content: '翻历史时的新消息 1' });

    expect(state.top).toBe(0);
    expect(container.textContent).toContain('翻历史时的新消息 1');
    expect(findJumpButton(container)?.textContent).toContain('有新消息（1 条），跳到最新');

    await emitNewMessage({ id: 'incoming-2', content: '翻历史时的新消息 2' });

    expect(state.top).toBe(0);
    expect(findJumpButton(container)?.textContent).toContain('有新消息（2 条），跳到最新');
  });

  it('点击「跳到最新」回到底部、清空提示并恢复跟随', async () => {
    const container = await renderPage();
    const { log, state } = makeScrollable(container);
    await userScroll(log, state, BOTTOM_TOP);
    await userScroll(log, state, 0);
    await emitNewMessage({ id: 'incoming-1', content: '翻历史时的新消息' });

    const jump = findJumpButton(container);
    expect(jump).not.toBeNull();
    await act(async () => {
      jump!.click();
    });

    expect(state.top).toBe(SCROLL_HEIGHT);
    expect(findJumpButton(container)).toBeNull();

    // 之后的新消息继续自动跟随（模拟浏览器把 scrollTop 钳制回底部位置）
    state.top = BOTTOM_TOP;
    await emitNewMessage({ id: 'incoming-2', content: '回到底部后的新消息' });
    expect(state.top).toBe(SCROLL_HEIGHT);
    expect(findJumpButton(container)).toBeNull();
  });

  it('手动滚回底部会清空提示并恢复跟随', async () => {
    const container = await renderPage();
    const { log, state } = makeScrollable(container);
    await userScroll(log, state, BOTTOM_TOP);
    await userScroll(log, state, 0);
    await emitNewMessage({ id: 'incoming-1', content: '翻历史时的新消息' });
    expect(findJumpButton(container)?.textContent).toContain('有新消息（1 条）');

    await userScroll(log, state, BOTTOM_TOP);
    expect(findJumpButton(container)).toBeNull();

    await emitNewMessage({ id: 'incoming-2', content: '回到底部后的新消息' });
    expect(state.top).toBe(SCROLL_HEIGHT);
  });

  it('切换会话时回到跟随状态并清空提示', async () => {
    mockHistory = [
      historyRow({ id: 'h-a', content: '给设备 A 的消息', sender_id: 'client-a', created_at: 1700000001 }),
      historyRow({ id: 'h-b', content: '给设备 B 的消息', sender_id: 'client-b', created_at: 1700000002 }),
    ];
    const container = await renderPage();
    expect(container.textContent).toContain('给设备 A 的消息');
    expect(container.textContent).not.toContain('给设备 B 的消息');

    const { log, state } = makeScrollable(container);
    await userScroll(log, state, BOTTOM_TOP);
    await userScroll(log, state, 0);
    await emitNewMessage({ id: 'incoming-1', content: '翻历史时的新消息', senderId: 'client-a' });
    expect(findJumpButton(container)?.textContent).toContain('有新消息（1 条）');

    const target = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('设备 B'),
    );
    expect(target).toBeDefined();
    await act(async () => {
      target!.click();
    });
    await settle();

    expect(container.textContent).toContain('给设备 B 的消息');
    expect(findJumpButton(container)).toBeNull();
    expect(state.top).toBe(SCROLL_HEIGHT);

    // 切换后的新消息继续自动跟随
    state.top = BOTTOM_TOP;
    await emitNewMessage({ id: 'incoming-2', content: '给设备 B 的新消息', senderId: 'client-b' });
    expect(state.top).toBe(SCROLL_HEIGHT);
    expect(findJumpButton(container)).toBeNull();
  });

  it('没有在线客户端时显示空状态与可执行的下一步', async () => {
    mockClients = [{ ...CLIENTS[0], online: false }];
    const container = await renderPage();
    expect(container.textContent).toContain('暂无已连接客户端');
    // 应用没有扫码功能，文案不能把用户引向不存在的步骤
    expect(container.textContent).toContain('请先在「连接状态」页面生成连接码，再在网页端输入 8 位连接码连接');
    expect(container.textContent).not.toContain('扫码');
  });

  // ===== 发送状态 =====

  it('发送成功后插入消息并清空草稿', async () => {
    const container = await renderPage();
    await setDraft(container, '主机发出的消息');
    await submitDraft(container);

    expect(sendMessage).toHaveBeenCalledWith('client-a', '主机发出的消息');
    const logText = container.querySelector('[role="log"]')?.textContent ?? '';
    expect(logText).toContain('主机发出的消息');
    // Desktop 只有 IPC 成功/失败结果：只标「已提交」，不伪造已保存/已送达/已读
    expect(logText).toContain('已提交');
    expect(logText).toContain('已交给 Relay，尚未确认对端收到');
    expect(logText).not.toContain('已保存');
    expect(logText).not.toContain('已送达');
    expect(logText).not.toContain('已读');
    expect(container.querySelector<HTMLInputElement>('form input')?.value).toBe('');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('发送期间显示「发送中」，IPC 返回成功后才标记「已提交」', async () => {
    let resolveSend!: (value: { success: boolean }) => void;
    sendMessage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSend = resolve;
      }),
    );
    const container = await renderPage();
    await setDraft(container, '等待发送的消息');
    await submitDraft(container);

    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submit?.textContent).toContain('发送中');
    expect(submit?.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('form input')?.value).toBe('等待发送的消息');
    expect(container.querySelector('[role="log"]')?.textContent).not.toContain('已提交');

    await act(async () => {
      resolveSend({ success: true });
    });
    await settle();

    const logText = container.querySelector('[role="log"]')?.textContent ?? '';
    expect(logText).toContain('等待发送的消息');
    expect(logText).toContain('已提交');
    expect(submit?.textContent).toBe('发送');
    expect(submit?.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('form input')?.value).toBe('');
  });

  it('历史记录不显示投递状态', async () => {
    mockHistory = [
      historyRow({
        id: 'sent-history',
        direction: 'host_to_client',
        content: '之前发送的历史消息',
        sender_id: 'client-a',
        created_at: 1700000001,
      }),
    ];
    const container = await renderPage();
    const logText = container.querySelector('[role="log"]')?.textContent ?? '';
    expect(logText).toContain('之前发送的历史消息');
    // 历史 API 不返回投递回执，不能给旧消息补状态
    expect(logText).not.toContain('已提交');
    expect(logText).not.toContain('已送达');
  });

  it('业务失败时保留草稿并显示错误，不插入本地消息', async () => {
    sendMessage.mockResolvedValueOnce({ success: false, error: '未连接到 Relay 服务器' });
    const container = await renderPage();
    await setDraft(container, '发送失败的消息草稿');
    await submitDraft(container);

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('未连接到 Relay 服务器');
    expect(container.querySelector<HTMLInputElement>('form input')?.value).toBe('发送失败的消息草稿');
    expect(container.querySelector('[role="log"]')?.textContent).not.toContain('发送失败的消息草稿');
    expect(findRetryButton(container)).not.toBeNull();
  });

  it('Promise reject 时保留草稿并显示错误', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      sendMessage.mockRejectedValueOnce(new Error('ipc failed'));
      const container = await renderPage();
      await setDraft(container, '被拒绝的消息');
      await submitDraft(container);

      expect(container.querySelector('[role="alert"]')?.textContent).toContain('发送失败，请检查连接后重试');
      expect(container.querySelector<HTMLInputElement>('form input')?.value).toBe('被拒绝的消息');
      expect(container.querySelector('[role="log"]')?.textContent).not.toContain('被拒绝的消息');
      expect(findRetryButton(container)).not.toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('重试成功后只插入一条消息并清空错误与草稿', async () => {
    sendMessage
      .mockResolvedValueOnce({ success: false, error: '未连接到 Relay 服务器' })
      .mockResolvedValueOnce({ success: true });
    const container = await renderPage();
    await setDraft(container, '重试发出的消息');
    await submitDraft(container);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    const retry = findRetryButton(container);
    expect(retry).not.toBeNull();
    await act(async () => {
      retry!.click();
    });
    await settle();

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(1, 'client-a', '重试发出的消息');
    expect(sendMessage).toHaveBeenNthCalledWith(2, 'client-a', '重试发出的消息');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('form input')?.value).toBe('');
    const logText = container.querySelector('[role="log"]')?.textContent ?? '';
    expect(logText.split('重试发出的消息').length - 1).toBe(1);
  });
  // ===== 会话列表与气泡可访问性 =====

  it('会话按钮标记当前选中项，文件气泡保留完整文件名提示', async () => {
    const longName = '一个非常长的文件名-用于验证截断后仍可查看全名.pdf';
    mockHistory = [
      historyRow({
        id: 'file-1',
        type: 'file',
        content: longName,
        sender_id: 'client-a',
        created_at: 1700000001,
      }),
    ];
    const container = await renderPage();

    const sessionList = container.querySelector('aside[aria-label="会话列表"]');
    expect(sessionList).not.toBeNull();
    const sessionButtons = Array.from(sessionList!.querySelectorAll<HTMLButtonElement>('button'));
    const selected = sessionButtons.find((b) => b.textContent?.includes('设备 A'))!;
    const other = sessionButtons.find((b) => b.textContent?.includes('设备 B'))!;
    expect(selected.getAttribute('aria-current')).toBe('true');
    expect(other.getAttribute('aria-current')).toBeNull();
    expect(selected.getAttribute('type')).toBe('button');

    const fileName = Array.from(container.querySelectorAll('p'))
      .find((p) => p.textContent === longName);
    expect(fileName?.getAttribute('title')).toBe(longName);
  });

  it('未读徽标对读屏隐藏并由 sr-only 文本说明数量', async () => {
    const container = await renderPage();
    await emitNewMessage({
      id: 'incoming-b',
      sessionId: 'client-b',
      senderId: 'client-b',
      senderLabel: '设备 B',
      content: '来自 B 的消息',
    });
    const sr = Array.from(container.querySelectorAll('.sr-only')).map((n) => n.textContent);
    expect(sr).toContain('1 条未读');
    const badges = Array.from(container.querySelectorAll('aside [aria-hidden="true"]'));
    expect(badges.some((n) => n.textContent === '1')).toBe(true);
  });
});
