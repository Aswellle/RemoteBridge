/**
 * ConnectionProfile 迁移与校验（纯函数，不依赖 Electron）
 *
 * 旧版本只保存 relayUrl / relayApiUrl。首次升级时按 URL 是否为回环地址
 * 自动映射为 local / custom，确保已有用户继续连接原来的 Relay。
 *
 * cloud（官方 Connect）只有在显式配置了 API/WS 端点时才可用；仓库不硬编码
 * 任何官方域名，也不把尚未部署的服务设为默认。
 */
import {
  isLoopbackHostname,
  type ConnectionMode,
  type ConnectionProfile,
  type TransferPolicy,
} from '@remotebridge/shared';

export { isLoopbackHostname };

export const CONNECTION_PROFILE_VERSION = 1;

export interface LegacyRelayConfig {
  relayUrl: string;
  relayApiUrl: string;
}

export interface CloudEndpoints {
  apiUrl?: string;
  wsUrl?: string;
  /** 可选的 Web 客户端 Origin；缺省从 apiUrl 推导 */
  webOrigin?: string;
}

export interface ProfileResolution {
  profile: ConnectionProfile;
  /** 旧配置迁移或不合法配置被替换，需要写回存储 */
  migrated: boolean;
  /** 是否应把 profile 写回存储（cloud 暂不可用时不覆盖原值） */
  persist: boolean;
  cloudAvailable: boolean;
  warning?: string;
}

const WS_PROTOCOLS = new Set(['ws:', 'wss:']);
const API_PROTOCOLS = new Set(['http:', 'https:']);
const MODES: readonly ConnectionMode[] = ['local', 'custom', 'connect', 'cloud'];
const POLICIES: readonly TransferPolicy[] = ['auto', 'relay-only', 'legacy-ws'];

function parseUrl(value: unknown, protocols: Set<string>): URL | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value);
    if (!protocols.has(url.protocol)) return null;
    // 凭证不能出现在 Relay URL 中（会进入日志/诊断信息）
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * 本机模式的 Relay 只监听 127.0.0.1（IPv4），而 Node/Electron 常把 localhost 解析为 ::1，
 * 导致本机模式保存 localhost 后首次连接失败。这里统一把回环别名规范化为 127.0.0.1。
 */
export function canonicalizeLocalModeUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '[::1]' || host === '::1') {
      url.hostname = '127.0.0.1';
      return url.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

export function deriveModeFromUrls(
  wsUrl: string,
  apiUrl: string,
): 'local' | 'custom' {
  const ws = parseUrl(wsUrl, WS_PROTOCOLS);
  const api = parseUrl(apiUrl, API_PROTOCOLS);
  if (ws && api && isLoopbackHostname(ws.hostname) && isLoopbackHostname(api.hostname)) {
    return 'local';
  }
  return 'custom';
}

function sanitizeWebOrigin(value: unknown): string | undefined {
  const url = parseUrl(value, API_PROTOCOLS);
  return url ? url.origin : undefined;
}

/**
 * 校验并规范化一个完整的 ConnectionProfile。
 * URL 协议、凭证、模式、传输策略不合法时返回 null。
 */
export function normalizeConnectionProfile(input: unknown): ConnectionProfile | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;

  const rawMode = MODES.includes(raw.mode as ConnectionMode)
    ? (raw.mode as ConnectionMode)
    : null;
  // 旧版本写入的 cloud 归一化为 connect
  const mode = rawMode === 'cloud' ? 'connect' : rawMode;
  const ws = parseUrl(raw.wsUrl, WS_PROTOCOLS);
  const api = parseUrl(raw.apiUrl, API_PROTOCOLS);
  if (!mode || !ws || !api) return null;

  const transferPolicy = POLICIES.includes(raw.transferPolicy as TransferPolicy)
    ? (raw.transferPolicy as TransferPolicy)
    : 'legacy-ws';
  const webOrigin = sanitizeWebOrigin(raw.webOrigin);

  const wsUrl = mode === 'local' ? canonicalizeLocalModeUrl(raw.wsUrl as string) : (raw.wsUrl as string);
  const apiUrl = mode === 'local' ? canonicalizeLocalModeUrl(raw.apiUrl as string) : (raw.apiUrl as string);
  return {
    mode,
    wsUrl,
    apiUrl,
    transferPolicy,
    rtcEnabled: raw.rtcEnabled === true,
    ...(webOrigin ? { webOrigin } : {}),
  };
}

function normalizeCloudEndpoints(
  endpoints?: CloudEndpoints,
): { apiUrl: string; wsUrl: string; webOrigin: string } | null {
  const api = parseUrl(endpoints?.apiUrl, API_PROTOCOLS);
  const ws = parseUrl(endpoints?.wsUrl, WS_PROTOCOLS);
  if (!api || !ws) return null;
  const webOrigin = sanitizeWebOrigin(endpoints?.webOrigin) ?? api.origin;
  return { apiUrl: endpoints!.apiUrl!, wsUrl: endpoints!.wsUrl!, webOrigin };
}

