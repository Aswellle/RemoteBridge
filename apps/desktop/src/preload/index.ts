import { contextBridge, ipcRenderer } from 'electron';

// 每个推送频道同一时刻只保留一个订阅者（与旧 removeAllListeners 语义一致），
// 但返回精确移除自身的取消函数——新订阅者不再静默顶掉旧订阅者且留下孤儿监听
const channelUnsubscribers = new Map<string, () => void>();
function subscribeChannel(channel: string, handler: (data: any) => void): () => void {
  channelUnsubscribers.get(channel)?.();
  const listener = (_evt: Electron.IpcRendererEvent, data: any) => handler(data);
  ipcRenderer.on(channel, listener);
  const unsubscribe = (): void => {
    ipcRenderer.removeListener(channel, listener);
    if (channelUnsubscribers.get(channel) === unsubscribe) {
      channelUnsubscribers.delete(channel);
    }
  };
  channelUnsubscribers.set(channel, unsubscribe);
  return unsubscribe;
}

// ===== 暴露给渲染进程的 API =====
contextBridge.exposeInMainWorld('electronAPI', {
  // === 系统信息 ===
  getSystemInfo: () => ipcRenderer.invoke('system:info'),
  copyDiagnostics: () => ipcRenderer.invoke('system:copy-diagnostics'),
  getAppIcon: () => ipcRenderer.invoke('system:icon'),

  // === 目录管理 ===
  selectDirectory: () => ipcRenderer.invoke('dirs:select-dialog'),
  addDirectory: (path: string) => ipcRenderer.invoke('dirs:add', path),
  removeDirectory: (id: number) => ipcRenderer.invoke('dirs:remove', id),
  listDirectories: () => ipcRenderer.invoke('dirs:list'),
  updatePermission: (id: number, perm: string) =>
    ipcRenderer.invoke('dirs:update-permission', id, perm),
  saveAlias: (id: number, alias: string) =>
    ipcRenderer.invoke('dirs:save-alias', id, alias),
  clearAllDirectories: () => ipcRenderer.invoke('dirs:clear-all'),

  // === 首次启动 ===
  isFirstLaunch: () => ipcRenderer.invoke('system:is-first-launch'),
  markFirstLaunchDone: () => ipcRenderer.invoke('system:mark-first-launch-done'),

  // === 认证 ===
  registerHost: () => ipcRenderer.invoke('auth:register-host'),
  disconnectRelay: () => ipcRenderer.invoke('auth:disconnect'),
  getRelayStatus: () => ipcRenderer.invoke('relay:get-status'),
  generatePin: (expiresIn: number) => ipcRenderer.invoke('auth:generate-pin', expiresIn),
  getHostTokenExpiryDays: () => ipcRenderer.invoke('host:get-token-expiry-days'),

  // === 客户端 ===
  listClients: () => ipcRenderer.invoke('clients:list'),
  revokeClient: (sessionId: string, clientId?: string) =>
    ipcRenderer.invoke('clients:revoke', sessionId, clientId),
  trustClient: (clientId: string, trusted: boolean) =>
    ipcRenderer.invoke('clients:trust', clientId, trusted),

  // === 日志 ===
  getAccessLogs: (limit?: number) => ipcRenderer.invoke('logs:access', limit),
  getSecurityLogs: (query?: { page?: number; pageSize?: number; eventType?: string; clientId?: string }) =>
    ipcRenderer.invoke('logs:security', query),

  // === 消息 ===
  getMessageHistory: (limit?: number) => ipcRenderer.invoke('messages:get-history', limit),
  sendMessage: (sessionId: string, content: string) =>
    ipcRenderer.invoke('messages:send', sessionId, content),

  // === 设置 ===
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings: unknown) => ipcRenderer.invoke('settings:save', settings),
  getRelayLatency: () => ipcRenderer.invoke("settings:get-relay-latency"),
  // 中继服务端信息（版本/实例 ID）：读 /health，主进程内 60s 缓存
  getRelayServerInfo: () => ipcRenderer.invoke('relay:get-server-info'),
  // 通道名与主进程 messages.ts 中的 upload:* 处理器一致（未配置时返回平台默认路径）
  getUploadPaths: () => ipcRenderer.invoke('upload:get-paths'),
  setUploadPaths: (paths: unknown) => ipcRenderer.invoke('upload:set-paths', paths),

  // === 自托管证书（TLS 信任） ===
  getTrustInfo: () => ipcRenderer.invoke('tls:get-trust'),
  importTrustCert: () => ipcRenderer.invoke('tls:import-cert'),
  clearTrustCert: () => ipcRenderer.invoke('tls:clear-cert'),
  refreshTrust: () => ipcRenderer.invoke('tls:refresh'),
  verifyRelayTls: (apiUrl?: string) => ipcRenderer.invoke('tls:verify-relay', apiUrl),

  // === 本地中继 ===
  localRelayStart: (port?: number) => ipcRenderer.invoke('relay-local:start', port),
  localRelayStop: () => ipcRenderer.invoke('relay-local:stop'),
  localRelayGetState: () => ipcRenderer.invoke('relay-local:get-state'),
  localRelayGetConfig: () => ipcRenderer.invoke('relay-local:get-config'),
  localRelaySetConfig: (cfg: { port?: number; autoStart?: boolean }) =>
    ipcRenderer.invoke('relay-local:set-config', cfg),

  // === 自动更新 ===
  getUpdateStatus: () => ipcRenderer.invoke('updater:get-status'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdateStatus: (callback: (status: unknown) => void) =>
    subscribeChannel('event:update-status', (status: unknown) => callback(status)),

  // === 外部链接（系统浏览器打开） ===
  openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),

  // === 在系统文件管理器中打开目录 ===
  openPath: (target: string) => ipcRenderer.invoke('shell:open-path', target),

  // === 事件监听（push 通道） ===
  onConnectionStatus: (callback: (data: unknown) => void) =>
    subscribeChannel('event:connection-status', (data: unknown) => callback(data)),
  onClientJoined: (callback: (data: any) => void) =>
    subscribeChannel('event:client-joined', (data: any) => callback(data)),
  onClientLeft: (callback: (data: any) => void) =>
    subscribeChannel('event:client-left', (data: any) => callback(data)),
  onNewMessage: (callback: (data: any) => void) =>
    subscribeChannel('event:new-message', (data: any) => callback(data)),
  onSessionRevoked: (callback: (data: unknown) => void) =>
    subscribeChannel('event:session-revoked', (data: unknown) => callback(data)),
  onFileReceived: (callback: (data: { fileName: string; savedPath: string }) => void) =>
    subscribeChannel('event:file-received', (data: { fileName: string; savedPath: string }) => callback(data)),
  onLocalRelayStatus: (callback: (data: unknown) => void) =>
    subscribeChannel('event:local-relay-status', (data: unknown) => callback(data)),
  onLocalRelayLog: (callback: (line: string) => void) =>
    subscribeChannel('event:local-relay-log', (line: string) => callback(line)),
  onTrayGeneratePin: (callback: () => void) =>
    subscribeChannel('tray:generate-pin', () => callback()),

  // === 清理事件监听器（SL3：限白名单频道，防止渲染层静默安全通知频道） ===
  removeAllListeners: (channel: string) => {
    const SAFE_CHANNELS = [
      'event:connection-status', 'event:client-joined', 'event:client-left',
      'event:new-message', 'event:session-revoked', 'event:file-received',
      'event:update-status', 'event:local-relay-status', 'event:local-relay-log',
      'tray:generate-pin',
    ];
    if (SAFE_CHANNELS.includes(channel)) {
      ipcRenderer.removeAllListeners(channel);
    }
  },
});

