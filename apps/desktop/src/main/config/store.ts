import Store from 'electron-store';
import { Rectangle, safeStorage } from 'electron';
import type { ConnectionProfile } from '@remotebridge/shared';
import log from '../logger';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  CONNECTION_PROFILE_VERSION,
  deriveModeFromUrls,
  normalizeConnectionProfile,
  resolveConnectionProfile,
  type ProfileResolution,
} from './connection-profile';
import {
  LOCAL_RELAY_OPT_IN_MIGRATION_VERSION,
  planLocalRelayOptInMigration,
} from './local-relay-migration';

// ===== 文件上传保存路径 =====
export interface UploadPaths {
  images: string;
  videos: string;
  documents: string;
  archives: string;
  markdown: string;
}

// ===== 配置 schema =====
interface ConfigSchema {
  hostId: string;
  hostSecret: string;
  hostToken: string;
  relayUrl: string;
  relayApiUrl: string;
  /** 版本化连接配置；旧用户由 relayUrl/relayApiUrl 自动迁移 */
  connectionProfile: ConnectionProfile | null;
  connectionProfileVersion: number;
  windowBounds: Rectangle | null;
  autoStart: boolean;
  minimizeToTray: boolean;
  theme: 'light' | 'dark';
  uploadPaths: UploadPaths | null;
  localRelayPort: number;
  localRelayAutoStart: boolean;
  /** 本地 Relay opt-in 迁移版本（一次性把旧「本机」用户的自动启动意图写入 localRelayAutoStart） */
  localRelayOptInMigrationVersion: number;
  localRelayJwtSecret: string;
  localRelayJwtRefreshSecret: string;
  localRelayAllowedOrigins: string;
  firstLaunchDone: boolean;
  lastLaunchVersion: string;
  /** 自托管 Relay 的 CA 证书文件路径（PEM）。空字符串表示只用内置根证书 */
  extraCaCertPath: string;
  /** Host 设备身份私钥（PKCS8 PEM，经 safeStorage 加密），用于签名 DTLS 指纹 */
  hostIdentityPrivateKey: string;
  /** Host 设备身份公钥（SPKI DER base64url） */
  hostIdentityPublicKey: string;
}

// ===== 默认值 =====
const defaults: ConfigSchema = {
  hostId: '',
  hostSecret: '',
  hostToken: '',
  // 默认用 127.0.0.1 而非 localhost：Node/Electron 把 localhost 解析为 ::1，
  // 而 relay 默认只监听 IPv4，localhost 会导致首次自动连接 EACCES/ECONNREFUSED
  relayUrl: 'ws://127.0.0.1:3002/ws',
  relayApiUrl: 'http://127.0.0.1:3002/api/v1',
  connectionProfile: null,
  connectionProfileVersion: 0,
  windowBounds: null,
  autoStart: false,
  minimizeToTray: true,
  theme: 'dark',
  uploadPaths: null,
  localRelayPort: 3002,
  localRelayAutoStart: false,
  localRelayOptInMigrationVersion: 0,
  localRelayJwtSecret: '',
  localRelayJwtRefreshSecret: '',
  localRelayAllowedOrigins: '',
  firstLaunchDone: false,
  lastLaunchVersion: '',
  extraCaCertPath: '',
  hostIdentityPrivateKey: '',
  hostIdentityPublicKey: '',
};

// ===== safeStorage 加密工具 =====
const ENCRYPTED_PREFIX = 'enc:';

/** 密文存在但当前无法解密（密钥链未解锁/不可用或密文损坏）。 */
export class ConfigDecryptError extends Error {
  readonly code = 'CONFIG_DECRYPT_FAILED';
  constructor() {
    super('无法解密已保存的敏感配置：系统密钥链不可用或密文已损坏；原配置已保留，未被覆盖');
    this.name = 'ConfigDecryptError';
  }
}

