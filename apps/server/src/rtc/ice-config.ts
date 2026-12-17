/**
 * ICE 配置与 TURN 短时凭证
 *
 * 采用 coturn REST-style 临时凭证：
 *   username   = "<expiryEpochSeconds>:rb:<role>:<scopeHash>"
 *   credential = base64(HMAC-SHA1(sharedSecret, username))
 *
 * 长期 shared secret 只存在于 Server/Coturn 运维配置，永不下发给客户端；
 * 客户端拿到的 username/credential 在 TTL 后失效，不能重新分配。
 * 未配置完整 TURN（URL 或 secret 缺失/过短）时 fail-closed：不签发任何
 * TURN 凭证，也不允许退化成匿名/静态账号。
 */
import { createHash, createHmac } from 'node:crypto';
import type { IceConfigData, IceServerConfig } from '@remotebridge/shared';
import { logger } from '../utils/logger';

export type IcePolicy = 'all' | 'relay';
export type IceRole = 'host' | 'client';

export interface IceConfigOptions {
  stunUrls: string[];
  turnUrls: string[];
  turnSecret: string | null;
  /** 服务端强制策略；请求只能收紧到 relay，不能放松 */
  policy: IcePolicy;
  ttlSeconds: number;
  /** 多地区 TURN 配置（TURN_REGIONS）；配置后优先于 turnUrls/turnSecret */
  turnRegions?: TurnRegion[];
  /** TURN_REGIONS 解析错误；非空时 TURN 不可用（fail closed） */
  turnRegionsError?: string | null;
  /** 默认区域 id（TURN_DEFAULT_REGION） */
  defaultRegion?: string | null;
}

export interface TurnRegion {
  id: string;
  urls: string[];
  secret: string;
}

export interface TurnRegionParseResult {
  regions: TurnRegion[];
  error: string | null;
}

export interface ResolvedTurnConfig {
  /** 选中的区域 id；未配置多地区时为 null */
  region: string | null;
  urls: string[];
  secret: string | null;
}

export type IceConfigResult =
  | { ok: true; data: IceConfigData }
  | { ok: false; code: 'ICE_CONFIG_UNAVAILABLE'; message: string };

const STUN_URL = /^stuns?:[^\s,]{1,512}$/i;
const TURN_URL = /^turns?:[^\s,]{1,512}$/i;
const TURN_REGION_ID = /^[a-z0-9_-]{1,32}$/;
const MIN_TURN_SECRET_LENGTH = 32;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 3600;
const DEFAULT_TTL_SECONDS = 600;

function splitUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const part of raw.split(',')) {
    const url = part.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function clampTtl(value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_TTL_SECONDS;
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(parsed)));
}

/**
 * 解析 TURN_REGIONS（JSON 数组：[{ id, urls, sharedSecret }]）。
 * 任何一项非法都整体失败（fail closed），避免部分地区带着错误配置上线。
 */
export function parseTurnRegions(raw: string | undefined): TurnRegionParseResult {
  const text = raw?.trim();
  if (!text) return { regions: [], error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { regions: [], error: 'TURN_REGIONS 不是合法 JSON' };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { regions: [], error: 'TURN_REGIONS 必须是非空数组' };
  }
  const regions: TurnRegion[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { regions: [], error: `TURN_REGIONS[${i}] 不是对象` };
    }
    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim().toLowerCase() : '';
    if (!TURN_REGION_ID.test(id)) {
      return { regions: [], error: `TURN_REGIONS[${i}].id 无效` };
    }
    if (seen.has(id)) {
      return { regions: [], error: `TURN_REGIONS[${i}].id 重复` };
    }
    const rawUrls = Array.isArray(record.urls)
      ? record.urls
      : typeof record.urls === 'string'
        ? record.urls.split(',')
        : [];
    const urls = rawUrls
      .map((url) => (typeof url === 'string' ? url.trim() : ''))
      .filter((url) => url.length > 0);
    if (urls.length === 0 || urls.some((url) => !TURN_URL.test(url))) {
      return { regions: [], error: `TURN_REGIONS[${i}].urls 无效` };
    }
    const secret = typeof record.sharedSecret === 'string' ? record.sharedSecret : '';
    if (secret.length < MIN_TURN_SECRET_LENGTH) {
      return { regions: [], error: `TURN_REGIONS[${i}].sharedSecret 长度不足 ${MIN_TURN_SECRET_LENGTH}` };
    }
    seen.add(id);
    regions.push({ id, urls: [...new Set(urls)], secret });
  }
  return { regions, error: null };
}

