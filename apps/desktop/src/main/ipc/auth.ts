import { app, ipcMain, BrowserWindow } from 'electron';
import axios from 'axios';
import os from 'os';
import { createRelayClient, getRelayClient, type RelayClient } from '../ws-client/client';
import { setupMessageHandlers } from '../ws-client/handlers';
import { setupDirWsHandlers } from '../ws-client/dir-handlers';
import { setupFileTunnelHandler } from '../ws-client/file-tunnel';
import { setupPeerManager } from '../peer/setup';
import { config } from '../config/store';
import { updateTrayStatus } from '../tray';
import log from '../logger';

// ===== 认证失效自动恢复 =====
// Host token（365d）过期或主机记录在服务端丢失时，WS 会被 4001 拒绝。
// 拿旧 token 盲目重连只会无限 4001 —— 这里延迟后重走完整的
// "校验身份 → 失效则重新注册 → 连接" 流程。固定间隔重试，防止打爆服务端。
const AUTH_RECOVERY_DELAY_MS = 10000;
let authRecoveryTimer: NodeJS.Timeout | null = null;
// 区分「用户在界面点断开」与「网络/服务器导致的非预期断开」：
// RelayClient.close() 不区分原因都会回调 onDisconnect，需要这个标志判定是否自动重连
let manualDisconnectInProgress = false;

// 取消排队中的身份恢复（用户主动断开 / 设置变更触发重连时调用，
// 避免旧恢复流程在 10s 后用旧 URL 抢回连接）
export function cancelAuthRecovery(): void {
  if (authRecoveryTimer) {
    clearTimeout(authRecoveryTimer);
    authRecoveryTimer = null;
  }
}

function scheduleAuthRecovery(
  getMainWindow: () => BrowserWindow | null,
  getRelayApi: () => string,
  getRelayUrl: () => string,
): void {
  if (authRecoveryTimer) return; // 已有恢复在排队
  log.info(`Host 认证失败，${AUTH_RECOVERY_DELAY_MS / 1000}s 后重新校验/注册身份`);
  getMainWindow()?.webContents.send('event:connection-status', { status: 'auth_recovering' });
  updateTrayStatus('auth_recovering');

  authRecoveryTimer = setTimeout(async () => {
    authRecoveryTimer = null;
    const result = await ensureHostRegisteredAndConnected(getMainWindow, getRelayApi, getRelayUrl);
    if (!result.success) {
      log.error('身份恢复失败，继续重试:', result.error);
      scheduleAuthRecovery(getMainWindow, getRelayApi, getRelayUrl);
    }
  }, AUTH_RECOVERY_DELAY_MS);
  authRecoveryTimer.unref?.();
}

// ===== 创建 Relay 客户端并连接 =====
function connectRelay(
  getMainWindow: () => BrowserWindow | null,
  getRelayApi: () => string,
  getRelayUrl: () => string,
  hostId: string,
  hostToken: string,
): Promise<void> {
  const clientRef: { current: RelayClient | null } = { current: null };
  // 旧客户端实例在替换后仍可能收到迟到的 close/error 回调，只有当前实例才允许改写连接状态
  const isCurrentClient = () => clientRef.current !== null && getRelayClient() === clientRef.current;
  const client = createRelayClient({
    relayUrl: getRelayUrl(),
    hostId,
    hostToken,
    onConnect: () => {
      if (!isCurrentClient()) return;
      getMainWindow()?.webContents.send('event:connection-status', { status: 'connected' });
      updateTrayStatus('connected');
    },
    onDisconnect: (info) => {
      if (!isCurrentClient()) return;
      // 4001 身份失败交给 onAuthFailure 推送 auth_recovering，这里不先闪一下未连接/重连中
      if (info.authFailure) return;
      // 非用户主动断开的 socket 关闭会自动重连：先告知渲染端「重连中」，避免闪现成「未连接」引导重新注册。
      // 主动断开的标志保持到下次发起连接再清除：client.disconnect() 之后底层 socket 的 close
      // 事件可能晚于 IPC 返回才触发，提前清零会把迟到的关闭回调误报成 reconnecting。
      // 只有确实调度了自动重连（willReconnect）才显示重连中；1000 正常关闭等无重连场景回到未连接。
      const manual = manualDisconnectInProgress;
      const status = manual ? 'disconnected' : info.willReconnect ? 'reconnecting' : 'disconnected';
      getMainWindow()?.webContents.send('event:connection-status', { status });
      updateTrayStatus(status);
    },
    onError: (error) => {
      if (!isCurrentClient()) return;
      getMainWindow()?.webContents.send('event:connection-status', { status: 'error', error: error.message });
      updateTrayStatus('error');
    },
    onAuthFailure: () => {
      if (!isCurrentClient()) return;
      scheduleAuthRecovery(getMainWindow, getRelayApi, getRelayUrl);
    },
  });

  clientRef.current = client;

  // 设置消息处理器
  setupMessageHandlers(getMainWindow);

  // 设置目录操作处理器
  setupDirWsHandlers(getMainWindow());

  // 设置文件隧道处理器（Relay 代理经 WS 拉取文件）
  setupFileTunnelHandler();

  // RTC feature flag 打开时接入 PeerManager；失败自动回退 Legacy WSS
  setupPeerManager();

  return client.connect();
}

