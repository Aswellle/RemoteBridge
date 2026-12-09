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
}

export type IceConfigResult =
  | { ok: true; data: IceConfigData }
  | { ok: false; code: 'ICE_CONFIG_UNAVAILABLE'; message: string };

const STUN_URL = /^stuns?:[^\s,]{1,512}$/i;
const TURN_URL = /^turns?:[^\s,]{1,512}$/i;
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

export function getIceConfigOptions(env: NodeJS.ProcessEnv = process.env): IceConfigOptions {
  const policy: IcePolicy = env.ICE_POLICY === 'relay' ? 'relay' : 'all';
  return {
    stunUrls: splitUrls(env.ICE_STUN_URLS),
    turnUrls: splitUrls(env.ICE_TURN_URLS),
    turnSecret: env.TURN_SHARED_SECRET ?? null,
    policy,
    ttlSeconds: clampTtl(env.TURN_CREDENTIAL_TTL_SECONDS),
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

export function isTurnConfigured(options: IceConfigOptions): boolean {
  const { turnUrls } = sanitizeIceUrls(options);
  return turnUrls.length > 0
    && typeof options.turnSecret === 'string'
    && options.turnSecret.length >= MIN_TURN_SECRET_LENGTH;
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
  // codeql[js/weak-cryptographic-algorithm]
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
  now?: number;
}): IceConfigResult {
  const options = input.options ?? getIceConfigOptions();
  const { stunUrls, turnUrls } = sanitizeIceUrls(options);
  const policy: IcePolicy = options.policy === 'relay' || input.policyOverride === 'relay'
    ? 'relay'
    : 'all';
  const now = input.now ?? Date.now();

  const iceServers: IceServerConfig[] = [];
  if (stunUrls.length > 0) {
    iceServers.push({ urls: stunUrls });
  }

  const turnReady = isTurnConfigured(options);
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

  if (turnReady && turnUrls.length > 0) {
    const expiresAt = now + options.ttlSeconds * 1000;
    const { username, credential } = buildTurnCredential(
      options.turnSecret!,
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
    },
  };
}

/** 启动检查：TURN 配置半残时在 production 拒绝启动，避免无凭证 TURN 或静默禁用。 */
export function validateTurnConfiguration(
  options: IceConfigOptions = getIceConfigOptions(),
  nodeEnv: string | undefined = process.env.NODE_ENV,
): void {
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
