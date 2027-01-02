// @vitest-environment happy-dom
/**
 * Desktop 连接状态透明度、常驻主机存在感、托盘动作与快捷键测试。
 *
 * 覆盖指南 H / F：
 * - 异常断开映射为「正在自动重连」而非「尚未连接，点击注册」；身份恢复单独成态；
 * - 侧栏底部常驻本机服务 / 中继 / 活跃会话状态；
 * - Ctrl/Cmd + 数字切换页面，托盘生成连接码动作切回主页并在已连接时生成；
 * - PIN 隐藏开关遮挡数字但仍可复制。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/renderer/App';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Desktop 状态透明与桌面交互习惯', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let listeners: Map<string, (data: any) => void>;
  let trayCallback: (() => void) | null;
  let writeText: ReturnType<typeof vi.fn>;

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
    onTrayGeneratePin: vi.fn(),
    removeAllListeners: vi.fn(),
    registerHost: vi.fn(),
    disconnectRelay: vi.fn(),
    generatePin: vi.fn(),
    getMessageHistory: vi.fn(),
    sendMessage: vi.fn(),
  };

  beforeEach(() => {
    listeners = new Map();
    trayCallback = null;
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    electronAPI.isFirstLaunch.mockResolvedValue(false);
    electronAPI.markFirstLaunchDone.mockResolvedValue(undefined);
    electronAPI.localRelayGetState.mockResolvedValue({ status: 'stopped' });
    electronAPI.getSystemInfo.mockResolvedValue({ hostname: 'HOST-A', platform: 'win32', arch: 'x64', appVersion: '3.0.0' });
    electronAPI.getSettings.mockResolvedValue({ theme: 'dark', relayUrl: 'ws://relay.local:3002/ws' });
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true, lastPongAt: Date.now() });
    electronAPI.listClients.mockResolvedValue([
      { clientId: 'c1', sessionId: 's1', label: '手机', lastSeenAt: 1, online: true, isTrusted: false },
    ]);
    electronAPI.listDirectories.mockResolvedValue([]);
    electronAPI.getRelayServerInfo.mockResolvedValue({ reachable: true, version: '1.2.0' });
    electronAPI.getUpdateStatus.mockResolvedValue({ state: 'idle' });
    electronAPI.getRelayLatency.mockResolvedValue(42);
    electronAPI.registerHost.mockResolvedValue({ success: true });
    electronAPI.disconnectRelay.mockResolvedValue({ success: true });
    electronAPI.generatePin.mockResolvedValue({ success: true, data: { pin: 'ABCD2345', expiresAt: Math.floor(Date.now() / 1000) + 300 } });
    electronAPI.getMessageHistory.mockResolvedValue([]);
    electronAPI.sendMessage.mockResolvedValue({ success: true });

    const reg = (key: string) => (cb: (data: any) => void) => {
      listeners.set(key, cb);
      return () => {};
    };
    electronAPI.onConnectionStatus.mockImplementation(reg('event:connection-status'));
    electronAPI.onClientJoined.mockImplementation(reg('event:client-joined'));
    electronAPI.onNewMessage.mockImplementation(reg('event:new-message'));
    electronAPI.onUpdateStatus.mockImplementation(reg('event:update-status'));
    electronAPI.onTrayGeneratePin.mockImplementation((cb: () => void) => {
      trayCallback = cb;
      return () => { trayCallback = null; };
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = electronAPI;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    host?.remove();
    host = null;
    document.body.innerHTML = '';
  });

  async function settle(rounds = 4): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    }
  }

  async function renderApp(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(<App />); });
    await settle();
    return host;
  }

  function emitStatus(payload: Record<string, unknown>): Promise<void> {
    return act(async () => {
      listeners.get('event:connection-status')?.(payload);
    });
  }

  it('异常断开显示重连中并保留在线会话数，身份恢复与手动断开分别处理', async () => {
    const container = await renderApp();
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe('主机已就绪，可远程访问');

    await emitStatus({ status: 'reconnecting' });
    expect(container.querySelector('#host-availability-heading')?.textContent).toContain('正在自动重连');
    expect(container.textContent).toContain('RTT');
    expect(container.textContent).not.toContain('点击「连接到 Relay 服务器」完成注册');

    // 切到共享目录后，侧栏底部仍能看到主机存在感
    await act(async () => {
      (Array.from(container.querySelectorAll('nav button')).find((b) => b.textContent?.includes('共享目录')) as HTMLElement).click();
    });
    await settle();
    const presence = container.querySelector('aside button[title="查看主机连接详情"]') as HTMLButtonElement;
    expect(presence).toBeTruthy();
    expect(presence.textContent).toContain('本机服务');
    expect(presence.textContent).toContain('重连中');

    await emitStatus({ status: 'auth_recovering' });
    await act(async () => { presence.click(); });
    await settle();
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe('连接凭证需要更新，正在恢复…');

    await emitStatus({ status: 'connected' });
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe('主机已就绪，可远程访问');
  });

  it('中继地址显示为 WS 明文提示，PIN 可隐藏但仍能复制完整 8 位', async () => {
    const container = await renderApp();
    expect(container.textContent).toContain('relay.local:3002');
    expect(container.textContent).toContain('WS 明文连接');

    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '生成连接码')!.click();
    });
    await settle();
    expect(container.textContent).toContain('ABCD');

    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('隐藏连接码'))!.click();
    });
    expect(container.textContent).not.toContain('ABCD');
    expect(container.textContent).toContain('••••');

    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('复制连接码'))!.click();
    });
    expect(writeText).toHaveBeenCalledWith('ABCD2345');
  });

  it('托盘生成连接码动作与 Ctrl+数字快捷键工作', async () => {
    const container = await renderApp();
    await act(async () => {
      (Array.from(container.querySelectorAll('nav button')).find((b) => b.textContent?.includes('设置')) as HTMLElement).click();
    });
    await settle();

    await act(async () => { trayCallback?.(); });
    await settle();
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe('主机已就绪，可远程访问');
    expect(electronAPI.generatePin).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true }));
    });
    await settle();
    expect(document.querySelector('h1')?.textContent).toContain('共享目录');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }));
    });
    await settle();
    expect(container.querySelector('#main-content')?.textContent).toContain('通用');
  });

  it('更新横幅防重复下载，立即安装需二次确认，StatusDot 不作为独立 live region', async () => {
    const { StatusDot } = await import('../src/renderer/components/ui/StatusDot');
    const dotHost = document.createElement('div');
    document.body.appendChild(dotHost);
    const dotRoot = createRoot(dotHost);
    await act(async () => { dotRoot.render(<StatusDot status="online" label="在线" />); });
    expect(dotHost.querySelector('[role="status"]')).toBeNull();
    expect(dotHost.textContent).toBe('在线');
    await act(async () => { dotRoot.render(<StatusDot status="error" />); });
    expect(dotHost.textContent).toBe('错误');
    await act(async () => { dotRoot.unmount(); });
    dotHost.remove();

    electronAPI.getUpdateStatus.mockResolvedValue({ state: 'downloaded', version: '3.1.0' });
    const downloadUpdate = vi.fn().mockResolvedValue({ success: true });
    const installUpdate = vi.fn();
    Object.assign(electronAPI, { downloadUpdate, installUpdate });
    const container = await renderApp();
    expect(container.textContent).toContain('3.1.0');

    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '立即安装')!.click();
    });
    expect(installUpdate).not.toHaveBeenCalled();
    expect(container.textContent).toContain('重启并安装 v3.1.0？');
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '退出并安装')!.click();
    });
    expect(installUpdate).toHaveBeenCalledTimes(1);

    electronAPI.getUpdateStatus.mockResolvedValue({ state: 'available', version: '3.2.0' });
    await act(async () => { root!.unmount(); });
    root = createRoot(host!);
    await act(async () => { root!.render(<App />); });
    await settle();
    const dlBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('下载更新')) as HTMLButtonElement;
    await act(async () => { dlBtn.click(); dlBtn.click(); });
    expect(downloadUpdate).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('正在准备下载…');
  });
});
