/**
 * Browser ICE 配置
 *
 * - 首选 `GET /network/ice-config` 下发的短时 TURN 凭证（M6）；
 * - Server 不可达时退回构建期 `NEXT_PUBLIC_RTC_STUN_URLS`（STUN-only）；
 * - `NEXT_PUBLIC_RTC_ICE_POLICY=relay` 与 Server policy 都只能收紧到 relay；
 * - relay-only 但没有任何可用 TURN 时 fail-closed，P2P 不启动，继续 Legacy WSS。
 *
 * 长期 TURN shared secret 永不下发到浏览器。
 */
import {
  classifyIceFailure,
  type IceConfigData,
  type IceServerConfig,
  type PeerFailureCode,
} from '@remotebridge/shared';
import { RELAY_API_URL } from '@/lib/env';
import { logger } from '@/lib/logger';

export interface BrowserIceConfigResult {
  iceServers: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
}

const STUN_URL = /^stuns?:[^\s,]+$/i;
const TURN_URL = /^turns?:[^\s,]+$/i;
const FETCH_TIMEOUT_MS = 5000;
const REFRESH_MARGIN_MS = 60_000;
const NO_TURN_CACHE_MS = 5 * 60_000;

export function parseStunUrls(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const part of raw.split(',')) {
    const url = part.trim();
    if (!url || !STUN_URL.test(url) || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

export function buildBrowserIceConfig(
  rawUrls?: string | null,
  rawPolicy?: string | null,
): BrowserIceConfigResult {
  const urls = parseStunUrls(rawUrls);
  return {
    iceServers: urls.length > 0 ? [{ urls }] : [],
    ...(rawPolicy === 'relay' ? { iceTransportPolicy: 'relay' as const } : {}),
  };
}

export function getBrowserIceConfig(): BrowserIceConfigResult {
  return buildBrowserIceConfig(
    process.env.NEXT_PUBLIC_RTC_STUN_URLS,
    process.env.NEXT_PUBLIC_RTC_ICE_POLICY,
  );
}

function sanitizeServer(server: IceServerConfig): RTCIceServer | null {
  if (!Array.isArray(server.urls)) return null;
  const urls: string[] = [];
  for (const url of server.urls) {
    if (typeof url !== 'string') continue;
    if (STUN_URL.test(url) || TURN_URL.test(url)) urls.push(url);
  }
  if (urls.length === 0) return null;
  const isTurn = urls.some((url) => TURN_URL.test(url));
  if (!isTurn) return { urls };
  if (
    typeof server.username !== 'string' ||
    typeof server.credential !== 'string' ||
    server.username.length === 0 ||
    server.credential.length === 0
  ) {
    return null;
  }
  return { urls, username: server.username, credential: server.credential };
}

export function buildBrowserIceConfigFromApi(
  data: IceConfigData,
  envPolicy?: string | null,
): BrowserIceConfigResult {
  const iceServers: RTCIceServer[] = [];
  const seen = new Set<string>();
  for (const server of data.iceServers) {
    const sanitized = sanitizeServer(server);
    if (!sanitized) continue;
    iceServers.push(sanitized);
    for (const url of sanitized.urls as string[]) seen.add(url);
  }
  // 构建期 STUN 只作补充，不会覆盖 Server 的 TURN 凭证或放松 relay policy
  const envStun = parseStunUrls(process.env.NEXT_PUBLIC_RTC_STUN_URLS).filter((url) => !seen.has(url));
  if (envStun.length > 0) iceServers.push({ urls: envStun });

  const relay = data.policy === 'relay' || envPolicy === 'relay';
  return {
    iceServers,
    ...(relay ? { iceTransportPolicy: 'relay' as const } : {}),
  };
}

export function hasTurnServer(config: BrowserIceConfigResult): boolean {
  return config.iceServers.some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((url) => TURN_URL.test(url));
  });
}

export function isBrowserIceConfigUsable(config: BrowserIceConfigResult): boolean {
  return config.iceTransportPolicy !== 'relay' || hasTurnServer(config);
}

/**
 * 把 ICE 配置问题映射成两端共用的失败码。
 *
 * P2P 不可用时 UI 与日志需要区分「部署没配 TURN」和「凭证/区域故障」，
 * 否则用户只能看到一句笼统的「P2P 不可用」。
 */
export function classifyBrowserIceFailure(
  config: BrowserIceConfigResult,
): PeerFailureCode | null {
  const relayPolicy = config.iceTransportPolicy === 'relay';
  const hasTurn = hasTurnServer(config);
  if (!relayPolicy && hasTurn) return null;
  return classifyIceFailure({ relayPolicy, hasTurn });
}

/** 服务端灰度结论：false 时客户端直接留在 Legacy WSS */
export function isP2pAllowedByRollout(data: IceConfigData | undefined): boolean {
  if (!data) return true;
  return data.p2pEnabled !== false;
}