// ===== 类型导出 =====

export interface UploadPaths {
  images: string;
  videos: string;
  documents: string;
  archives: string;
  markdown: string;
}

export interface SettingsData {
  relayUrl: string;
  relayApiUrl: string;
  autoStart: boolean;
  minimizeToTray: boolean;
  theme: 'light' | 'dark';
  connectionMode: 'local' | 'custom' | 'connect';
  transferPolicy: 'auto' | 'relay-only' | 'legacy-ws';
  cloudAvailable: boolean;
  cloudApiUrl?: string;
  cloudWsUrl?: string;
  webOrigin?: string;
}

export interface TrustCertificateInfo {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  fingerprint256: string;
  isCA: boolean;
}

export interface TrustInfo {
  systemStoreMerged: boolean;
  systemStoreError: string | null;
  systemStoreCount: number;
  defaultCount: number;
  extraCertPath: string | null;
  extraCert: TrustCertificateInfo | null;
  extraCertCount: number;
  extraCertError: string | null;
  fromEnvironment: boolean;
  caApiAvailable: boolean;
  extraCertExpired: boolean;
}

export interface TrustResult {
  success: boolean;
  canceled?: boolean;
  error?: string;
  trust?: TrustInfo;
  /** 导入/移除后按新证书链重连的结果 */
  reconnect?: { reconnected: boolean; error?: string };
}

export interface RelayTlsVerifyResult {
  ok: boolean;
  error?: string;
  subject?: string;
  issuer?: string;
  target: string;
}

