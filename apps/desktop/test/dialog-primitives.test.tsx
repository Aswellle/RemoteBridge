// @vitest-environment happy-dom
/**
 * Desktop Dialog / ConfirmDialog 原语与迁移验收（RB-UX-020）。
 *
 * 覆盖验收判据：
 * - 首次引导模态使用统一 Dialog：初始焦点、Tab 圈闭、Escape/遮罩关闭与焦点恢复；
 * - 吊销会话不再调用 window.confirm，改用 ConfirmDialog 说明后果，确认按钮为
 *   「吊销并断开」，失败留在框内可重试，成功后关闭并刷新列表；
 * - busy 时禁用关闭与重复提交；不可吊销状态有可见原因；
 * - Dialog 键盘、关闭、焦点恢复行为统一。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/renderer/App';
import { Dialog, ConfirmDialog } from '../src/renderer/components/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Root[] = [];

function mount(container: HTMLElement, ui: React.ReactElement): Root {
  const root = createRoot(container);
  mountedRoots.push(root);
  act(() => {
    root.render(ui);
  });
  return root;
}

function unmountAll(): void {
  for (const root of mountedRoots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
}

function pressKey(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const target = (document.activeElement as HTMLElement | null) ?? document;
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent?.trim() === text || b.textContent?.includes(text),
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

describe('Desktop Dialog / ConfirmDialog 原语', () => {
  afterEach(() => {
    unmountAll();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('Dialog 打开时聚焦首个可聚焦元素，Tab 圈闭，Escape 关闭并归还焦点', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const triggerRef = useRef<HTMLButtonElement>(null);
      return (
        <div>
          <button ref={triggerRef} onClick={() => setOpen(true)}>
            打开对话框
          </button>
          {open && (
            <Dialog
              onClose={() => setOpen(false)}
              ariaLabel="测试对话框"
              returnFocusRef={triggerRef}
              className="p-6"
            >
              <button>第一项</button>
              <button>第二项</button>
            </Dialog>
          )}
        </div>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    mount(host, <Harness />);

    const trigger = buttonByText(host, '打开对话框');
    trigger.focus();
    act(() => {
      trigger.click();
    });

    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-label')).toBe('测试对话框');

    const first = buttonByText(dialog, '第一项');
    const second = buttonByText(dialog, '第二项');
    expect(document.activeElement).toBe(first);

    second.focus();
    const tabEvent = pressKey('Tab');
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    const shiftTabEvent = pressKey('Tab', { shiftKey: true });
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(second);

    act(() => {
      pressKey('Escape');
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('Dialog 点击遮罩关闭，busy 时阻止 Escape 与遮罩关闭', () => {
    function Harness({ busy }: { busy: boolean }) {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <button onClick={() => setOpen(true)}>打开</button>
          {open && (
            <Dialog onClose={() => setOpen(false)} ariaLabel="忙碌对话框" busy={busy} className="p-6">
              <button>动作</button>
            </Dialog>
          )}
        </div>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = mount(host, <Harness busy={false} />);

    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    const overlay = dialog.parentElement as HTMLElement;
    act(() => {
      overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    act(() => {
      root.render(<Harness key="busy" busy />);
    });
    const busyDialog = host.querySelector('[role="dialog"]') as HTMLElement;
    const busyOverlay = busyDialog.parentElement as HTMLElement;
    act(() => {
      busyOverlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      pressKey('Escape');
    });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('ConfirmDialog 危险操作默认聚焦取消，显示错误与 busy，并归还焦点', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    function Harness({
      open,
      busy = false,
      error = null,
      tone = 'danger',
    }: {
      open: boolean;
      busy?: boolean;
      error?: string | null;
      tone?: 'default' | 'danger';
    }) {
      const triggerRef = useRef<HTMLButtonElement>(null);
      return (
        <div>
          <button ref={triggerRef}>触发按钮</button>
          {open && (
            <ConfirmDialog
              title="清理暂存？"
              description="清理后无法恢复。"
              confirmLabel="确认清理"
              busyLabel="清理中…"
              tone={tone}
              busy={busy}
              error={error}
              onConfirm={onConfirm}
              onCancel={onCancel}
              returnFocusRef={triggerRef}
            />
          )}
        </div>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = mount(host, <Harness open />);

    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    const titleId = dialog.getAttribute('aria-labelledby');
    const descId = dialog.getAttribute('aria-describedby');
    expect(titleId).toBeTruthy();
    expect(descId).toBeTruthy();
    expect(document.getElementById(titleId!)?.textContent).toBe('清理暂存？');
    expect(document.getElementById(descId!)?.textContent).toBe('清理后无法恢复。');

    const cancel = buttonByText(dialog, '取消');
    const confirm = buttonByText(dialog, '确认清理');
    // 危险操作初始焦点落在取消，避免 Enter 直接触发破坏性操作
    expect(document.activeElement).toBe(cancel);

    // Tab 圈闭：取消 Shift+Tab 跳到确认，确认 Tab 回到取消
    pressKey('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    pressKey('Tab');
    expect(document.activeElement).toBe(cancel);

    // 失败态：错误留在对话框内、可重试
    act(() => {
      root.render(<Harness open error="清理失败，请重试" />);
    });
    const alert = dialog.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('清理失败，请重试');

    // busy：按钮禁用、Escape 不关闭、遮罩不关闭
    act(() => {
      root.render(<Harness open busy error="清理失败，请重试" />);
    });
    expect(buttonByText(dialog, '取消').disabled).toBe(true);
    expect(buttonByText(dialog, '清理中…').disabled).toBe(true);
    act(() => {
      pressKey('Escape');
    });
    expect(onCancel).not.toHaveBeenCalled();
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    act(() => {
      (dialog.parentElement as HTMLElement).dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      );
    });
    expect(onCancel).not.toHaveBeenCalled();

    // 确认按钮触发回调；正常态非危险默认聚焦确认
    act(() => {
      root.render(<Harness open tone="default" />);
    });
    const defaultConfirm = buttonByText(dialog, '确认清理');
    expect(document.activeElement).toBe(defaultConfirm);
    act(() => {
      defaultConfirm.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // 关闭后焦点归还 returnFocusRef
    act(() => {
      root.render(<Harness open={false} />);
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(buttonByText(host, '触发按钮'));
  });
});

describe('Desktop 首次引导与吊销会话迁移', () => {
  let host: HTMLDivElement | null = null;
  let listeners: Map<string, (data: any) => void>;
  let confirmSpy: ReturnType<typeof vi.fn>;

  const CLIENTS = [
    {
      clientId: 'client-a',
      sessionId: 'session-a',
      label: '设备 A',
      lastSeenAt: 1,
      online: true,
      isTrusted: true,
    },
    {
      clientId: 'client-b',
      sessionId: null,
      label: '设备 B',
      lastSeenAt: 1,
      online: false,
      isTrusted: false,
    },
  ];

  const electronAPI = {
    isFirstLaunch: vi.fn(),
    markFirstLaunchDone: vi.fn(),
    localRelayGetState: vi.fn(),
    getSystemInfo: vi.fn(),
    getSettings: vi.fn(),
    getRelayStatus: vi.fn(),
    listClients: vi.fn(),
    listDirectories: vi.fn(),
    getAccessLogs: vi.fn(),
    revokeClient: vi.fn(),
    trustClient: vi.fn(),
    getRelayServerInfo: vi.fn(),
    getUpdateStatus: vi.fn(),
    onUpdateStatus: vi.fn(),
    getRelayLatency: vi.fn(),
    onConnectionStatus: vi.fn(),
    onClientJoined: vi.fn(),
    onNewMessage: vi.fn(),
    removeAllListeners: vi.fn(),
    localRelayGetConfig: vi.fn(),
    onLocalRelayStatus: vi.fn(),
    onLocalRelayLog: vi.fn(),
    getUploadPaths: vi.fn(),
    getTrustInfo: vi.fn(),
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
    confirmSpy = vi.fn(() => true);
    Object.defineProperty(window, 'confirm', { value: confirmSpy, configurable: true });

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
    electronAPI.getSettings.mockResolvedValue({
      relayUrl: 'ws://127.0.0.1:3002/ws',
      relayApiUrl: 'http://127.0.0.1:3002/api/v1',
      autoStart: false,
      minimizeToTray: true,
      theme: 'dark',
      connectionMode: 'custom',
      transferPolicy: 'auto',
      cloudAvailable: false,
    });
    electronAPI.localRelayGetConfig.mockResolvedValue({ port: 3002, autoStart: false });
    electronAPI.onLocalRelayStatus.mockReturnValue(undefined);
    electronAPI.onLocalRelayLog.mockReturnValue(undefined);
    electronAPI.getUploadPaths.mockResolvedValue({
      success: true,
      data: {
        paths: {
          images: 'D:\\RemoteBridge\\images',
          videos: 'D:\\RemoteBridge\\videos',
          documents: 'D:\\RemoteBridge\\documents',
          archives: 'D:\\RemoteBridge\\archives',
          markdown: 'D:\\RemoteBridge\\markdown',
        },
        defaults: {
          images: 'D:\\RemoteBridge\\images',
          videos: 'D:\\RemoteBridge\\videos',
          documents: 'D:\\RemoteBridge\\documents',
          archives: 'D:\\RemoteBridge\\archives',
          markdown: 'D:\\RemoteBridge\\markdown',
        },
      },
    });
    electronAPI.getTrustInfo.mockResolvedValue({
      systemStoreMerged: false,
      systemStoreError: null,
      systemStoreCount: 0,
      defaultCount: 0,
      extraCertPath: null,
      extraCert: null,
      extraCertCount: 0,
      extraCertError: null,
      fromEnvironment: false,
      caApiAvailable: true,
      extraCertExpired: false,
    });
    electronAPI.getRelayStatus.mockResolvedValue({ connected: true });
    electronAPI.listClients.mockResolvedValue(CLIENTS.map((c) => ({ ...c })));
    electronAPI.listDirectories.mockResolvedValue([]);
    electronAPI.getAccessLogs.mockResolvedValue([]);
    electronAPI.revokeClient.mockResolvedValue({ success: true });
    electronAPI.trustClient.mockResolvedValue({ success: true });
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
    electronAPI.onUpdateStatus.mockImplementation((cb: (data: any) => void) => {
      listeners.set('event:update-status', cb);
      return () => {};
    });
    electronAPI.removeAllListeners.mockImplementation((channel: string) => {
      listeners.delete(channel);
    });

    (window as unknown as { electronAPI: unknown }).electronAPI = electronAPI;
  });

  afterEach(async () => {
    for (const root of mountedRoots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    host?.remove();
    host = null;
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  async function settle(rounds = 6): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function renderApp(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    await act(async () => {
      createRoot(host!).render(<App />);
    });
    await settle();
    return host;
  }

  it('首次引导使用 Dialog：初始焦点在主操作，Tab 圈闭，Escape 关闭并记为已完成', async () => {
    electronAPI.isFirstLaunch.mockResolvedValue(true);
    electronAPI.getRelayStatus.mockResolvedValue({ connected: false });
    const container = await renderApp();

    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-labelledby')).toBe('first-launch-title');
    expect(dialog.querySelector('#first-launch-title')?.textContent).toBe('欢迎使用 RemoteBridge');

    const primary = buttonByText(dialog, '去设置配置连接');
    const later = buttonByText(dialog, '稍后');
    expect(document.activeElement).toBe(primary);

    later.focus();
    pressKey('Tab');
    expect(document.activeElement).toBe(primary);
    pressKey('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(later);

    await act(async () => {
      pressKey('Escape');
    });
    await settle(2);

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(electronAPI.markFirstLaunchDone).toHaveBeenCalledTimes(1);
  });

  it('首次引导点击「去设置配置连接」关闭并切换到设置页', async () => {
    electronAPI.isFirstLaunch.mockResolvedValue(true);
    electronAPI.getRelayStatus.mockResolvedValue({ connected: false });
    const container = await renderApp();

    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    await act(async () => {
      buttonByText(dialog, '去设置配置连接').click();
    });
    await settle(3);

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(electronAPI.markFirstLaunchDone).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('立即生效并自动保存');
  });

  it('吊销会话使用 ConfirmDialog：说明后果、取消可关闭、失败留框可重试', async () => {
    const container = await renderApp();
    const nav = container.querySelector('nav') as HTMLElement;
    await act(async () => {
      buttonByText(nav, '已连接客户端').click();
    });
    await settle(4);

    // 不可吊销的设备给出可见原因并关联 aria-describedby
    const disabledRevoke = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((b) => b.textContent?.trim() === '吊销' && b.disabled);
    expect(disabledRevoke).toHaveLength(1);
    const describedBy = disabledRevoke[0].getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain('Relay 不可达');

    const enabledRevoke = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((b) => b.textContent?.trim() === '吊销' && !b.disabled);
    expect(enabledRevoke).toHaveLength(1);

    await act(async () => {
      enabledRevoke[0].click();
    });
    expect(confirmSpy).not.toHaveBeenCalled();

    let dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    const titleId = dialog.getAttribute('aria-labelledby');
    expect(document.getElementById(titleId!)?.textContent).toBe('吊销「设备 A」的会话？');
    expect(dialog.textContent).toContain('立即断开');
    expect(dialog.textContent).toContain('连接码');

    const cancel = buttonByText(dialog, '取消');
    expect(document.activeElement).toBe(cancel);

    // Escape 取消：不调用吊销 IPC，焦点回到触发按钮
    await act(async () => {
      pressKey('Escape');
    });
    await settle(1);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(electronAPI.revokeClient).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(enabledRevoke[0]);

    // 失败：错误显示在框内，对话框保留可重试
    electronAPI.revokeClient.mockResolvedValueOnce({ success: false, error: 'Relay 超时' });
    await act(async () => {
      enabledRevoke[0].click();
    });
    dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    await act(async () => {
      buttonByText(dialog, '吊销并断开').click();
    });
    await settle(3);
    expect(electronAPI.revokeClient).toHaveBeenCalledWith('session-a', 'client-a');
    dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Relay 超时');

    // 重试成功：关闭对话框、提示已生效并刷新列表
    electronAPI.revokeClient.mockResolvedValueOnce({ success: true });
    const callsBefore = electronAPI.listClients.mock.calls.length;
    await act(async () => {
      buttonByText(dialog, '吊销并断开').click();
    });
    await settle(4);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(electronAPI.listClients.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(container.textContent).toContain('已吊销「设备 A」的会话');
  });
});
