import { Tray, Menu, nativeImage, app } from 'electron';
import path from 'path';
import { getMainWindow, setAppQuitting } from './window';
import { describeHostRelayState, type HostRelayConnectionState } from '@remotebridge/shared';

let tray: Tray | null = null;
let currentState: HostRelayConnectionState = 'connecting';
// 在线客户端集合：按 clientId 去重，重连替换（4002）与重同步快照不会重复计数
const onlineClients = new Set<string>();

// 托盘状态文案与桌面/Web 端共用同一套连接状态词汇
function statusLineFor(state: HostRelayConnectionState): string {
  return describeHostRelayState(state).label;
}

function showMainWindow(): void {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ===== 创建托盘图标 =====
// 使用 resources/icon.png 作为托盘图标（比 SVG buffer 更可靠）
function createTrayIcon(): Electron.NativeImage {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.join(app.getAppPath(), 'resources', 'icon.png');
  const image = nativeImage.createFromPath(iconPath);
  // 缩放到系统托盘标准尺寸（Windows 16x16，macOS 18x18）
  return image.resize({ width: 16, height: 16 });
}

// ===== 构建右键菜单（按当前连接状态动态刷新，禁用的操作不再误导用户） =====
function buildContextMenu(): Electron.Menu {
  const canPair = currentState === 'connected';
  const statusLine = statusLineFor(currentState);
  return Menu.buildFromTemplate([
    {
      label: canPair ? `状态：${statusLine} · ${onlineClients.size} 个在线设备` : `状态：${statusLine}`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '显示主窗口',
      click: showMainWindow,
    },
    {
      label: '生成连接码',
      enabled: canPair,
      click: () => {
        showMainWindow();
        getMainWindow()?.webContents.send('tray:generate-pin');
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        // 必须传 true：无参调用会把 isQuitting 置为 undefined（falsy），
        // "最小化到托盘"开启时 close 事件会拦截窗口关闭，应用永远退不掉
        setAppQuitting(true);
        app.quit();
      },
    },
  ]);
}

function refreshTray(): void {
  if (!tray || tray.isDestroyed()) return;
  tray.setContextMenu(buildContextMenu());
  const suffix = currentState === 'connected' && onlineClients.size > 0
    ? `${statusLineFor(currentState)}（${onlineClients.size} 个在线）`
    : statusLineFor(currentState);
  tray.setToolTip(`RemoteBridge Host — ${suffix}`);
}

// ===== 初始化托盘 =====
export function initTray(): Tray {
  const icon = createTrayIcon();
  tray = new Tray(icon);
  tray.setToolTip('RemoteBridge Host — 启动中');
  refreshTray();

  // 点击托盘图标显示窗口（恢复最小化状态并前置，而不是只做 show()）
  tray.on('click', showMainWindow);

  return tray;
}

// ===== 更新托盘连接状态（重建上下文菜单的可用项与状态摘要） =====
export function updateTrayStatus(status: HostRelayConnectionState): void {
  currentState = status;
  // 离开 connected 后清空在线集合；重连成功时由 Relay 的 resync 快照或新的 CLIENT_JOINED 重建
  if (status !== 'connected') onlineClients.clear();
  refreshTray();
}

// ===== 更新托盘上的在线会话集合（按 clientId 去重，供后台运行时快速查看） =====
export function trayClientJoined(clientId: string): void {
  if (!clientId) return;
  const sizeBefore = onlineClients.size;
  onlineClients.add(clientId);
  if (onlineClients.size !== sizeBefore && tray && !tray.isDestroyed()) refreshTray();
}

export function trayClientLeft(clientId: string): void {
  if (!onlineClients.delete(clientId)) return;
  if (tray && !tray.isDestroyed()) refreshTray();
}

// ===== 获取托盘实例 =====
export function getTray(): Tray | null {
  return tray;
}