function encryptField(value: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = safeStorage.encryptString(value);
    return ENCRYPTED_PREFIX + encrypted.toString('base64');
  }
  // 回退明文：Linux 无 keychain 等环境下 hostSecret/hostToken/JWT 密钥会
  // 以明文 JSON 落盘。必须让用户可见，不能静默降级
  log.warn('safeStorage 不可用，敏感配置将以明文写入磁盘（建议配置系统密钥环）');
  return value;
}

function decryptField(value: string): string {
  if (!value.startsWith(ENCRYPTED_PREFIX)) {
    return value; // 兼容旧版明文或加密不可用时的回退
  }
  // 加密可用性可能在运行期变化（如密钥链尚未解锁）。这里必须抛错而不是返回空串：
  // 调用方（注册身份、设备密钥、本地 Relay 密钥）把空串当成“首次启动”，
  // 会直接生成新身份覆盖掉原密文，导致 hostId 轮换、已配对客户端全部失联。
  if (!safeStorage.isEncryptionAvailable()) {
    throw new ConfigDecryptError();
  }
  try {
    const buf = Buffer.from(value.slice(ENCRYPTED_PREFIX.length), 'base64');
    return safeStorage.decryptString(buf);
  } catch {
    throw new ConfigDecryptError();
  }
}

// ===== 创建配置存储实例 =====
const configStore = new Store<ConfigSchema>({
  name: 'remotebridge-config',
  defaults,
});

// ===== 连接配置：旧 relayUrl/relayApiUrl 自动迁移 =====
function persistConnectionProfile(profile: ConnectionProfile): void {
  configStore.set('connectionProfile', profile);
  configStore.set('connectionProfileVersion', CONNECTION_PROFILE_VERSION);
}

function readConnectionProfile(): ProfileResolution {
  const resolution = resolveConnectionProfile({
    stored: configStore.get('connectionProfile', null),
    storedVersion: configStore.get('connectionProfileVersion', 0),
    legacy: {
      relayUrl: configStore.get('relayUrl', defaults.relayUrl),
      relayApiUrl: configStore.get('relayApiUrl', defaults.relayApiUrl),
    },
    fallbackLegacy: {
      relayUrl: defaults.relayUrl,
      relayApiUrl: defaults.relayApiUrl,
    },
    cloudEndpoints: {
      apiUrl: process.env.REMOTEBRIDGE_CONNECT_API_URL,
      wsUrl: process.env.REMOTEBRIDGE_CONNECT_WS_URL,
      webOrigin: process.env.REMOTEBRIDGE_CONNECT_WEB_ORIGIN,
    },
    rtcEnabled: process.env.RB_RTC_ENABLED === '1',
    defaultConnect: process.env.RB_DEFAULT_CONNECT_PROFILE === '1',
  });

  if (resolution.persist) {
    persistConnectionProfile(resolution.profile);
  }
  if (resolution.warning) {
    log.warn(resolution.warning);
  }
  return resolution;
}

/**
 * 旧设置页仍只编辑 relayUrl/relayApiUrl；保存后同步刷新 profile，
 * 模式按地址是否为回环自动归类，传输策略沿用当前值（默认 legacy-ws）。
 */
function syncConnectionProfileFromLegacy(): void {
  const wsUrl = configStore.get('relayUrl', defaults.relayUrl);
  const apiUrl = configStore.get('relayApiUrl', defaults.relayApiUrl);
  const current = configStore.get('connectionProfileVersion', 0) === CONNECTION_PROFILE_VERSION
    ? normalizeConnectionProfile(configStore.get('connectionProfile', null))
    : null;

  persistConnectionProfile({
    mode: deriveModeFromUrls(wsUrl, apiUrl),
    wsUrl,
    apiUrl,
    transferPolicy: current?.transferPolicy ?? 'legacy-ws',
    rtcEnabled: current?.rtcEnabled ?? false,
    ...(current?.webOrigin ? { webOrigin: current.webOrigin } : {}),
  });
}

