import { ipcMain, app, BrowserWindow } from 'electron';
import axios from 'axios';
import { config } from '../config/store';
import { isLoopbackHostname } from '../config/connection-profile';
import { getRelayClient } from '../ws-client/client';
import { ensureHostRegisteredAndConnected, cancelAuthRecovery } from './auth';

// ===== 设置接口 =====
type ConnectionMode = 'local' | 'custom' | 'connect';
type TransferPolicy = 'auto' | 'relay-only' | 'legacy-ws';

interface SettingsData {
  relayUrl: string;
  relayApiUrl: string;
  autoStart: boolean;
  minimizeToTray: boolean;
  theme: 'light' | 'dark';
  connectionMode: ConnectionMode;
  transferPolicy: TransferPolicy;
  cloudAvailable: boolean;
  cloudApiUrl?: string;
  cloudWsUrl?: string;
  webOrigin?: string;
}

function readCloudEndpoints(): { apiUrl: string; wsUrl: string; webOrigin?: string } | null {
  const apiUrl = process.env.REMOTEBRIDGE_CONNECT_API_URL;
  const wsUrl = process.env.REMOTEBRIDGE_CONNECT_WS_URL;
  if (!apiUrl || !wsUrl) return null;
  try {
    const api = new URL(apiUrl);
    const ws = new URL(wsUrl);
    if (!['http:', 'https:'].includes(api.protocol)) return null;
    if (!['ws:', 'wss:'].includes(ws.protocol)) return null;
    const webOrigin = process.env.REMOTEBRIDGE_CONNECT_WEB_ORIGIN;
    return { apiUrl, wsUrl, ...(webOrigin ? { webOrigin } : {}) };
  } catch {
    return null;
  }
}