/** 根据请求区域选择 TURN 配置；未知区域回退默认区域（或第一个区域）。 */
export function resolveTurnConfig(
  options: IceConfigOptions,
  requestedRegion?: string | null,
): ResolvedTurnConfig {
  const regions = options.turnRegions ?? [];
  if (regions.length > 0) {
    const wanted = requestedRegion?.trim().toLowerCase();
    const chosen = (wanted && regions.find((region) => region.id === wanted))
      || (options.defaultRegion && regions.find((region) => region.id === options.defaultRegion))
      || regions[0];
    return { region: chosen.id, urls: chosen.urls, secret: chosen.secret };
  }
  return { region: null, urls: options.turnUrls, secret: options.turnSecret };
}

export function getIceConfigOptions(env: NodeJS.ProcessEnv = process.env): IceConfigOptions {
  const policy: IcePolicy = env.ICE_POLICY === 'relay' ? 'relay' : 'all';
  const parsedRegions = parseTurnRegions(env.TURN_REGIONS);
  return {
    stunUrls: splitUrls(env.ICE_STUN_URLS),
    turnUrls: splitUrls(env.ICE_TURN_URLS),
    turnSecret: env.TURN_SHARED_SECRET ?? null,
    policy,
    ttlSeconds: clampTtl(env.TURN_CREDENTIAL_TTL_SECONDS),
    turnRegions: parsedRegions.regions,
    turnRegionsError: parsedRegions.error,
    defaultRegion: env.TURN_DEFAULT_REGION?.trim().toLowerCase() || null,
  };
}

/** 校验 URL 列表；非法项丢弃而不是把原始输入回显给客户端。 */
export function sanitizeIceUrls(options: IceConfigOptions): {
  stunUrls: string[];
  turnUrls: string[];
} {
  return {
    stunUrls: options.stunUrls.filter((url) => STUN_URL.test(url)),
    turnUrls: options.turnUrls.filter((url) => TURN_URL.test(url)),
  };
}

export function isTurnConfigured(options: IceConfigOptions, region?: string | null): boolean {
  if (options.turnRegionsError) return false;
  const resolved = resolveTurnConfig(options, region);
  const turnUrls = resolved.urls.filter((url) => TURN_URL.test(url));
  return turnUrls.length > 0
    && typeof resolved.secret === 'string'
    && resolved.secret.length >= MIN_TURN_SECRET_LENGTH;
}

/** 身份在 coturn 用户名中只保留哈希前缀，避免 clientId/sessionId 进入 TURN 日志。 */
export function credentialScope(role: IceRole, identity: string): string {
  const hash = createHash('sha256').update(`${role}:${identity}`).digest('hex').slice(0, 16);
  return `${role}:${hash}`;
}

