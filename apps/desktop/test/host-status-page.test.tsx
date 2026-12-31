// @vitest-environment happy-dom
/**
 * Desktop 主机状态页信息层级测试（RB-UX-015）。
 *
 * 覆盖验收判据：
 * - 第一层只呈现可用性、客户端摘要与当前状态的主操作；
 * - 版本、本机硬件、延迟与中继检查结果收进默认折叠的「主机信息与诊断」；
 * - 离线 / 连接中 / 错误（含 Relay 不可达与可达未注册）状态都有原因与下一步；
 * - PIN 生成有加载态、失败提示；展示有效期与一次性说明；
 * - 复制失败有可见反馈并可重试；到期后清除数字并显示过期状态，可重新生成。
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

describe('Desktop 主机状态页', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let listeners: Map<string, (data: any) => void>;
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
    removeAllListeners: vi.fn(),
    registerHost: vi.fn(),
    disconnectRelay: vi.fn(),
    generatePin: vi.fn(),
    getMessageHistory: vi.fn(),
    sendMessage: vi.fn(),
  };

  beforeEach(() => {
    listeners = new Map();
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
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
    electronAPI.getRelayStatus.mockResolvedValue({ connected: false });
    electronAPI.listClients.mockResolvedValue(CLIENTS.map((c) => ({ ...c })));
    electronAPI.listDirectories.mockResolvedValue([]);
    electronAPI.getRelayServerInfo.mockResolvedValue({ reachable: true, version: '1.1.0' });
    electronAPI.getUpdateStatus.mockResolvedValue({ state: 'idle' });
    electronAPI.getRelayLatency.mockResolvedValue(12);
    electronAPI.registerHost.mockResolvedValue({ success: true });
    electronAPI.disconnectRelay.mockResolvedValue(undefined);
    electronAPI.generatePin.mockResolvedValue({ success: false, error: '尚未配置' });
    electronAPI.getMessageHistory.mockResolvedValue([]);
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
    vi.useRealTimers();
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

  function findButton(container: HTMLElement, text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes(text));
    if (!button) throw new Error(`button not found: ${text}`);
    return button;
  }

  function availabilitySection(container: HTMLElement): HTMLElement {
    const heading = container.querySelector('#host-availability-heading');
    if (!heading) throw new Error('availability heading missing');
    return heading.closest('section') as HTMLElement;
  }

  function diagnostics(container: HTMLElement): HTMLDetailsElement {
    const details = container.querySelector('details');
    if (!details) throw new Error('diagnostics details missing');
    return details;
  }

  async function emitConnection(status: string): Promise<void> {
    const handler = listeners.get('event:connection-status');
    if (!handler) throw new Error('event:connection-status listener missing');
    await act(async () => {
      handler({ status });
    });
    await settle(2);
  }

  it('离线时首屏只呈现可用性与主操作，版本和硬件信息收进默认折叠的诊断区', async () => {
    const container = await renderApp();
    const primary = availabilitySection(container);

    expect(container.querySelector('#host-availability-heading')?.textContent).toBe('尚未连接到中继服务器');
    expect(primary.textContent).toContain('点击「连接到 Relay 服务器」完成注册');
    expect(primary.textContent).toMatch(/在线客户端\s*0\s*个/);
    expect(findButton(primary, '连接到 Relay 服务器')).toBeTruthy();
    expect(findButton(primary, '打开设置')).toBeTruthy();
    expect(primary.textContent).not.toContain('v2.2.0');
    expect(primary.textContent).not.toContain('DESKTOP-TEST');
    expect(primary.textContent).not.toContain('延迟');
    expect(container.textContent).not.toContain('生成连接码');

    const info = diagnostics(container);
    expect(info.open).toBe(false);
    expect(info.textContent).toContain('主机信息与诊断');
    expect(info.textContent).toContain('中继可达性');
    expect(info.textContent).toContain('v2.2.0');
    expect(info.textContent).toContain('v1.1.0');
    expect(info.textContent).toContain('DESKTOP-TEST');
    expect(info.textContent).toContain('Windows x64');
    expect(info.textContent).toContain('Windows 11');
    expect(info.textContent).toMatch(/最近检查\s*\d{2}:\d{2}:\d{2}/);
  });

  it('已连接时展示客户端摘要与生成连接码主操作，诊断区可重新检查', async () => {
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    const container = await renderApp();
    const primary = availabilitySection(container);

    expect(container.querySelector('#host-availability-heading')?.textContent).toBe(
      '主机已就绪，可远程访问',
    );
    expect(primary.textContent).toContain('主机已注册到 Relay');
    expect(primary.textContent).toMatch(/在线客户端\s*2\s*个/);
    expect(primary.textContent).toContain('共 3 个会话');
    expect(findButton(primary, '断开连接')).toBeTruthy();
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes('连接到 Relay 服务器'))).toBe(false);

    const pinSection = container
      .querySelector('#pin-section-heading')
      ?.closest('section') as HTMLElement;
    expect(pinSection).toBeTruthy();
    expect(pinSection.textContent).toContain('一次性 PIN 码（5 分钟内有效）');
    expect(findButton(pinSection, '生成连接码')).toBeTruthy();
    expect(primary.textContent).not.toContain('延迟');
    expect(pinSection.textContent).not.toContain('v2.2.0');

    const info = diagnostics(container);
    expect(info.open).toBe(false);
    expect(info.textContent).toContain('延迟');
    expect(info.textContent).toContain('版本');

    // 折叠中的诊断区仍可手动重新检查中继
    const callsBefore = electronAPI.getRelayServerInfo.mock.calls.length;
    electronAPI.getRelayServerInfo.mockResolvedValue({
      reachable: false,
      error: '无法连接中继服务器',
    });
    const recheck = findButton(info, '重新检查');
    // <details> 关闭时按钮不在可见区域，但 DOM 存在；直接触发其点击
    await act(async () => {
      recheck.click();
    });
    await settle(2);
    expect(electronAPI.getRelayServerInfo.mock.calls.length).toBe(callsBefore + 1);
    expect(info.textContent).toContain('不可达');
    expect(info.textContent).toContain('无法连接中继服务器');
  });

  it('连接中与注册失败显示可行动原因，重试按钮可再次发起连接', async () => {
    let resolveRegister: ((value: any) => void) | null = null;
    electronAPI.registerHost.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRegister = resolve;
        }),
    );
    const container = await renderApp();

    await act(async () => {
      findButton(container, '连接到 Relay 服务器').click();
    });
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe(
      '正在连接 Relay…',
    );
    const connectingButton = findButton(container, '连接中…');
    expect(connectingButton.disabled).toBe(true);

    await act(async () => {
      resolveRegister!({ success: false });
    });
    await settle();

    expect(container.querySelector('#host-availability-heading')?.textContent).toBe(
      '无法连接到 Relay',
    );
    expect(availabilitySection(container).textContent).toContain(
      '主机与 Relay 之间的连接出现异常',
    );
    expect(findButton(container, '打开设置')).toBeTruthy();

    electronAPI.registerHost.mockResolvedValue({ success: true });
    await act(async () => {
      findButton(container, '重试连接').click();
    });
    await settle();
    expect(electronAPI.registerHost).toHaveBeenCalledTimes(2);
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe(
      '主机已就绪，可远程访问',
    );
  });

  it('Relay 不可达时与主机未注册区分说明，断开连接后回到未连接状态', async () => {
    electronAPI.getRelayServerInfo.mockResolvedValue({
      reachable: false,
      error: '无法连接中继服务器',
    });
    const container = await renderApp();
    expect(availabilitySection(container).textContent).toContain(
      '当前无法访问配置的 Relay 服务器',
    );

    await emitConnection('error');
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe(
      '中继服务器不可达',
    );
    expect(availabilitySection(container).textContent).toContain('无法访问中继服务器');
    expect(findButton(container, '重试连接')).toBeTruthy();
    expect(findButton(container, '打开设置')).toBeTruthy();

    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    await emitConnection('connected');
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe(
      '主机已就绪，可远程访问',
    );

    await act(async () => {
      findButton(container, '断开连接').click();
    });
    await settle();
    // 断开连接前需二次确认（会中断在线远程会话）
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('断开与 Relay 的连接');
    expect(dialog.textContent).toContain('会话与配对关系仍会保留');
    expect(electronAPI.disconnectRelay).not.toHaveBeenCalled();
    await act(async () => {
      findButton(dialog, '断开连接').click();
    });
    await settle();
    expect(electronAPI.disconnectRelay).toHaveBeenCalledTimes(1);
    // Relay 仍不可达时未连接态区分说明，但主按钮回到「连接到 Relay 服务器」
    expect(container.querySelector('#host-availability-heading')?.textContent).toBe(
      '中继服务器当前不可达',
    );
    expect(findButton(container, '连接到 Relay 服务器')).toBeTruthy();
    expect(container.textContent).not.toContain('生成连接码');
  });

  it('生成连接码显示加载态与失败信息，成功后展示数字、有效期与一次性说明', async () => {
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    let resolvePin: ((value: any) => void) | null = null;
    electronAPI.generatePin.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePin = resolve;
        }),
    );
    const container = await renderApp();
    const pinSection = container
      .querySelector('#pin-section-heading')
      ?.closest('section') as HTMLElement;

    await act(async () => {
      findButton(pinSection, '生成连接码').click();
    });
    const generating = findButton(pinSection, '生成中…');
    expect(generating.disabled).toBe(true);
    await act(async () => {
      generating.click();
    });
    expect(electronAPI.generatePin).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePin!({ success: false, error: '生成服务暂不可用' });
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('生成服务暂不可用');
    expect(findButton(pinSection, '生成连接码').disabled).toBe(false);

    electronAPI.generatePin.mockResolvedValue({
      success: true,
      data: {
        pin: 'ABCD1234',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    });
    await act(async () => {
      findButton(pinSection, '生成连接码').click();
    });
    await settle();

    expect(pinSection.textContent).toContain('ABCD');
    expect(pinSection.textContent).toContain('1234');
    expect(pinSection.textContent).toContain('一次性连接码已就绪');
    expect(pinSection.textContent).toContain('后失效');
    expect(pinSection.textContent).toContain('此连接码仅可使用一次，过期后请重新生成。');
    expect(findButton(pinSection, '重新生成连接码')).toBeTruthy();
    expect(findButton(pinSection, '复制连接码')).toBeTruthy();
  });

  it('复制失败提示手动复制，重试成功后给出可访问的复制反馈', async () => {
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    electronAPI.generatePin.mockResolvedValue({
      success: true,
      data: {
        pin: 'WXYZ9876',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    });
    const container = await renderApp();
    const pinSection = container
      .querySelector('#pin-section-heading')
      ?.closest('section') as HTMLElement;
    await act(async () => {
      findButton(pinSection, '生成连接码').click();
    });
    await settle();

    writeText.mockRejectedValueOnce(new Error('denied'));
    await act(async () => {
      findButton(pinSection, '复制连接码').click();
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '复制失败，请选中连接码后手动复制',
    );
    expect(pinSection.textContent).toContain('WXYZ');
    expect(findButton(pinSection, '复制连接码')).toBeTruthy();

    await act(async () => {
      findButton(pinSection, '复制连接码').click();
    });
    await settle();
    expect(writeText).toHaveBeenLastCalledWith('WXYZ9876');
    expect(findButton(pinSection, '已复制！')).toBeTruthy();
    expect(pinSection.querySelector('[role="status"][aria-live="polite"]')?.textContent).toBe(
      '连接码已复制到剪贴板',
    );
    expect(pinSection.querySelector('[role="alert"]')).toBeNull();
  });

  it('连接码到期后立即清除数字并显示过期状态，可重新生成', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    electronAPI.generatePin.mockResolvedValue({
      success: true,
      data: {
        pin: 'ABCD1234',
        expiresAt: Date.now() / 1000 + 1,
      },
    });
    const container = await renderApp();
    const pinSection = container
      .querySelector('#pin-section-heading')
      ?.closest('section') as HTMLElement;
    await act(async () => {
      findButton(pinSection, '生成连接码').click();
    });
    await settle(2);
    expect(pinSection.textContent).toContain('ABCD');

    await act(async () => {
      vi.advanceTimersByTime(1100);
    });
    expect(pinSection.textContent).not.toContain('ABCD');
    expect(pinSection.textContent).not.toContain('1234');
    expect(pinSection.querySelector('[role="status"]')?.textContent).toContain(
      '连接码已过期，已清除失效数字，请重新生成。',
    );
    expect(findButton(pinSection, '重新生成连接码')).toBeTruthy();

    electronAPI.generatePin.mockResolvedValue({
      success: true,
      data: {
        pin: 'EFGH5678',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    });
    await act(async () => {
      findButton(pinSection, '重新生成连接码').click();
    });
    await settle(2);
    expect(pinSection.textContent).toContain('EFGH');
    expect(pinSection.textContent).not.toContain('连接码已过期');
  });
  it('首次启动且未连接 Relay 时显示引导弹窗', async () => {
    electronAPI.isFirstLaunch.mockResolvedValue(true);
    electronAPI.getRelayStatus.mockResolvedValue({ connected: false });
    const container = await renderApp();

    expect(container.querySelector('#first-launch-title')?.textContent).toContain('欢迎使用 RemoteBridge');
    expect(electronAPI.markFirstLaunchDone).not.toHaveBeenCalled();
  });

  it('首次启动时已连接 Relay 则不弹出引导并静默完成首次启动标记', async () => {
    electronAPI.isFirstLaunch.mockResolvedValue(true);
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    const container = await renderApp();

    expect(container.querySelector('#first-launch-title')).toBeNull();
    expect(electronAPI.markFirstLaunchDone).toHaveBeenCalledTimes(1);
  });

  it('身份恢复中提供重试、打开设置与断开入口', async () => {
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    const container = await renderApp();
    await emitConnection('auth_recovering');

    expect(container.querySelector('#host-availability-heading')?.textContent).toBe(
      '连接凭证需要更新，正在恢复…',
    );
    expect(findButton(container, '重试连接')).toBeTruthy();
    expect(findButton(container, '打开设置')).toBeTruthy();
    expect(findButton(container, '断开连接')).toBeTruthy();

    electronAPI.registerHost.mockClear();
    await act(async () => {
      findButton(container, '重试连接').click();
    });
    await settle(2);
    expect(electronAPI.registerHost).toHaveBeenCalledTimes(1);
  });
});
