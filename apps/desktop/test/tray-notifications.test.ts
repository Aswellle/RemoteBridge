import { describe, expect, it, vi, beforeEach } from 'vitest';

const electronMock = vi.hoisted(() => {
  const buildFromTemplate = vi.fn((template: any[]) => ({ template }));
  const trayInstance = {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    on: vi.fn(),
    isDestroyed: vi.fn(() => false),
  };
  return {
    buildFromTemplate,
    trayInstance,
    Tray: vi.fn(function TrayMock() { return trayInstance; }),
    Menu: { buildFromTemplate },
    nativeImage: { createFromPath: vi.fn(() => ({ resize: vi.fn(() => 'icon-16') })) },
    app: { isPackaged: false, getAppPath: vi.fn(() => '/app'), quit: vi.fn() },
  };
});

const windowMock = vi.hoisted(() => ({
  win: {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { send: vi.fn() },
  },
  getMainWindow: vi.fn(),
  setAppQuitting: vi.fn(),
}));

vi.mock('electron', () => electronMock);
vi.mock('../src/main/window', () => ({
  getMainWindow: windowMock.getMainWindow,
  setAppQuitting: windowMock.setAppQuitting,
}));

import { initTray, updateTrayStatus, trayClientJoined, trayClientLeft } from '../src/main/tray';
import { notifyWhenUnfocused } from '../src/main/notifications';

beforeEach(() => {
  vi.clearAllMocks();
  windowMock.win.isDestroyed.mockReturnValue(false);
  windowMock.win.isMinimized.mockReturnValue(false);
  windowMock.getMainWindow.mockReturnValue(windowMock.win);
});

describe('Desktop 系统托盘生命周期与动态菜单', () => {
  it('连接后可点击「生成连接码」并发送 tray:generate-pin；未连接时该项禁用', () => {
    initTray();
    updateTrayStatus('connected');
    const menu = electronMock.Menu.buildFromTemplate.mock.lastCall?.[0] as Array<{ label?: string; enabled?: boolean; click?: () => void }>;
    const pinItem = menu.find((i) => i.label === '生成连接码')!;
    expect(pinItem.enabled).toBe(true);
    pinItem.click!();
    expect(windowMock.win.show).toHaveBeenCalled();
    expect(windowMock.win.webContents.send).toHaveBeenCalledWith('tray:generate-pin');

    updateTrayStatus('reconnecting');
    const reconnectMenu = electronMock.Menu.buildFromTemplate.mock.lastCall?.[0] as Array<{ label?: string; enabled?: boolean }>;
    expect(reconnectMenu.find((i) => i.label === '生成连接码')?.enabled).toBe(false);
    expect(reconnectMenu[0].label).toContain('重连中');

    updateTrayStatus('error');
    const errorMenu = electronMock.Menu.buildFromTemplate.mock.lastCall?.[0] as Array<{ label?: string }>;
    expect(errorMenu[0].label).toContain('连接异常');
  });

  it('托盘在线设备按 clientId 去重，重连清空后由重同步快照重建', () => {
    initTray();
    updateTrayStatus('reconnecting');
    updateTrayStatus('connected');
    const lastStatusLabel = () =>
      (electronMock.Menu.buildFromTemplate.mock.lastCall?.[0] as Array<{ label?: string }>)[0].label ?? '';

    trayClientJoined('c1');
    trayClientJoined('c1'); // 4002 重连替换会再次收到同一 clientId 的 CLIENT_JOINED
    expect(lastStatusLabel()).toContain('1 个在线设备');

    trayClientJoined('c2');
    expect(lastStatusLabel()).toContain('2 个在线设备');

    trayClientLeft('c1');
    expect(lastStatusLabel()).toContain('1 个在线设备');

    // 断线重连：旧计数清空，重连后由 resync 快照重建而非保留过期值
    updateTrayStatus('reconnecting');
    updateTrayStatus('connected');
    expect(lastStatusLabel()).toContain('0 个在线设备');
    trayClientJoined('c2');
    expect(lastStatusLabel()).toContain('1 个在线设备');
  });

  it('托盘「退出」显式设置 isQuitting(true)，不被最小化到托盘拦截', () => {
    initTray();
    const menu = electronMock.Menu.buildFromTemplate.mock.lastCall?.[0] as Array<{ label?: string; click?: () => void }>;
    menu.find((i) => i.label === '退出')!.click!();
    expect(windowMock.setAppQuitting).toHaveBeenCalledWith(true);
    expect(electronMock.app.quit).toHaveBeenCalled();
  });

  it('后台通知只在窗口未聚焦且系统支持时弹出，点击通知恢复并聚焦窗口，正文不含完整路径', () => {
    const show = vi.fn();
    const handlers: Record<string, () => void> = {};
    const create = vi.fn((_options: { title: string; body: string }) => ({
      on: (evt: string, cb: () => void) => { handlers[evt] = cb; },
      show,
    }));
    const unfocusedWin = { isFocused: () => false, isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() };

    const sent = notifyWhenUnfocused('文件已接收', 'a.pdf 已保存', {
      getWindows: () => [unfocusedWin],
      isSupported: () => true,
      create,
    });
    expect(sent).toBe(true);
    expect(create.mock.calls[0][0].body).not.toContain('/home/user/');
    expect(show).toHaveBeenCalledTimes(1);
    handlers.click?.();
    expect(unfocusedWin.restore).toHaveBeenCalled();
    expect(unfocusedWin.focus).toHaveBeenCalled();

    // 窗口已聚焦时不打扰用户
    expect(notifyWhenUnfocused('t', 'b', { getWindows: () => [{ isFocused: () => true }], isSupported: () => true, create })).toBe(false);
    // 系统不支持通知时不报错
    expect(notifyWhenUnfocused('t', 'b', { getWindows: () => [unfocusedWin], isSupported: () => false, create })).toBe(false);
  });
});