// ===== 本地 Relay opt-in 迁移 =====
// 旧版本每次启动（首次启动或版本变化）都会无条件拉起本地 Relay。改为显式
// opt-in 后，对已经完成首次启动且仍连接本机回环 Relay 的旧用户一次性写入
// localRelayAutoStart=true，保持其原有连接行为与 Relay 地址不变。
function migrateLocalRelayOptIn(): void {
  const currentVersion = configStore.get('localRelayOptInMigrationVersion', 0);
  if (currentVersion >= LOCAL_RELAY_OPT_IN_MIGRATION_VERSION) return;
  const plan = planLocalRelayOptInMigration({
    migrationVersion: currentVersion,
    firstLaunchDone: configStore.get('firstLaunchDone', defaults.firstLaunchDone),
    connectionMode: readConnectionProfile().profile.mode,
    localRelayAutoStart: configStore.get('localRelayAutoStart', defaults.localRelayAutoStart),
  });
  if (plan.autoStart) configStore.set('localRelayAutoStart', plan.autoStart);
  configStore.set('localRelayOptInMigrationVersion', plan.migrationVersion);
  if (plan.migrated) {
    log.info('已迁移本地 Relay 自动启动配置：保持原有本机 Relay 连接行为');
  }
}

migrateLocalRelayOptIn();

