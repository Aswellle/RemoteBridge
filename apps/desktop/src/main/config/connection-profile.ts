/**
 * ConnectionProfile 迁移与校验（纯函数，不依赖 Electron）
 *
 * 旧版本只保存 relayUrl / relayApiUrl。首次升级时按 URL 是否为回环地址
 * 自动映射为 local / custom，确保已有用户继续连接原来的 Relay。
 *
 * cloud（官方 Connect）只有在显式配置了 API/WS 端点时才可用；仓库不硬编码
 * 任何官方域名，也不把尚未部署的服务设为默认。
 */
import type {
  ConnectionMode,
  ConnectionProfile,
  TransferPolicy,
} from '@remotebridge/shared';

export const CONNECTION_PROFILE_VERSION = 1;

export interface LegacyRelayConfig {
  relayUrl: string;
  relayApiUrl: string;
}

export interface CloudEndpoints {
  apiUrl?: string;
  wsUrl?: string;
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
const MODES: readonly ConnectionMode[] = ['local', 'custom', 'cloud'];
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

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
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

  const mode = MODES.includes(raw.mode as ConnectionMode)
    ? (raw.mode as ConnectionMode)
    : null;
  const ws = parseUrl(raw.wsUrl, WS_PROTOCOLS);
  const api = parseUrl(raw.apiUrl, API_PROTOCOLS);
  if (!mode || !ws || !api) return null;

  const transferPolicy = POLICIES.includes(raw.transferPolicy as TransferPolicy)
    ? (raw.transferPolicy as TransferPolicy)
    : 'legacy-ws';
  const webOrigin = sanitizeWebOrigin(raw.webOrigin);

  return {
    mode,
    wsUrl: raw.wsUrl as string,
    apiUrl: raw.apiUrl as string,
    transferPolicy,
    rtcEnabled: raw.rtcEnabled === true,
    ...(webOrigin ? { webOrigin } : {}),
  };
}

function normalizeCloudEndpoints(
  endpoints?: CloudEndpoints,
): { apiUrl: string; wsUrl: string } | null {
  const api = parseUrl(endpoints?.apiUrl, API_PROTOCOLS);
  const ws = parseUrl(endpoints?.wsUrl, WS_PROTOCOLS);
  if (!api || !ws) return null;
  return { apiUrl: endpoints!.apiUrl!, wsUrl: endpoints!.wsUrl! };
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

  return {
    mode: deriveModeFromUrls(wsUrl, apiUrl),
    wsUrl,
    apiUrl,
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
}): ProfileResolution {
  const rtcEnabled = params.rtcEnabled === true;
  const cloud = normalizeCloudEndpoints(params.cloudEndpoints);
  const cloudAvailable = cloud !== null;

  const storedIsCurrent =
    params.storedVersion === CONNECTION_PROFILE_VERSION
      ? normalizeConnectionProfile(params.stored)
      : null;

  if (storedIsCurrent) {
    if (storedIsCurrent.mode === 'cloud' && !cloudAvailable) {
      return {
        profile: {
          ...storedIsCurrent,
          mode: deriveModeFromUrls(storedIsCurrent.wsUrl, storedIsCurrent.apiUrl),
          rtcEnabled: rtcEnabled && storedIsCurrent.rtcEnabled,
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
        rtcEnabled: rtcEnabled && storedIsCurrent.rtcEnabled,
      },
      migrated: false,
      persist: false,
      cloudAvailable,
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
