// @vitest-environment happy-dom
/**
 * Desktop 应用壳导航徽标语义测试（RB-UX-010）。
 *
 * 覆盖验收判据：
 * - 客户端徽标只统计在线客户端数量，全部离线时隐藏；
 * - 消息徽标统计按客户端累计的未读数，无未读时隐藏，超过 99 显示 99+ 并带可访问说明；
 * - 打开消息中心自动进入的会话与手动切换的会话都会清除对应客户端未读；
 * - 正在查看的会话收到新消息不增加未读，历史消息加载不会增加未读；
 * - 离开消息中心后 App 的实时消息订阅仍然有效（不被消息页卸载清理）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/renderer/App';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockClient {
  clientId: string;
  sessionId: string | null;
  label: string | null;
  lastSeenAt: number;
  online: boolean;
  isTrusted: boolean;
  version?: string;
}

const CLIENTS: MockClient[] = [
  { clientId: 'client-a', sessionId: 'client-a', label: '设备 A', lastSeenAt: 1, online: true, isTrusted: true, version: '1.0.1' },
  { clientId: 'client-b', sessionId: 'client-b', label: '设备 B', lastSeenAt: 1, online: true, isTrusted: true },
  { clientId: 'client-c', sessionId: null, label: '设备 C', lastSeenAt: 1, online: false, isTrusted: true },
];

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

describe('App 导航徽标', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let listeners: Map<string, (data: any) => void>;
  let mockClients: MockClient[];
  let mockHistory: Array<Record<string, unknown>>;

  const electronAPI = {
    isFirstLaunch: vi.fn(),
    localRelayGetState: vi.fn(),
    getSystemInfo: vi.fn(),
    getSettings: vi.fn(),
    getRelayStatus: vi.fn(),
    listClients: vi.fn(),
    listDirectories: vi.fn(),
    getRelayServerInfo: vi.fn(),
    getUpdateStatus: vi.fn(),
    onUpdateStatus: vi.fn(),
    getRelayLatency: vi.fn(),
    onConnectionStatus: vi.fn(),
    onClientJoined: vi.fn(),
    onNewMessage: vi.fn(),
    removeAllListeners: vi.fn(),
    getMessageHistory: vi.fn(),
    sendMessage: vi.fn(),
  };

  beforeEach(() => {
    listeners = new Map();
    mockClients = CLIENTS.map((c) => ({ ...c }));
    mockHistory = [
      historyRow({ id: 'h2', content: '历史第二条', created_at: 1700000002 }),
      historyRow({ id: 'h1', content: '历史第一条', created_at: 1700000001 }),
    ];

    electronAPI.isFirstLaunch.mockResolvedValue(false);
    electronAPI.localRelayGetState.mockResolvedValue({ status: 'stopped' });
    electronAPI.getSystemInfo.mockResolvedValue({ hostname: 'host', platform: 'win32', arch: 'x64', appVersion: '2.2.0' });
    electronAPI.getSettings.mockResolvedValue({ theme: 'dark' });
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    electronAPI.listClients.mockImplementation(async () => mockClients);
    electronAPI.listDirectories.mockResolvedValue([]);
    electronAPI.getRelayServerInfo.mockResolvedValue({ reachable: true });
    electronAPI.getUpdateStatus.mockResolvedValue({ state: 'idle' });
    electronAPI.getRelayLatency.mockResolvedValue(12);
    electronAPI.getMessageHistory.mockImplementation(async () => mockHistory);
    electronAPI.sendMessage.mockResolvedValue({ success: true });
    electronAPI.onConnectionStatus.mockImplementation((cb: (data: any) => void) => {
      listeners.set('event:connection-status', cb);
      return () => {};
    });
    electronAPI.onClientJoined.mockImplementation((cb: (data: any) => void) => {
      listeners.set('event:client-joined', cb);
      return () => {};
    });
    electronAPI.onNewMessage.mockImplementation((cb: (data: any) => void) => {
      // 与 preload 一致：同一频道只保留最后一个订阅者
      listeners.set('event:new-message', cb);
      return () => {};
    });
    electronAPI.removeAllListeners.mockImplementation((channel: string) => {
      listeners.delete(channel);
    });

    (window as unknown as { electronAPI: unknown }).electronAPI = electronAPI;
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

  async function settle(rounds = 4): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function renderApp(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<App />);
    });
    await settle();
    return host;
  }

  function navButton(container: HTMLElement, label: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('nav button'))
      .find((b) => b.textContent?.includes(label));
    if (!button) throw new Error(`nav button not found: ${label}`);
    return button;
  }

  function badge(container: HTMLElement, label: string): { visual: string | null; sr: string | null } {
    const button = navButton(container, label);
    const visual = button.querySelector('span[aria-hidden="true"]');
    const sr = button.querySelector('span.sr-only');
    return { visual: visual?.textContent ?? null, sr: sr?.textContent ?? null };
  }

  async function emitMessage(overrides: Record<string, unknown> = {}): Promise<void> {
    const handler = listeners.get('event:new-message');
    if (!handler) throw new Error('event:new-message listener missing');
    await act(async () => {
      handler({
        id: `incoming-${Math.random().toString(36).slice(2)}`,
        content: '新消息',
        sessionId: 'client-a',
        senderId: 'client-a',
        senderLabel: '设备 A',
        type: 'text',
        timestamp: Date.now(),
        ...overrides,
      });
    });
  }

  it('客户端徽标只统计在线数量，全部离线时隐藏', async () => {
    const container = await renderApp();
    expect(badge(container, '已连接客户端')).toEqual({ visual: '2', sr: '2 个在线' });

    // 全部离线后触发客户端列表刷新，徽标消失
    mockClients = CLIENTS.map((c) => ({ ...c, online: false }));
    await act(async () => {
      listeners.get('event:client-joined')?.({});
    });
    await settle();
    expect(badge(container, '已连接客户端')).toEqual({ visual: null, sr: null });
  });

  it('消息徽标按未读累计，进入会话清除未读，查看中收到消息不计未读，历史加载不增加未读', async () => {
    const container = await renderApp();
    expect(badge(container, '消息中心')).toEqual({ visual: null, sr: null });

    // 非消息页时收到 1 条设备 A、2 条设备 B 的消息
    await emitMessage({ senderId: 'client-a', sessionId: 'client-a' });
    expect(badge(container, '消息中心')).toEqual({ visual: '1', sr: '1 条未读' });
    await emitMessage({ senderId: 'client-b', sessionId: 'client-b' });
    await emitMessage({ senderId: 'client-b', sessionId: 'client-b' });
    expect(badge(container, '消息中心')).toEqual({ visual: '3', sr: '3 条未读' });

    // 系统消息（无发送方）不计未读
    await emitMessage({ senderId: undefined, type: 'system', content: '系统通知' });
    expect(badge(container, '消息中心')).toEqual({ visual: '3', sr: '3 条未读' });

    // 打开消息中心：自动进入第一个在线会话（设备 A），清除其 1 条未读
    await act(async () => {
      navButton(container, '消息中心').click();
    });
    await settle();
    expect(badge(container, '消息中心')).toEqual({ visual: '2', sr: '2 条未读' });
    expect(container.textContent).toContain('历史第一条');
    expect(container.textContent).toContain('历史第二条');

    // 历史消息重新加载/轮询不改变未读
    await settle();
    expect(badge(container, '消息中心')).toEqual({ visual: '2', sr: '2 条未读' });

    // 正在查看设备 A 时收到设备 A 的消息：不增加未读
    await emitMessage({ senderId: 'client-a', sessionId: 'client-a' });
    expect(badge(container, '消息中心')).toEqual({ visual: '2', sr: '2 条未读' });
    expect(container.textContent).toContain('新消息');

    // 切到设备 B 会话：清除设备 B 的 2 条未读，徽标隐藏
    const sidebarButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('aside button'));
    const clientBButton = sidebarButtons.find((b) => b.textContent?.includes('设备 B'));
    expect(clientBButton).toBeTruthy();
    await act(async () => {
      clientBButton!.click();
    });
    expect(badge(container, '消息中心')).toEqual({ visual: null, sr: null });

    // 查看设备 B 时收到设备 B 消息不计未读，收到设备 A 消息计 1
    await emitMessage({ senderId: 'client-b', sessionId: 'client-b' });
    expect(badge(container, '消息中心')).toEqual({ visual: null, sr: null });
    await emitMessage({ senderId: 'client-a', sessionId: 'client-a' });
    expect(badge(container, '消息中心')).toEqual({ visual: '1', sr: '1 条未读' });

    // 离开消息中心后卸载消息页，App 的实时消息订阅仍然有效
    await act(async () => {
      navButton(container, '连接状态').click();
    });
    await settle(2);
    await emitMessage({ senderId: 'client-a', sessionId: 'client-a' });
    expect(listeners.get('event:new-message')).toBeTruthy();
    expect(badge(container, '消息中心')).toEqual({ visual: '2', sr: '2 条未读' });
  });

  it('未读数超过 99 时显示 99+，可访问说明保留真实数量', async () => {
    const container = await renderApp();
    await act(async () => {
      const handler = listeners.get('event:new-message')!;
      for (let i = 0; i < 120; i++) {
        handler({
          id: `bulk-${i}`,
          content: `批量消息 ${i}`,
          sessionId: 'client-b',
          senderId: 'client-b',
          type: 'text',
          timestamp: 1700000000000 + i,
        });
      }
    });
    expect(badge(container, '消息中心')).toEqual({ visual: '99+', sr: '120 条未读' });
  });
});
