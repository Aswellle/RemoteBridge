/**
 * Host 动态 ICE 配置（Server 短时 TURN 凭证）
 *
 * - 启动/连接时请求 `GET {relayApiUrl}/network/ice-config`；
 * - 凭证到期前刷新；Server 不可达或返回错误时退回本地 STUN-only 配置，
 *   不阻塞 Legacy WSS；
 * - relay-only 但拿不到 TURN 时返回不可用配置，由 setup 放弃 P2P。
 */
import { config } from '../config/store';
import log from '../logger';
import {
  buildRtcIceConfigFromApi,
  getRtcIceConfig,
  isIceConfigUsable,
  type IceConfigApiData,
  type RtcIceConfig,
} from './ice-config';

const FETCH_TIMEOUT_MS = 5000;
const REFRESH_MARGIN_MS = 60_000;
const NO_TURN_CACHE_MS = 5 * 60_000;

interface CacheEntry {
  config: RtcIceConfig;
  refreshAt: number;
}

let cached: CacheEntry | null = null;
let inflight: Promise<RtcIceConfig> | null = null;
/** 最近一次服务端灰度结论；尚未拿到成功响应时 fail-closed（不允许 P2P） */
let lastP2pAllowed = false;
let refreshTimer: NodeJS.Timeout | null = null;
let refreshTarget: ((config: RtcIceConfig) => void) | null = null;

export interface HostIceConfigResponse {
  success?: boolean;
  data?: IceConfigApiData & {
    expiresAt?: number;
    /** 服务端灰度结论；false 表示本 Host 不应启用 P2P */
    p2pEnabled?: boolean;
    cohort?: string;
  };
}

/** 服务端灰度结论；缺省视为允许，保持旧服务端行为 */
export function isHostP2pAllowed(data: HostIceConfigResponse['data'] | undefined): boolean {
  if (!data) return true;
  return data.p2pEnabled !== false;
}

/**
 * 最近一次 ICE 配置请求得到的灰度结论。
 *
 * 单独保存而不是塞进 RtcIceConfig：灰度是部署策略，与 ICE 服务器列表
 * 无关；混在一起会让每个调用方都要解构一次。
 */
export function isHostP2pEnabled(): boolean {
  return lastP2pAllowed;
}

export async function fetchHostIceConfig(
  apiUrl: string,
  hostToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ config: RtcIceConfig; refreshAt: number; p2pAllowed: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const region = process.env.RTC_TURN_REGION?.trim();
    const url = `${apiUrl.replace(/\/$/, '')}/network/ice-config${region ? `?region=${encodeURIComponent(region)}` : ''}`;
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${hostToken}` },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const body = await response.json() as HostIceConfigResponse;
    if (!body?.data || !Array.isArray(body.data.iceServers)) {
      throw new Error('invalid ice-config response');
    }
    const ice = buildRtcIceConfigFromApi(body.data);
    const expiresAt = Number(body.data.expiresAt) || 0;
    const refreshAt = expiresAt > 0
      ? Math.max(Date.now() + 30_000, expiresAt - REFRESH_MARGIN_MS)
      : Date.now() + NO_TURN_CACHE_MS;
    const p2pAllowed = isHostP2pAllowed(body.data);
    lastP2pAllowed = p2pAllowed;
    return { config: ice, refreshAt, p2pAllowed };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 返回当前可用 ICE 配置：缓存有效时直接复用，否则请求 Server；
 * 请求失败/配置不可用时退回 env 静态配置。
 */
export async function resolveHostIceConfig(force = false): Promise<RtcIceConfig> {
  const now = Date.now();
  if (!force && cached && cached.refreshAt > now) {
    return cached.config;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    const fallback = getRtcIceConfig();
    try {
      const result = await fetchHostIceConfig(config.getRelayApiUrl(), config.getHostToken());
      if (!isIceConfigUsable(result.config)) {
        throw new Error('relay-only 但 Server 未提供 TURN');
      }
      cached = { config: result.config, refreshAt: result.refreshAt };
      return result.config;
    } catch (err) {
      log.warn('获取 Server ICE 配置失败，使用本地回退配置:', err);
      return fallback;
    }
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** 定时刷新并通过回调更新 PeerManager；重复调用先清理旧定时器。 */
export function startHostIceRefresh(
  apply: (config: RtcIceConfig) => void,
  intervalMs = 4 * 60_000,
): void {
  stopHostIceRefresh();
  refreshTarget = apply;
  refreshTimer = setInterval(() => {
    void resolveHostIceConfig(true).then((next) => {
      refreshTarget?.(next);
    }).catch(() => {});
  }, intervalMs);
  refreshTimer.unref?.();
}

export function stopHostIceRefresh(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  refreshTarget = null;
}

/** Test-only: clear cache and timers. */
export function resetHostIceConfigForTests(): void {
  stopHostIceRefresh();
  cached = null;
  inflight = null;
  lastP2pAllowed = false;
}