export interface ElectronAPI {
  copyDiagnostics: () => Promise<{ success: boolean; summary?: string; error?: string }>;
  getSystemInfo: () => Promise<{
    hostname: string;
    platform: string;
    arch: string;
    release: string;
    osVersion: string;
    uptime: number;
    userInfo: string;
    appVersion: string;
    electronVersion: string;
    nodeVersion: string;
    chromeVersion: string;
  }>;
  getAppIcon: () => Promise<string>;
  selectDirectory: () => Promise<string | null>;
  addDirectory: (path: string) => Promise<{ success: boolean; error?: string }>;
  removeDirectory: (id: number) => Promise<{ success: boolean }>;
  listDirectories: () => Promise<Array<{
    id: number;
    path: string;
    label?: string;
    permission: string;
    recursive: boolean;
    is_active: boolean;
  }>>;
  updatePermission: (id: number, perm: string) => Promise<{ success: boolean }>;
  saveAlias: (id: number, alias: string) => Promise<{ success: boolean; error?: string }>;
  clearAllDirectories: () => Promise<{ success: boolean }>;
  isFirstLaunch: () => Promise<boolean>;
  markFirstLaunchDone: () => Promise<void>;
  registerHost: () => Promise<{ success: boolean; data?: { hostId: string }; error?: string }>;
  disconnectRelay: () => Promise<{ success: boolean }>;
  getRelayStatus: () => Promise<{
    connected: boolean;
    connecting?: boolean;
    reconnectAttempts?: number;
    lastPongAt?: number | null;
  }>;
  generatePin: (expiresIn: number) => Promise<{ success: boolean; data?: { pin: string; expiresAt: number }; error?: string }>;
  getHostTokenExpiryDays: () => Promise<number | null>;
  listClients: () => Promise<Array<{
    clientId: string;
    sessionId: string | null;
    label: string | null;
    lastSeenAt: number;
    online: boolean;
    isTrusted: boolean;
    /** Web 端自报版本，仅在线期间可获取 */
    version?: string;
  }>>;
  revokeClient: (sessionId: string, clientId?: string) => Promise<{ success: boolean; error?: string }>;
  trustClient: (clientId: string, trusted: boolean) => Promise<{ success: boolean; error?: string }>;
  getAccessLogs: (limit?: number) => Promise<Array<{
    id: number;
    client_id: string;
    action: string;
    path?: string;
    status: string;
    created_at: number;
  }>>;
  getSecurityLogs: (query?: { page?: number; pageSize?: number; eventType?: string; clientId?: string }) => Promise<{
    success: boolean;
    error?: string;
    data?: {
      logs: Array<{
        id: string;
        hostId: string | null;
        clientId: string | null;
        eventType: string;
        detail: string | null;
        ipAddress: string | null;
        createdAt: number;
      }>;
      total: number;
      page: number;
      pageSize: number;
      totalPages: number;
    };
  }>;
  getMessageHistory: (limit?: number) => Promise<any[]>;
  sendMessage: (sessionId: string, content: string) => Promise<{ success: boolean; error?: string }>;
  getSettings: () => Promise<SettingsData>;
  saveSettings: (settings: SettingsData) => Promise<{
    success: boolean;
    error?: string;
    reconnected?: boolean;
    reconnectError?: string;
  }>;
  getRelayLatency: () => Promise<number>;
  getRelayServerInfo: () => Promise<{ reachable: boolean; version?: string; instanceId?: string; error?: string }>;
  getUploadPaths: () => Promise<{
    success: boolean;
    error?: string;
    data?: { paths: UploadPaths; defaults: UploadPaths };
  }>;
  setUploadPaths: (paths: UploadPaths) => Promise<{ success: boolean; error?: string }>;
  getTrustInfo: () => Promise<TrustInfo>;
  importTrustCert: () => Promise<TrustResult>;
  clearTrustCert: () => Promise<TrustResult>;
  refreshTrust: () => Promise<TrustResult>;
  verifyRelayTls: (apiUrl?: string) => Promise<RelayTlsVerifyResult>;
  localRelayStart: (port?: number) => Promise<{ success: boolean; error?: string }>;
  localRelayStop: () => Promise<void>;
  localRelayGetState: () => Promise<{ status: string; port: number; pid: number | null; error: string; logs: string[]; available: boolean }>;
  localRelayGetConfig: () => Promise<{ port: number; autoStart: boolean }>;
  localRelaySetConfig: (cfg: { port?: number; autoStart?: boolean }) => Promise<void>;
  getUpdateStatus: () => Promise<UpdateStatus>;
  // 检查/下载失败通过返回值告知调用方（在"关于"页内联展示），不再走全局状态广播
  checkForUpdates: () => Promise<{ success: boolean; status?: UpdateStatus; error?: string }>;
  downloadUpdate: () => Promise<{ success: boolean; error?: string }>;
  installUpdate: () => Promise<void>;
  onUpdateStatus: (callback: (status: UpdateStatus) => void) => () => void;
  openExternal: (url: string) => Promise<{ success: boolean; error?: string }>;
  openPath: (target: string) => Promise<{ success: boolean; error?: string }>;
  onConnectionStatus: (callback: (data: { status: string; error?: string }) => void) => () => void;
  onClientJoined: (callback: (data: any) => void) => () => void;
  onClientLeft: (callback: (data: any) => void) => () => void;
  onNewMessage: (callback: (data: any) => void) => () => void;
  onSessionRevoked: (callback: (data: any) => void) => () => void;
  onFileReceived: (callback: (data: { fileName: string; savedPath: string }) => void) => () => void;
  onLocalRelayStatus: (callback: (data: { status: string; error: string }) => void) => () => void;
  onLocalRelayLog: (callback: (line: string) => void) => () => void;
  onTrayGeneratePin: (callback: () => void) => () => void;
  removeAllListeners: (channel: string) => void;
}

export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'available'; version: string; releaseNotes: string }
  | { state: 'not-available' }
  | { state: 'downloading'; version: string; percent: number; bytesPerSecond: number; transferred: number; total: number }
  | { state: 'downloaded'; version: string };