interface CacheEntry {
  config: BrowserIceConfigResult;
  refreshAt: number;
  p2pAllowed: boolean;
  region: string | null;
  availableRegions: string[];
}

let cached: CacheEntry | null = null;
let inflight: Promise<BrowserIceResult> | null = null;

export interface IceConfigFetchResponse {
  success?: boolean;
  data?: IceConfigData;
}

export async function fetchBrowserIceConfig(
  apiBase: string = RELAY_API_URL,
  fetchImpl: typeof fetch = fetch,
  regionOverride?: string | null,
): Promise<{
  config: BrowserIceConfigResult;
  refreshAt: number;
  p2pAllowed: boolean;
  region: string | null;
  availableRegions: string[];
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const region = regionOverride?.trim() || process.env.NEXT_PUBLIC_RTC_TURN_REGION?.trim();
    const url = `${apiBase.replace(/\/$/, '')}/network/ice-config${region ? `?region=${encodeURIComponent(region)}` : ''}`;
    const response = await fetchImpl(url, {
      credentials: 'include',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json() as IceConfigFetchResponse;
    if (!body?.data || !Array.isArray(body.data.iceServers)) {
      throw new Error('invalid ice-config response');
    }
    const config = buildBrowserIceConfigFromApi(
      body.data,
      process.env.NEXT_PUBLIC_RTC_ICE_POLICY,
    );
    const expiresAt = Number(body.data.expiresAt) || 0;
    const refreshAt = expiresAt > 0
      ? Math.max(Date.now() + 30_000, expiresAt - REFRESH_MARGIN_MS)
      : Date.now() + NO_TURN_CACHE_MS;
    return {
      config,
      refreshAt,
      p2pAllowed: isP2pAllowedByRollout(body.data),
      region: typeof body.data.region === 'string' ? body.data.region : null,
      availableRegions: Array.isArray(body.data.availableRegions)
        ? body.data.availableRegions.filter((id): id is string => typeof id === 'string')
        : [],
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 选择下一个 TURN 区域。
 *
 * 只有服务端配置了多个区域时才有意义：当前区域连不通（TURN 故障或区域
 * 网络问题）时按列表顺序轮换，避免同一区域反复失败。
 */
export function pickNextRegion(
  current: string | null,
  available: readonly string[],
): string | null {
  if (available.length < 2) return null;
  if (!current) return available[0] ?? null;
  const index = available.indexOf(current);
  if (index < 0) return available[0] ?? null;
  return available[(index + 1) % available.length] ?? null;
}

/**
 * 返回浏览器当前可用 ICE 配置与灰度结论；Server 失败时退回构建期 STUN 配置。
 *
 * 灰度关闭时仍然返回配置（调用方据此决定是否启动 P2P），而不是返回空配置：
 * 「服务端不允许 P2P」与「拿不到 ICE 配置」是两种不同的回退原因。
 */
export interface BrowserIceResult {
  config: BrowserIceConfigResult;
  p2pAllowed: boolean;
  /** 本次生效的 TURN 区域；未配置多区域时为 null */
  region: string | null;
  /** 服务端可选区域；多区域时用于故障切换 */
  availableRegions: string[];
}

export async function getBrowserIceConfigAsync(
  force = false,
  regionOverride?: string | null,
): Promise<BrowserIceResult> {
  const now = Date.now();
  if (!force && !regionOverride && cached && cached.refreshAt > now) {
    return {
      config: cached.config,
      p2pAllowed: cached.p2pAllowed,
      region: cached.region,
      availableRegions: cached.availableRegions,
    };
  }
  if (inflight && !regionOverride) return inflight;

  const run = (async () => {
    try {
      const result = await fetchBrowserIceConfig(RELAY_API_URL, fetch, regionOverride);
      cached = {
        config: result.config,
        refreshAt: result.refreshAt,
        p2pAllowed: result.p2pAllowed,
        region: result.region,
        availableRegions: result.availableRegions,
      };
      return {
        config: result.config,
        p2pAllowed: result.p2pAllowed,
        region: result.region,
        availableRegions: result.availableRegions,
      };
    } catch (err) {
      logger.warn('获取 Server ICE 配置失败，使用构建期 STUN 配置:', err);
      // 拿不到服务端灰度结论时 fail-closed：不能绕过 kill switch / rollout，
      // 文件传输继续走 Legacy WSS。
      return {
        config: getBrowserIceConfig(),
        p2pAllowed: false,
        region: null,
        availableRegions: [],
      };
    }
  })();

  if (regionOverride) return run;
  inflight = run.finally(() => {
    inflight = null;
  });
  return inflight;
}

/** Test-only: clear cache. */
export function resetBrowserIceConfigForTests(): void {
  cached = null;
  inflight = null;
}