export function buildTurnCredential(
  secret: string,
  role: IceRole,
  identity: string,
  expiresAtMs: number,
): { username: string; credential: string } {
  const expirySeconds = Math.floor(expiresAtMs / 1000);
  const username = `${expirySeconds}:rb:${credentialScope(role, identity)}`;
  // coturn 的 REST 凭证（use-auth-secret）在协议层规定用 HMAC-SHA1 计算
  // password；换成 SHA-256 会让 coturn 校验失败。这不是可以自行升级的算法选择。
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

/**
 * 生成给 Host/Client 的 ICE 配置。
 * `policyOverride` 只允许 'relay'（收紧）；绝不能通过请求关闭服务端 relay policy。
 */
export function buildIceConfig(input: {
  role: IceRole;
  identity: string;
  options?: IceConfigOptions;
  policyOverride?: string | null;
  /** 请求的区域 id；未知区域回退默认区域 */
  region?: string | null;
  /** 灰度结论；未传时不写 p2pEnabled，保持旧客户端行为 */
  rollout?: { enabled: boolean; cohort: string | null };
  now?: number;
}): IceConfigResult {
  const options = input.options ?? getIceConfigOptions();
  if (options.turnRegionsError) {
    return {
      ok: false,
      code: 'ICE_CONFIG_UNAVAILABLE',
      message: 'TURN 区域配置无效',
    };
  }
  const { stunUrls } = sanitizeIceUrls(options);
  const resolved = resolveTurnConfig(options, input.region);
  const turnUrls = resolved.urls.filter((url) => TURN_URL.test(url));
  const policy: IcePolicy = options.policy === 'relay' || input.policyOverride === 'relay'
    ? 'relay'
    : 'all';
  const now = input.now ?? Date.now();

  const iceServers: IceServerConfig[] = [];
  if (stunUrls.length > 0) {
    iceServers.push({ urls: stunUrls });
  }

  const turnReady = isTurnConfigured(options, input.region);
  if (policy === 'relay' && (!turnReady || turnUrls.length === 0)) {
    // relay-only 但没有可用 TURN：不能静默退化成直连，更不能匿名中继
    return {
      ok: false,
      code: 'ICE_CONFIG_UNAVAILABLE',
      message: 'TURN 未配置，无法提供 relay-only ICE 配置',
    };
  }
  if (turnUrls.length > 0 && !turnReady) {
    // 配了 TURN URL 却缺少合法 secret：fail-closed，避免误用静态/匿名凭证
    return {
      ok: false,
      code: 'ICE_CONFIG_UNAVAILABLE',
      message: 'TURN 配置不完整',
    };
  }

  const regions = options.turnRegions ?? [];
  const regionField = {
    ...(resolved.region ? { region: resolved.region } : {}),
    // 只在真正配置了多区域时下发：客户端据此决定能否切换区域重试
    ...(regions.length > 1 ? { availableRegions: regions.map((region) => region.id) } : {}),
  };
  const rolloutField = input.rollout
    ? {
      p2pEnabled: input.rollout.enabled,
      ...(input.rollout.cohort ? { cohort: input.rollout.cohort } : {}),
    }
    : {};

  if (turnReady && turnUrls.length > 0) {
    const expiresAt = now + options.ttlSeconds * 1000;
    const { username, credential } = buildTurnCredential(
      resolved.secret!,
      input.role,
      input.identity,
      expiresAt,
    );
    iceServers.push({ urls: turnUrls, username, credential });
    return {
      ok: true,
      data: {
        iceServers,
        expiresAt,
        policy,
        turnEnabled: true,
        ttlSeconds: options.ttlSeconds,
        ...regionField,
        ...rolloutField,
      },
    };
  }

  return {
    ok: true,
    data: {
      iceServers,
      expiresAt: 0,
      policy,
      turnEnabled: false,
      ttlSeconds: 0,
      ...regionField,
      ...rolloutField,
    },
  };
}

/** 启动检查：TURN 配置半残时在 production 拒绝启动，避免无凭证 TURN 或静默禁用。 */
export function validateTurnConfiguration(
  options: IceConfigOptions = getIceConfigOptions(),
  nodeEnv: string | undefined = process.env.NODE_ENV,
): void {
  if (options.turnRegionsError) {
    if (nodeEnv === 'production') {
      throw new Error(`TURN 配置无效: ${options.turnRegionsError}`);
    }
    logger.warn({ reason: options.turnRegionsError }, 'TURN 区域配置无效（TURN 将被禁用）');
    return;
  }
  const regions = options.turnRegions ?? [];
  if (regions.length > 0) {
    if (options.defaultRegion && !regions.some((region) => region.id === options.defaultRegion)) {
      const message = 'TURN_DEFAULT_REGION 未匹配任何 TURN_REGIONS 条目';
      if (nodeEnv === 'production') {
        throw new Error(`TURN 配置无效: ${message}`);
      }
      logger.warn({ reason: message }, 'TURN 默认区域无效（回退第一个区域）');
    }
    return;
  }

  const hasUrls = sanitizeIceUrls(options).turnUrls.length > 0;
  const secret = options.turnSecret;
  const secretInvalid = !!secret && secret.length < MIN_TURN_SECRET_LENGTH;
  if (!hasUrls && !secret) return;

  const message = !hasUrls
    ? 'TURN_SHARED_SECRET 已配置但 ICE_TURN_URLS 为空'
    : !secret
      ? 'ICE_TURN_URLS 已配置但缺少 TURN_SHARED_SECRET'
      : secretInvalid
        ? `TURN_SHARED_SECRET 长度不足 ${MIN_TURN_SECRET_LENGTH}`
        : null;
  if (!message) return;
  if (nodeEnv === 'production') {
    throw new Error(`TURN 配置无效: ${message}`);
  }
  logger.warn({ reason: message }, 'TURN 配置无效（TURN 将被禁用）');
}
