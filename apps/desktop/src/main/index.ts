import { app, BrowserWindow, Menu } from 'electron';
import { createWindow, getMainWindow, setAppQuitting } from './window';
import { initTray } from './tray';
import { startFileServer, stopFileServer, isFileServerRunning } from './file-server/server';
import { cleanExpiredTokens } from './file-server/token-manager';
import { config } from './config/store';
import { initDatabase } from './db/client';
import log from './logger';
// 全局 uncaughtException 处理统一由 logger.ts 负责（EPIPE 静默忽略、其余写入日志），
// 此处不再重复注册：多个 handler 会互相覆盖，且在此 re-throw 会让主进程无痕退出。

// IPC 模块
import { setupAutoUpdater } from './updater';
import { setupTokenRotator, stopTokenRotator } from './token-rotator';
import { registerAuthHandlers, ensureHostRegisteredAndConnected } from './ipc/auth';
import { registerDirsHandlers } from './ipc/dirs';
import { registerClientsHandlers } from './ipc/clients';
import { registerMessagesHandlers } from './ipc/messages';
import { registerSettingsHandlers } from './ipc/settings';
import { registerSystemHandlers } from './ipc/system';
import { registerLogsHandlers } from './ipc/logs';
import { registerTlsHandlers } from './ipc/tls';
import { registerLocalRelayHandlers, stopLocalRelay, startLocalRelay, onRelayReady } from './local-relay';
import { cleanupOrphanUploadParts, restorePausedUploadsFromDisk } from './ws-client/handlers';
import { shutdownPeerManager } from './peer/setup';
import { applyTrustConfiguration } from './security/tls-trust';
// ===== Relay 配置（从 config store 加载） =====
function getRelayUrl(): string {
  return config.getRelayUrl() || process.env.RELAY_URL || 'ws://127.0.0.1:3002/ws';
}

function getRelayApi(): string {
  return config.getRelayApiUrl() || process.env.RELAY_API || 'http://127.0.0.1:3002/api/v1';
}

// ===== 应用生命周期 =====
app.whenReady().then(async () => {
  // TLS 信任必须先于任何网络连接建立：Electron 内置的 Node 不读系统信任库，
  // 自托管 Relay 的私有 CA 会直接报 UNABLE_TO_GET_ISSUER_CERT_LOCALLY。
  // 这里把系统信任库与用户导入的证书合并进默认 CA 列表（不关闭校验）。
  await applyTrustConfiguration(config.getExtraCaCertPath() || null);

  // 移除 Electron 默认菜单栏（File/Edit/View/Window/Help），由应用内设置页替代
  Menu.setApplicationMenu(null);

  // 初始化本地数据库表结构（显式调用，而非随 db/client 模块加载自动执行）
  initDatabase();

  createWindow();

  // 初始化系统托盘
  initTray();

  // 启动本地文件服务器
  const filePort = await startFileServer();
  log.info(`文件服务器端口: ${filePort}`);

  // 清理上次进程异常退出遗留的上传临时文件（超过 24 小时）
  void cleanupOrphanUploadParts()
    .then((removed) => {
      if (removed > 0) log.info(`已清理遗留上传临时文件: ${removed}`);
    })
    .catch((err) => log.warn('清理遗留上传临时文件失败:', err));

  // 恢复上次进程退出时仍在 TTL 内的可续传上传（临时文件 + sidecar 元数据）。
  // 在 Host 连接 Relay 之前完成，避免客户端在恢复完成前查询续传位置得到 NOT_FOUND。
  try {
    const restoredUploads = await restorePausedUploadsFromDisk();
    if (restoredUploads > 0) log.info(`已恢复待续传上传: ${restoredUploads}`);
  } catch (err) {
    log.warn('恢复待续传上传失败:', err);
  }

  // 定期清理过期下载令牌，防止 download_tokens 表无限增长
  const tokenCleaner = setInterval(() => {
    cleanExpiredTokens();
  }, 60 * 60 * 1000);
  tokenCleaner.unref?.();

  // 初始化自动更新（注册 updater IPC + 延迟静默检查）
  setupAutoUpdater(getMainWindow);

  // 初始化 Host JWT 定期轮换（注册 IPC + 启动后 30s 首次检查 + 每日检查）
  setupTokenRotator(() => getRelayApi());

  // 本地 Relay 就绪后自动重连（解决 autoStart / 首次启动时 Relay 尚未就绪的竞态）
  onRelayReady(() => {
    ensureHostRegisteredAndConnected(() => getMainWindow(), () => getRelayApi(), () => getRelayUrl())
      .catch((err) => log.error('autoConnect after relayReady failed:', err));
  });

  // 注册所有 IPC 处理器
  registerIpcHandlers();

  // 首次启动或版本升级（且 autoStart 未开）：自动运行本地中继，确保用户能看到引导流程
  // startLocalRelay 会先探测端口：若已有 Relay 在监听（如开发模式下由 pnpm dev 启动的
  // 中继），则直接复用而不启动第二个实例，避免同端口双绑定导致请求落到不同数据库。
  const _currentVer = app.getVersion();
  if (!config.getFirstLaunchDone() ||
      (!config.getLocalRelayAutoStart() && config.getLastLaunchVersion() !== _currentVer)) {
    startLocalRelay(config.getLocalRelayPort())
      .then((res) => {
        if (!res.success) log.warn('本地中继启动未成功:', res.error);
      })
      .catch((err) => log.error('本地中继启动异常:', err));
  }

  // 启动时自动注册/连接 Relay（复用持久化身份；失败不阻塞启动，UI 可手动重试）
  ensureHostRegisteredAndConnected(() => getMainWindow(), () => getRelayApi(), () => getRelayUrl())
    .then((result) => {
      if (result?.success) {
        log.info('已连接到 Relay:', result.data?.hostId);
      }
    })
    .catch((err) => log.error('自动连接 Relay 异常:', err));

  app.on('activate', async () => {
    // macOS: 重启文件服务器（如果已停止）
    if (!isFileServerRunning()) {
      const filePort = await startFileServer();
      log.info(`文件服务器已重启，端口: ${filePort}`);
    }
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  setAppQuitting(true);
  shutdownPeerManager('app quit');
});

app.on('window-all-closed', async () => {
  stopTokenRotator();
  stopLocalRelay();
  await stopFileServer();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// ===== IPC 处理器注册 =====
function registerIpcHandlers(): void {
  registerAuthHandlers(getMainWindow, getRelayApi, getRelayUrl);
  registerDirsHandlers(getMainWindow);
  registerClientsHandlers(getRelayApi);
  registerMessagesHandlers();
  registerSettingsHandlers(getMainWindow, getRelayApi, getRelayUrl);
  registerSystemHandlers();
  registerLogsHandlers();
  registerTlsHandlers(getMainWindow, getRelayApi, getRelayUrl);
  registerLocalRelayHandlers(getMainWindow);
}
