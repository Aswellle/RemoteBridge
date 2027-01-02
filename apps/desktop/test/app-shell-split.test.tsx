// @vitest-environment happy-dom
/**
 * Desktop AppShell 页面拆分测试（RB-UX-019）。
 *
 * 提取 Host 状态页与共享目录页后，验证：
 * - 两个页面仍渲染原有内容，页面切换正常；
 * - IPC 事件监听器只在 App 挂载时注册一次，页面切换不重复注册、不提前移除；
 * - 卸载时统一清理事件监听器。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/renderer/App';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Desktop AppShell 页面拆分', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let listeners: Map<string, (data: unknown) => void>;
  let registrations: Record<string, number>;
  let unsubscribed: string[];

  const electronAPI = {
    isFirstLaunch: vi.fn(),
    markFirstLaunchDone: vi.fn(),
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
    registerHost: vi.fn(),
    disconnectRelay: vi.fn(),
    generatePin: vi.fn(),
    getMessageHistory: vi.fn(),
    sendMessage: vi.fn(),
    selectDirectory: vi.fn(),
    addDirectory: vi.fn(),
    removeDirectory: vi.fn(),
    updatePermission: vi.fn(),
    saveAlias: vi.fn(),
    clearAllDirectories: vi.fn(),
  };

  beforeEach(() => {
    listeners = new Map();
    registrations = {};
    unsubscribed = [];
    electronAPI.removeAllListeners.mockImplementation((channel: string) => {
      listeners.delete(channel);
    });

    electronAPI.isFirstLaunch.mockResolvedValue(false);
    electronAPI.markFirstLaunchDone.mockResolvedValue(undefined);
    electronAPI.localRelayGetState.mockResolvedValue({ status: 'stopped' });
    electronAPI.getSystemInfo.mockResolvedValue({
      hostname: 'DESKTOP-TEST',
      platform: 'win32',
      arch: 'x64',
      osVersion: 'Windows 11',
      appVersion: '2.2.0',
    });
    electronAPI.getSettings.mockResolvedValue({ theme: 'dark' });
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    electronAPI.listClients.mockResolvedValue([
      { clientId: 'client-a', sessionId: 'client-a', label: '设备 A', lastSeenAt: 1, online: true, isTrusted: true },
    ]);
    electronAPI.listDirectories.mockResolvedValue([
      { id: 1, path: 'D:\\Shared\\docs', label: '团队文档', permission: 'download' },
    ]);
    electronAPI.getRelayServerInfo.mockResolvedValue({ reachable: true, version: '1.1.0' });
    electronAPI.getUpdateStatus.mockResolvedValue({ state: 'idle' });
    electronAPI.getRelayLatency.mockResolvedValue(12);
    electronAPI.registerHost.mockResolvedValue({ success: true });
    electronAPI.disconnectRelay.mockResolvedValue(undefined);
    electronAPI.generatePin.mockResolvedValue({ success: false, error: '尚未配置' });
    electronAPI.getMessageHistory.mockResolvedValue([]);
    electronAPI.sendMessage.mockResolvedValue({ success: true });

    const register = (channel: string, cb: (data: unknown) => void) => {
      registrations[channel] = (registrations[channel] ?? 0) + 1;
      listeners.set(`event:${channel}`, cb);
      return () => {
        unsubscribed.push(`event:${channel}`);
        listeners.delete(`event:${channel}`);
      };
    };
    electronAPI.onConnectionStatus.mockImplementation((cb: (data: unknown) => void) =>
      register('connection-status', cb),
    );
    electronAPI.onClientJoined.mockImplementation((cb: (data: unknown) => void) =>
      register('client-joined', cb),
    );
    electronAPI.onNewMessage.mockImplementation((cb: (data: unknown) => void) =>
      register('new-message', cb),
    );
    electronAPI.onUpdateStatus.mockImplementation((cb: (data: unknown) => void) =>
      register('update-status', cb),
    );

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

  async function settle(rounds = 5): Promise<void> {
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

  async function clickNav(container: HTMLElement, label: string): Promise<void> {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('nav button'))
      .find((b) => b.textContent?.includes(label));
    if (!button) throw new Error(`nav button missing: ${label}`);
    await act(async () => {
      button.click();
    });
    await settle();
  }

  it('页面切换不重复注册监听器，事件仍由 App 唯一处理，卸载时统一清理', async () => {
    const container = await renderApp();

    expect(registrations).toEqual({
      'connection-status': 1,
      'client-joined': 1,
      'new-message': 1,
      'update-status': 1,
    });
    expect(container.textContent).toContain('主机已就绪，可远程访问');

    // 主机状态页 → 共享目录页 → 主机状态页 → 共享目录页 → 主机状态页
    await clickNav(container, '共享目录');
    expect(container.textContent).toContain('团队文档');
    expect(container.textContent).not.toContain('主机已就绪，可远程访问');

    await clickNav(container, '连接状态');
    expect(container.textContent).toContain('主机已就绪，可远程访问');
    await clickNav(container, '共享目录');
    expect(container.textContent).toContain('团队文档');
    await clickNav(container, '连接状态');

    // 多次切换后每个频道仍只注册一次，也没有被提前移除
    expect(registrations).toEqual({
      'connection-status': 1,
      'client-joined': 1,
      'new-message': 1,
      'update-status': 1,
    });
    expect(electronAPI.removeAllListeners).not.toHaveBeenCalled();

    // 停留在共享目录页时连接状态事件仍由 App 订阅更新，切回后能看到新状态
    await clickNav(container, '共享目录');
    await act(async () => {
      listeners.get('event:connection-status')?.({ status: 'error' });
    });
    await settle(2);
    await clickNav(container, '连接状态');
    expect(container.textContent).toContain('无法连接到 Relay');
    expect(registrations['connection-status']).toBe(1);
    expect(electronAPI.removeAllListeners).not.toHaveBeenCalled();

    await act(async () => {
      root!.unmount();
    });
    root = null;
    expect(unsubscribed.sort()).toEqual([
      'event:client-joined',
      'event:connection-status',
      'event:new-message',
      'event:update-status',
    ]);
    expect(electronAPI.removeAllListeners).not.toHaveBeenCalled();
  });
});
