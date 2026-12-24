import { BrowserWindow, Notification } from 'electron';

interface FocusableWindow {
  isFocused?: () => boolean;
  isMinimized?: () => boolean;
  restore?: () => void;
  show?: () => void;
  focus?: () => void;
}

function bringMainWindowToFront(getWindows: () => FocusableWindow[]): void {
  const win = getWindows()[0];
  if (!win) return;
  if (win.isMinimized?.()) win.restore?.();
  win.show?.();
  win.focus?.();
}

/**
 * 后台通知（Native Notification Semantics / Non-intrusive Background Operations）：
 * - 主窗口已被用户聚焦时不弹 OS 通知（界面本身已有徽标/提示），避免重复打扰；
 * - 正文不写完整本地文件路径（锁屏/通知中心可能对外可见）；
 * - 点击通知把主窗口恢复并带到前台，而不是无动作。
 */
export function notifyWhenUnfocused(
  title: string,
  body: string,
  deps: {
    getWindows?: () => FocusableWindow[];
    isSupported?: () => boolean;
    create?: (options: { title: string; body: string }) => { on?: (evt: string, cb: () => void) => void; show: () => void };
  } = {},
): boolean {
  const getWindows = deps.getWindows ?? (() => BrowserWindow.getAllWindows());
  const isSupported = deps.isSupported ?? (() => Notification.isSupported());
  const create = deps.create ?? ((opts: { title: string; body: string }) => new Notification(opts));

  if (getWindows().some((w) => w.isFocused?.())) return false;
  if (!isSupported()) return false;

  const n = create({ title, body });
  n.on?.('click', () => bringMainWindowToFront(getWindows));
  n.show();
  return true;
}