// ===== 导出配置操作 =====
export const config = {
  // Host ID
  getHostId: (): string => configStore.get('hostId', ''),
  setHostId: (value: string): void => { configStore.set('hostId', value); },

  // Host Secret
  getHostSecret: (): string => decryptField(configStore.get('hostSecret', '')),
  setHostSecret: (value: string): void => { configStore.set('hostSecret', encryptField(value)); },

  // Host Token
  getHostToken: (): string => decryptField(configStore.get('hostToken', '')),
  setHostToken: (value: string): void => { configStore.set('hostToken', encryptField(value)); },

  // Relay URL (WebSocket) — 由 ConnectionProfile 派生，旧配置自动迁移
  getRelayUrl: (): string => readConnectionProfile().profile.wsUrl,
  setRelayUrl: (value: string): void => {
    configStore.set('relayUrl', value);
    syncConnectionProfileFromLegacy();
  },

  // Relay API URL
  getRelayApiUrl: (): string => readConnectionProfile().profile.apiUrl,
  setRelayApiUrl: (value: string): void => {
    configStore.set('relayApiUrl', value);
    syncConnectionProfileFromLegacy();
  },

  // 版本化连接配置
  getConnectionProfile: (): ConnectionProfile => readConnectionProfile().profile,
  getConnectionProfileResolution: (): ProfileResolution => readConnectionProfile(),
  isCloudProfileAvailable: (): boolean => readConnectionProfile().cloudAvailable,
  getRtcEnabled: (): boolean => readConnectionProfile().profile.rtcEnabled,
  setConnectionProfile: (value: ConnectionProfile): boolean => {
    const normalized = normalizeConnectionProfile(value);
    if (!normalized) return false;
    persistConnectionProfile(normalized);
    // 保持旧字段同步，避免回滚到旧版本时丢失用户地址
    configStore.set('relayUrl', normalized.wsUrl);
    configStore.set('relayApiUrl', normalized.apiUrl);
    return true;
  },

  // Window Bounds
  getWindowBounds: (): Rectangle | null => configStore.get('windowBounds', null),
  setWindowBounds: (bounds: Rectangle): void => { configStore.set('windowBounds', bounds); },

  // Auto Start
  getAutoStart: (): boolean => configStore.get('autoStart', defaults.autoStart),
  setAutoStart: (value: boolean): void => { configStore.set('autoStart', value); },

  // Minimize to Tray
  getMinimizeToTray: (): boolean => configStore.get('minimizeToTray', defaults.minimizeToTray),
  setMinimizeToTray: (value: boolean): void => { configStore.set('minimizeToTray', value); },

  // Theme
  getTheme: (): 'light' | 'dark' => configStore.get('theme', defaults.theme),
  setTheme: (value: 'light' | 'dark'): void => { configStore.set('theme', value); },

  // Upload Paths
  getUploadPaths: (): UploadPaths | null => (configStore.get('uploadPaths', null) as UploadPaths | null),
  setUploadPaths: (value: UploadPaths): void => { configStore.set('uploadPaths', value); },

  // Local Relay
  getLocalRelayPort: (): number => configStore.get('localRelayPort', defaults.localRelayPort),
  setLocalRelayPort: (value: number): void => { configStore.set('localRelayPort', value); },
  getLocalRelayAutoStart: (): boolean => configStore.get('localRelayAutoStart', defaults.localRelayAutoStart),
  setLocalRelayAutoStart: (value: boolean): void => { configStore.set('localRelayAutoStart', value); },
  getLocalRelayJwtSecret: (): string => decryptField(configStore.get('localRelayJwtSecret', '')),
  setLocalRelayJwtSecret: (value: string): void => { configStore.set('localRelayJwtSecret', encryptField(value)); },
  getLocalRelayJwtRefreshSecret: (): string => decryptField(configStore.get('localRelayJwtRefreshSecret', '')),
  setLocalRelayJwtRefreshSecret: (value: string): void => { configStore.set('localRelayJwtRefreshSecret', encryptField(value)); },
  getLocalRelayAllowedOrigins: (): string => configStore.get('localRelayAllowedOrigins', ''),
  setLocalRelayAllowedOrigins: (value: string): void => { configStore.set('localRelayAllowedOrigins', value); },
  getFirstLaunchDone: (): boolean => configStore.get('firstLaunchDone', false),
  setFirstLaunchDone: (value: boolean): void => { configStore.set('firstLaunchDone', value); },
  getLastLaunchVersion: (): string => configStore.get('lastLaunchVersion', ''),
  setLastLaunchVersion: (value: string): void => { configStore.set('lastLaunchVersion', value); },

  // 自托管 Relay 的额外 CA 证书（PEM 文件路径）。
  // 环境变量优先：运维可以通过 REMOTEBRIDGE_EXTRA_CA_CERT 统一下发，
  // 无需每台机器手工导入；界面上导入则写进配置存储，两者并存时取环境变量。
  getExtraCaCertPath: (): string => {
    const fromEnv = process.env.REMOTEBRIDGE_EXTRA_CA_CERT?.trim();
    if (fromEnv) return fromEnv;
    return configStore.get('extraCaCertPath', '');
  },
  setExtraCaCertPath: (value: string): void => { configStore.set('extraCaCertPath', value); },

  // Host 设备身份密钥（M8）：用于签名 DTLS 指纹，首次启用 RTC 时生成。
  getHostIdentityPrivateKey: (): string => decryptField(configStore.get('hostIdentityPrivateKey', '')),
  setHostIdentityPrivateKey: (value: string): void => { configStore.set('hostIdentityPrivateKey', encryptField(value)); },
  getHostIdentityPublicKey: (): string => configStore.get('hostIdentityPublicKey', ''),
  setHostIdentityPublicKey: (value: string): void => { configStore.set('hostIdentityPublicKey', value); },

  // 批量获取所有配置
  getAll: (): ConfigSchema => configStore.store,

  // 清除所有配置
  clear: (): void => configStore.clear(),
};

// ===== 默认文件保存路径（Windows: 首个非 C 盘; 其他系统: ~/RemoteBridge-Files） =====
export async function getDefaultUploadPaths(): Promise<UploadPaths> {
  let baseDir: string;

  if (process.platform === 'win32') {
    baseDir = 'C:\\RemoteBridge-Files';
    for (const letter of ['D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M']) {
      try {
        await fs.access(`${letter}:\\`);
        baseDir = `${letter}:\\RemoteBridge-Files`;
        break;
      } catch {
        // drive not found, try next
      }
    }
  } else {
    baseDir = path.join(os.homedir(), 'RemoteBridge-Files');
  }

  return {
    images: path.join(baseDir, 'images'),
    videos: path.join(baseDir, 'videos'),
    documents: path.join(baseDir, 'documents'),
    archives: path.join(baseDir, 'archives'),
    markdown: path.join(baseDir, 'markdown'),
  };
}

export default config;