// ===== 校验已保存的 Host 身份是否仍被 Relay 认可 =====
async function isStoredIdentityValid(relayApi: string, hostId: string, hostToken: string): Promise<boolean> {
  try {
    await axios.get(`${relayApi}/hosts/${hostId}/clients`, {
      headers: { Authorization: `Bearer ${hostToken}` },
      timeout: 5000,
    });
    return true;
  } catch (error: any) {
    const status = error?.response?.status;
    if (status === 401 || status === 403 || status === 404) {
      // token 失效或主机记录丢失，需要重新注册
      return false;
    }
    // 5xx/429 等是 Relay 或其上游的瞬时故障：此时清空 token 会轮换 hostId、
    // 已配对客户端全部失联，且重新注册可能被限流拒绝——保留身份按网络错误
    // 的路径重试（与 ECONNREFUSED/ETIMEDOUT 同等待遇）
    throw error;
  }
}

// ===== 确保 Host 已注册并连接到 Relay =====
// 核心逻辑：优先复用持久化的 hostId/token（保持主机身份唯一、稳定），
// 仅在首次启动或身份失效时才重新注册。
export async function ensureHostRegisteredAndConnected(
  getMainWindow: () => BrowserWindow | null,
  getRelayApi: () => string,
  getRelayUrl: () => string,
): Promise<{ success: boolean; data?: { hostId: string }; error?: string }> {
  try {
    // 主动发起连接：取消排队中的身份恢复，避免 10s 后旧恢复流程重复发起连接
    cancelAuthRecovery();
    manualDisconnectInProgress = false;
    const relayApi = getRelayApi();
    let hostId = config.getHostId();
    let hostToken = config.getHostToken();

    // 1. 已有持久化身份 → 校验并复用
    if (hostId && hostToken) {
      try {
        const valid = await isStoredIdentityValid(relayApi, hostId, hostToken);
        if (!valid) {
          hostId = '';
          hostToken = '';
        }
      } catch (error: any) {
        return { success: false, error: `无法连接 Relay 服务器: ${error.message}` };
      }
    }

    // 2. 无身份或身份失效 → 注册新身份
    if (!hostId || !hostToken) {
      const response = await axios.post(`${relayApi}/auth/register-host`, {
        name: os.hostname(),
        os: os.platform(),
        version: app.getVersion(),
      });

      const data = response.data.data;
      hostId = data.hostId;
      hostToken = data.token;

      // 持久化到 config store
      config.setHostId(hostId);
      config.setHostToken(hostToken);
      if (data.secret) {
        config.setHostSecret(data.secret);
      }
    }

    // 3. 连接 Relay
    getMainWindow()?.webContents.send('event:connection-status', { status: 'connecting' });
    updateTrayStatus('connecting');
    await connectRelay(getMainWindow, getRelayApi, getRelayUrl, hostId, hostToken);

    return { success: true, data: { hostId } };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

// ===== 注册认证相关 IPC =====
export function registerAuthHandlers(
  getMainWindow: () => BrowserWindow | null,
  getRelayApi: () => string,
  getRelayUrl: () => string,
): void {
  ipcMain.handle('auth:register-host', async () => {
    return ensureHostRegisteredAndConnected(getMainWindow, getRelayApi, getRelayUrl);
  });

  ipcMain.handle('auth:disconnect', async () => {
    // 用户主动断开：取消排队中的身份恢复，避免 10s 后违背用户意愿自动重连
    cancelAuthRecovery();
    manualDisconnectInProgress = true;
    const client = getRelayClient();
    if (client) {
      client.disconnect();
    }
    getMainWindow()?.webContents.send('event:connection-status', { status: 'disconnected' });
    updateTrayStatus('disconnected');
    return { success: true };
  });

  ipcMain.handle('relay:get-status', () => {
    const client = getRelayClient();
    return {
      connected: !!client?.isConnected(),
      connecting: client?.isConnectingNow() ?? false,
      lastPongAt: client?.getLastPongAt() ?? null,
    };
  });

  // 等待 WS 连接就绪（轮询），启动后立即操作时避免失败
  async function waitForConnection(client: { isConnected?: () => boolean; connect?: () => Promise<void> } | null, timeoutMs: number): Promise<boolean> {
    if (client && client.isConnected?.()) return true;
    // 主动触发连接（如果客户端尚未连接且有 connect 方法）
    if (client && !client.isConnected?.() && client.connect) {
      // 这里是用户主动触发的建连（例如点击生成连接码）：清除主动断开标记并取消排队中的身份恢复，
      // 避免迟到的 close 被误判为手动断开，或恢复定时器随后重复发起连接
      manualDisconnectInProgress = false;
      cancelAuthRecovery();
      try { await client.connect(); } catch { /* 等待轮询继续 */ }
    }
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (client && client.isConnected?.()) return true;
      await new Promise(r => setTimeout(r, 200));
    }
    return !!(client && client.isConnected?.());
  }

  ipcMain.handle('auth:generate-pin', async (_, expiresIn: number) => {
    try {
      const client = getRelayClient();
      // 等待连接就绪（最多 10s），避免启动后立即点击生成码失败
      if (!client || !client.isConnected()) {
        const connected = await waitForConnection(client, 10000);
        if (!connected) {
          return { success: false, error: '未连接到 Relay 服务器，请稍后重试' };
        }
      }

      const response = await axios.post(`${getRelayApi()}/auth/generate-pin`, {
        expiresIn,
      }, {
        headers: {
          Authorization: `Bearer ${config.getHostToken()}`,
        },
      });

      return { success: true, data: response.data.data };
    } catch (error: any) {
      // 优先返回 Relay 响应体中的具体错误，降级到 axios 通用消息
      const serverMsg: string | undefined = error?.response?.data?.error?.message;
      log.error('生成 PIN 失败:', serverMsg || error.message, error?.response?.status);
      return { success: false, error: serverMsg || error.message };
    }
  });
}