/**
 * 旧配置迁移：合法 URL 保留原值；不合法时退回到调用方提供的默认值。
 * 两端的 host 都是回环地址才算 local，否则为 custom。
 */
export function migrateLegacyRelayConfig(
  legacy: LegacyRelayConfig,
  options?: { fallback?: LegacyRelayConfig; rtcEnabled?: boolean },
): ConnectionProfile {
  const fallback = options?.fallback ?? {
    relayUrl: 'ws://127.0.0.1:3002/ws',
    relayApiUrl: 'http://127.0.0.1:3002/api/v1',
  };
  const wsUrl = parseUrl(legacy.relayUrl, WS_PROTOCOLS)
    ? legacy.relayUrl
    : fallback.relayUrl;
  const apiUrl = parseUrl(legacy.relayApiUrl, API_PROTOCOLS)
    ? legacy.relayApiUrl
    : fallback.relayApiUrl;

  const mode = deriveModeFromUrls(wsUrl, apiUrl);
  return {
    mode,
    wsUrl: mode === 'local' ? canonicalizeLocalModeUrl(wsUrl) : wsUrl,
    apiUrl: mode === 'local' ? canonicalizeLocalModeUrl(apiUrl) : apiUrl,
    transferPolicy: 'legacy-ws',
    rtcEnabled: options?.rtcEnabled === true,
  };
}

/**
 * 读取配置时的统一入口：
 * - 版本与内容合法 → 原样使用；
 * - 旧版本/损坏 → 按 relayUrl/relayApiUrl 迁移并写回；
 * - cloud 但未配置官方端点 → 暂时按 URL 回退为 local/custom，且不覆盖存储，
 *   待官方 Connect 配置可用后再启用。
 */
export function resolveConnectionProfile(params: {
  stored: unknown;
  storedVersion: unknown;
  legacy: LegacyRelayConfig;
  fallbackLegacy?: LegacyRelayConfig;
  cloudEndpoints?: CloudEndpoints;
  rtcEnabled?: boolean;
  /** 新安装默认使用 RemoteBridge Connect（仅 staging/正式服务启用时打开） */
  defaultConnect?: boolean;
}): ProfileResolution {
  const rtcEnabled = params.rtcEnabled === true;
  const cloud = normalizeCloudEndpoints(params.cloudEndpoints);
  const cloudAvailable = cloud !== null;

  const storedIsCurrent =
    params.storedVersion === CONNECTION_PROFILE_VERSION
      ? normalizeConnectionProfile(params.stored)
      : null;

  if (storedIsCurrent) {
    if (storedIsCurrent.mode === 'connect' && !cloudAvailable) {
      return {
        profile: {
          ...storedIsCurrent,
          mode: deriveModeFromUrls(storedIsCurrent.wsUrl, storedIsCurrent.apiUrl),
          rtcEnabled,
        },
        migrated: false,
        persist: false,
        cloudAvailable: false,
        warning: '官方 Connect 端点未配置，暂时使用已保存的 Relay 地址',
      };
    }
    return {
      profile: {
        ...storedIsCurrent,
        // Connect profile 的 Web Origin 以当前部署配置为准；缺失时补齐
        ...(storedIsCurrent.mode === 'connect' && !storedIsCurrent.webOrigin && cloud
          ? { webOrigin: cloud.webOrigin }
          : {}),
        // RTC 当前只有环境变量总开关；profile 中保存的值不阻止运维打开能力
        rtcEnabled,
      },
      migrated: false,
      persist: false,
      cloudAvailable,
    };
  }

  // 全新安装：没有已保存 profile，且旧字段仍是无自定义的默认回环地址。
  // 已有用户（哪怕是旧版本升级）只要改过 Relay 地址，就继续保留自托管配置。
  const defaultLegacy = params.fallbackLegacy ?? {
    relayUrl: 'ws://127.0.0.1:3002/ws',
    relayApiUrl: 'http://127.0.0.1:3002/api/v1',
  };
  const freshInstall =
    params.stored == null &&
    !(typeof params.storedVersion === 'number' && params.storedVersion > 0) &&
    params.legacy.relayUrl === defaultLegacy.relayUrl &&
    params.legacy.relayApiUrl === defaultLegacy.relayApiUrl;
  if (freshInstall && params.defaultConnect === true && cloud) {
    return {
      profile: {
        mode: 'connect',
        apiUrl: cloud.apiUrl,
        wsUrl: cloud.wsUrl,
        webOrigin: cloud.webOrigin,
        transferPolicy: 'auto',
        rtcEnabled,
      },
      migrated: true,
      persist: true,
      cloudAvailable: true,
    };
  }

  const profile = migrateLegacyRelayConfig(params.legacy, {
    fallback: params.fallbackLegacy,
    rtcEnabled,
  });
  return {
    profile,
    migrated: true,
    persist: true,
    cloudAvailable,
    ...(params.stored != null ||
    (typeof params.storedVersion === 'number' && params.storedVersion > 0)
      ? { warning: '连接配置版本无效，已按旧 Relay 地址迁移' }
      : {}),
  };
}
