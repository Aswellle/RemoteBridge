import { BrowserWindow, Tray } from 'electron';
import { pathToFileURL } from 'url';
import path from 'path';
import { config } from './config/store';

// ===== 导出的窗口实例 =====
let mainWindow: BrowserWindow | null = null;
// 托盘实例持有者：不保留引用时 Tray 会被 GC 回收、托盘图标消失。
// 只在 createTray 内赋值，不读取属预期（不要按「未使用变量」删除）
let _trayRef: Tray | null = null;

// 用于最小化到托盘的状态标记
let isQuitting = false;
export function setAppQuitting(val: boolean) { isQuitting = val; }
export function getAppQuitting() { return isQuitting; }

// ===== 安全响应头 (P1-11) =====
// 渲染端是本地打包的 React 应用,不需要加载第三方脚本/样式/iframe;
// connect-src 'self' 足够,因为渲染端只通过 IPC 与主进程通信,不直接发起网络请求。
// index.html 只有外部 module script（vite 打包产物，无内联脚本），
// script-src 无需 unsafe-inline；style-src 保留——React 内联样式与
// Tailwind 注入的 <style> 需要它
const RENDERER_CSP =
  "default-src 'self'; script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self' data:; connect-src 'self'; object-src 'none'; " +
  "frame-src 'none'; base-uri 'none'; form-action 'none'";

// ===== 创建窗口 =====
export function createWindow(): BrowserWindow {
  // 从 config store 恢复窗口位置和大小
  const savedBounds = config.getWindowBounds();
  // 读取主题偏好，避免启动时 background 色与主题不符导致闪烁
  const theme = config.getTheme();
  const bgByTheme = { dark: 'hsl(222 28% 8%)', light: 'hsl(220 22% 97%)' };
  const bg = bgByTheme[theme] || bgByTheme.dark;

  mainWindow = new BrowserWindow({
    width: savedBounds?.width || 1100,
    height: savedBounds?.height || 750,
    x: savedBounds?.x,
    y: savedBounds?.y,
    minWidth: 800,
    minHeight: 600,
    title: 'RemoteBridge Desktop',
    icon: path.join(__dirname, '../../resources/icon.ico'),
    backgroundColor: bg,
    show: false, // 加载完成后再显示，避免黑屏→UI 的粗糙过渡
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // P1-11: 沙箱化渲染进程。preload 仅使用 contextBridge/ipcRenderer,
      // 在 sandbox 下仍可用。
      sandbox: true,
    },
  });

  // 渲染进程首次绘制完成后显示窗口，过渡平滑
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  const devServerUrl = process.env.ELECTRON_RENDERER_URL;

  // CSP via onHeadersReceived (P1-11): 开发模式下 Vite dev server 需要
  // 'unsafe-eval'(HMR)并放行其自身 origin,生产模式使用更严格的 RENDERER_CSP。
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    const csp = devServerUrl
      ? `default-src 'self' 'unsafe-inline' 'unsafe-eval' ${devServerUrl}; ` +
        `connect-src 'self' ${devServerUrl} ws://localhost:* ws://127.0.0.1:*; ` +
        "img-src 'self' data:; object-src 'none'; frame-src 'none'"
      : RENDERER_CSP;
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });

  // P1-11: 渲染端不依赖弹出窗口,统一拒绝 window.open()/target=_blank,
  // 避免渗透进来的内容打开任意新窗口。
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // P1-11: 导航防护 —— 仅允许跳转到本应用自身的页面(生产为打包的 file://
  // renderer/index.html,开发为 electron-vite 的 dev server),阻止渗透进来的
  // 内容把整个窗口导航到外部地址。
  mainWindow.webContents.on('will-navigate', (event, url) => {
    // Chromium 回调的 url 是 file:///C:/... 正斜杠形式；path.join 在 Windows
    // 上产生反斜杠，startsWith 永远不匹配（方向安全但自导航全被拒）。
    // 必须解析 URL 比较 origin/pathname，不能用字符串前缀——否则
    // http://localhost:5173.evil.com 之类的地址会通过 startsWith 校验。
    let allowed: boolean;
    try {
      const target = new URL(url);
      if (devServerUrl) {
        const dev = new URL(devServerUrl);
        allowed = target.origin === dev.origin &&
          (dev.pathname === '/' || target.pathname.startsWith(dev.pathname));
      } else {
        const fileUrl = pathToFileURL(path.join(__dirname, '../renderer/index.html'));
        allowed = target.protocol === 'file:' && target.pathname === fileUrl.pathname;
      }
    } catch {
      allowed = false;
    }
    if (!allowed) {
      event.preventDefault();
    }
  });

  // 将 renderer 的控制台消息转发到 main process stdout，便于 dev 模式排查白屏
  if (devServerUrl) {
    mainWindow.webContents.on('console-message', (_, level, message, line, sourceId) => {
      console.log(`[RENDERER][${['verbose','info','warn','error'][level] ?? level}] ${message} (${sourceId}:${line})`);
    });
    mainWindow.webContents.on('did-fail-load', (_, errorCode, errorDescription, url) => {
      console.error(`[RENDERER] did-fail-load url=${url} code=${errorCode} ${errorDescription}`);
    });
    mainWindow.webContents.on('render-process-gone', (_, details) => {
      console.error(`[RENDERER] render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
    });
  }

  // 菜单栏已移除；开发模式下通过 F12 / Ctrl+Shift+I 保留 DevTools 入口
  if (devServerUrl) {
    mainWindow.webContents.on('before-input-event', (_event, input) => {
      if (
        input.type === 'keyDown' &&
        (input.key === 'F12' ||
          (input.control && input.shift && input.key.toLowerCase() === 'i'))
      ) {
        mainWindow?.webContents.toggleDevTools();
      }
    });
  }

  // 开发模式下 Vite dev server 可能尚未就绪（did-fail-load ERR_CONNECTION_REFUSED），
  // 通过指数退避重试加载渲染进程，避免白屏。生产模式 file:// 加载无需重试。
  if (devServerUrl) {
    let retries = 0;
    const maxRetries = 10;
    const tryLoad = () => {
      mainWindow!.loadURL(devServerUrl).catch(() => {});
    };
    mainWindow.webContents.on('did-fail-load', (_evt, code, _desc, url) => {
      if (url === devServerUrl && code === -102 && retries < maxRetries) {
        retries++;
        setTimeout(tryLoad, Math.min(1000 * retries, 4000));
      }
    });
    tryLoad();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // 保存窗口位置和大小。resize/move 在拖动期间连续触发，每次都同步写
  // electron-store（JSON 落盘）会造成高频磁盘写；防抖到停止后落盘
  let saveBoundsTimer: NodeJS.Timeout | null = null;
  const queueSaveBounds = (): void => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null;
      saveWindowBounds();
    }, 300);
  };
  mainWindow.on('resize', queueSaveBounds);
  mainWindow.on('move', queueSaveBounds);

  // 最小化时隐藏到托盘（由设置控制）
  mainWindow.on('close', (event) => {
    if (config.getMinimizeToTray() && !isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  return mainWindow;
}

// ===== 保存窗口边界 =====
function saveWindowBounds(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const bounds = mainWindow.getBounds();
    config.setWindowBounds(bounds);
  }
}

// ===== 获取窗口实例 =====
export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

// ===== 设置托盘引用（供窗口管理使用） =====
export function setTrayRef(tray: Tray): void {
  _trayRef = tray;
}