// ===== 注册设置相关 IPC =====
// 保存即生效（热重载）：
// - relayUrl/relayApiUrl 变更 → 断开当前连接，按新地址重走 校验身份→连接 流程；
// - autoStart → 立即写系统登录项；
// - minimizeToTray → window.ts 的 close 处理器每次实时读 config，无需额外动作；
// - theme → 渲染端保存成功后自行切换（见 renderer/theme.ts）。
export function registerSettingsHandlers(
  getMainWindow: () => BrowserWindow | null,
  getRelayApi: () => string,
  getRelayUrl: () => string,
): void {
  ipcMain.handle('settings:get', (): SettingsData => {
    const profile = config.getConnectionProfile();
    const cloud = readCloudEndpoints();
    return {
      relayUrl: config.getRelayUrl(),
      relayApiUrl: config.getRelayApiUrl(),
      autoStart: config.getAutoStart(),
      minimizeToTray: config.getMinimizeToTray(),
      theme: config.getTheme(),
      connectionMode: profile.mode === 'cloud' ? 'connect' : profile.mode,
      transferPolicy: profile.transferPolicy,
      cloudAvailable: config.isCloudProfileAvailable(),
      ...(cloud ? { cloudApiUrl: cloud.apiUrl, cloudWsUrl: cloud.wsUrl, webOrigin: cloud.webOrigin } : {}),
    };
  });

  ipcMain.handle('settings:save', async (_, settings: SettingsData) => {
    try {
      // SEC-M3: 校验 relay 地址协议，防止渲染层传入任意 URL 导致 SSRF 或本地资源访问。
      try {
        const wsProto = new URL(settings.relayUrl).protocol;
        if (!['ws:', 'wss:'].includes(wsProto)) throw new Error('非法 WS 协议');
        const apiProto = new URL(settings.relayApiUrl).protocol;
        if (!['http:', 'https:'].includes(apiProto)) throw new Error('非法 API 协议');
      } catch (e: any) {
        return { success: false, error: `无效的 Relay 地址格式（需 ws[s]:// / http[s]://）：${e.message}` };
      }

      const relayUrlChanged =
        settings.relayUrl !== config.getRelayUrl() ||
        settings.relayApiUrl !== config.getRelayApiUrl();

      const requestedMode = settings.connectionMode;
      const requestedPolicy = settings.transferPolicy;
      if (requestedMode || requestedPolicy) {
        const current = config.getConnectionProfile();
        const mode = requestedMode ?? (current.mode === 'cloud' ? 'connect' : current.mode);
        const transferPolicy = requestedPolicy ?? current.transferPolicy;
        let wsUrl = settings.relayUrl;
        let apiUrl = settings.relayApiUrl;
        let webOrigin = current.webOrigin;

        if (mode === 'connect') {
          const cloud = readCloudEndpoints();
          if (!cloud || !config.isCloudProfileAvailable()) {
            return { success: false, error: 'RemoteBridge Connect 未在此版本启用' };
          }
          wsUrl = cloud.wsUrl;
          apiUrl = cloud.apiUrl;
          webOrigin = cloud.webOrigin;
        } else if (mode === 'local') {
          const ws = new URL(wsUrl);
          const api = new URL(apiUrl);
          if (!isLoopbackHostname(ws.hostname) || !isLoopbackHostname(api.hostname)) {
            return { success: false, error: '本机模式只允许 127.0.0.1/localhost 地址' };
          }
          webOrigin = undefined;
        }

        const saved = config.setConnectionProfile({
          mode,
          wsUrl,
          apiUrl,
          ...(webOrigin ? { webOrigin } : {}),
          transferPolicy,
          rtcEnabled: false,
        });
        if (!saved) {
          return { success: false, error: '连接配置无效' };
        }
      } else {
        config.setRelayUrl(settings.relayUrl);
        config.setRelayApiUrl(settings.relayApiUrl);
      }
      config.setAutoStart(settings.autoStart);
      config.setMinimizeToTray(settings.minimizeToTray);
      config.setTheme(settings.theme);

      // 设置开机自启。开发模式下 exe 是 electron.exe，必须带上应用路径参数，
      // 否则登录项只会启动一个空的 Electron
      app.setLoginItemSettings({
        openAtLogin: settings.autoStart,
        path: process.execPath,
        args: app.isPackaged ? [] : [app.getAppPath()],
      });

      // Relay 地址变更 → 热重连
      if (relayUrlChanged) {
        cancelAuthRecovery();
        getRelayClient()?.disconnect();
        const result = await ensureHostRegisteredAndConnected(
          getMainWindow,
          getRelayApi,
          getRelayUrl,
        );
        if (!result.success) {
          return {
            success: true,
            reconnected: false,
            reconnectError: result.error || '无法连接到新的 Relay 服务器',
          };
        }
        return { success: true, reconnected: true };
      }

      return { success: true };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  // 获取当前 Relay 连接的平均 RTT
  ipcMain.handle("settings:get-relay-latency", (): number => {
    return getRelayClient()?.getAverageRtt() ?? 0;
  });

  // 获取中继服务端信息（版本等）：读 /health（公开端点，无需 token）。
  // 结果短暂缓存：该值只在"连接状态"面板展示，没必要每次渲染都打一次网络。
  ipcMain.handle('relay:get-server-info', async (): Promise<{
    reachable: boolean;
    version?: string;
    instanceId?: string;
    error?: string;
  }> => {
    const now = Date.now();
    if (cachedRelayInfo && now - cachedRelayInfo.at < RELAY_INFO_TTL_MS) {
      return cachedRelayInfo.value;
    }

    let value: { reachable: boolean; version?: string; instanceId?: string; error?: string };
    try {
      const resp = await axios.get(healthUrl(getRelayApi()), { timeout: 5000 });
      const body = resp.data ?? {};
      value = {
        reachable: true,
        // 服务端版本来自 /health 的 version 字段（服务端读自身 package.json）
        version: typeof body.version === 'string' ? body.version : undefined,
        instanceId: typeof body.instance_id === 'string' ? body.instance_id : undefined,
      };
    } catch (err: any) {
      value = {
        reachable: false,
        error: err?.code === 'ECONNREFUSED' ? '无法连接中继服务器' : '中继服务器信息获取失败',
      };
    }
    cachedRelayInfo = { at: now, value };
    return value;
  });
}

// /health 挂在服务根路径上，而 relayApi 形如 http://host:port/api/v1 —— 需回退到源站
function healthUrl(relayApi: string): string {
  try {
    const u = new URL(relayApi);
    return `${u.protocol}//${u.host}/health`;
  } catch {
    return `${relayApi.replace(/\/api\/v\d+\/?$/, '')}/health`;
  }
}

const RELAY_INFO_TTL_MS = 60_000;
let cachedRelayInfo: { at: number; value: { reachable: boolean; version?: string; instanceId?: string; error?: string } } | null = null;
