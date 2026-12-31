// @vitest-environment happy-dom
/**
 * 用户主动断开与自动重连的状态区分回归测试。
 *
 * 实机联调发现：点击「断开连接」确认后，底层 WebSocket 的 close 回调晚于 IPC 返回触发，
 * 桌面主页短暂显示「连接中断，正在自动重连…」且不再自动重连。要求主动断开后始终显示
 * 未连接态（提供「连接到 Relay 服务器」按钮），只有非主动掉线才显示自动重连。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/renderer/App';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Host 主动断开连接状态', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let listeners: Record<string, (data: any) => void>;

  const electronAPI: Record<string, any> = {
    isFirstLaunch: vi.fn(async () => false),
    localRelayGetState: vi.fn(async () => ({ status: 'stopped' })),
    getSystemInfo: vi.fn(async () => ({})),
    getSettings: vi.fn(async () => ({ relayUrl: 'wss://relay.example.com/ws' })),
    getRelayStatus: vi.fn(async () => ({ connected: true, connecting: false, lastPongAt: Date.now() })),
    getRelayServerInfo: vi.fn(async () => ({ version: '1.2.0', reachable: true })),
    listClients: vi.fn(async () => []),
    listDirectories: vi.fn(async () => []),
    getRelayLatency: vi.fn(async () => 20),
    getUpdateStatus: vi.fn(async () => ({ state: 'idle' })),
    onUpdateStatus: vi.fn(() => () => {}),
    onConnectionStatus: vi.fn(),
    onClientJoined: vi.fn(() => () => {}),
    onNewMessage: vi.fn(() => () => {}),
    removeAllListeners: vi.fn(),
    registerHost: vi.fn(async () => ({ success: true })),
    disconnectRelay: vi.fn(async () => ({ success: true })),
  };

  beforeEach(() => {
    listeners = {};
    for (const k of Object.keys(electronAPI)) {
      if (typeof electronAPI[k] === 'function' && electronAPI[k].mockReset) electronAPI[k].mockReset();
    }
    electronAPI.isFirstLaunch.mockResolvedValue(false);
    electronAPI.localRelayGetState.mockResolvedValue({ status: 'stopped' });
    electronAPI.getSystemInfo.mockResolvedValue({});
    electronAPI.getSettings.mockResolvedValue({ relayUrl: 'wss://relay.example.com/ws' });
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true, connecting: false, lastPongAt: Date.now() });
    electronAPI.getRelayServerInfo.mockResolvedValue({ version: '1.2.0', reachable: true });
    electronAPI.listClients.mockResolvedValue([]);
    electronAPI.listDirectories.mockResolvedValue([]);
    electronAPI.getRelayLatency.mockResolvedValue(20);
    electronAPI.getUpdateStatus.mockResolvedValue({ state: 'idle' });
    electronAPI.onConnectionStatus.mockImplementation((cb: (d: any) => void) => { listeners.status = cb; return () => {}; });
    electronAPI.onClientJoined.mockImplementation(() => () => {});
    electronAPI.onNewMessage.mockImplementation(() => () => {});
    electronAPI.registerHost.mockResolvedValue({ success: true });
    electronAPI.disconnectRelay.mockImplementation(async () => {
      // 模拟真实 IPC 时序：IPC 返回前先推一次 disconnected，底层 socket close 稍后再推一次
      listeners.status?.({ status: 'disconnected' });
      return { success: true };
    });
    (window as unknown as Record<string, unknown>).electronAPI = electronAPI;

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    host?.remove();
    host = null;
  });

  async function flush() {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  }

  it('连续收到多次 disconnected 事件后仍显示未连接态而非自动重连', async () => {
    act(() => { root!.render(<App />); });
    await flush();

    // 模拟点击「断开连接」确认后的完整时序：按钮断开 → 第二次迟到的 close 事件
    const findBtn = (label: string) =>
      Array.from(host!.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === label);

    // 断开按钮在 connected 时存在
    const disconnectBtn = findBtn('断开连接');
    expect(disconnectBtn).toBeTruthy();
    act(() => { disconnectBtn!.click(); });
    await flush();
    // 确认弹窗里的「断开连接」
    const confirmBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => (b.textContent || '').trim() === '断开连接',
    );
    if (confirmBtn) {
      act(() => { confirmBtn.click(); });
      await flush();
    }
    act(() => {
      listeners.status?.({ status: 'disconnected' });
    });
    await flush();

    const text = host!.textContent || '';
    expect(text).not.toContain('正在自动重连');
    expect(text).toContain('未连接');
    expect(findBtn('连接到 Relay 服务器')).toBeTruthy();
  });
});
