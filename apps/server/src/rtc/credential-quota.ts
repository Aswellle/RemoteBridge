/**
 * TURN 短时凭证签发配额
 *
 * 凭证是自包含的 HMAC，服务端无法回收已签发凭证，因此用「签发速率」作为
 * 分配量代理指标：按身份（Host/Client）与全局分别限流，防止单个账号或
 * 被盗账号在凭证有效期内无限申请、把 TURN 当免费代理。
 *
 * 限额只存在于进程内存：单实例部署与现有 room/transfer 状态一致；多实例
 * 前需迁移到共享存储（M8）。
 */

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const MAX_TRACKED_IDENTITIES = 10_000;

interface IdentityWindow {
  timestamps: number[];
}

const identities = new Map<string, IdentityWindow>();
let globalTimestamps: number[] = [];
let lastCleanup = 0;

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export interface QuotaOptions {
  maxPerIdentityPerHour?: number;
  maxGlobalPerMinute?: number;
}

export type QuotaDecision =
  | { ok: true }
  | { ok: false; reason: 'identity' | 'global' };

function trimWindow(timestamps: number[], cutoff: number): number[] {
  let index = 0;
  while (index < timestamps.length && timestamps[index] <= cutoff) index += 1;
  return index === 0 ? timestamps : timestamps.slice(index);
}

function cleanup(now: number): void {
  if (now - lastCleanup < 10 * MINUTE_MS) return;
  lastCleanup = now;
  const cutoff = now - HOUR_MS;
  for (const [key, window] of identities) {
    if (window.timestamps.length === 0 || window.timestamps[window.timestamps.length - 1] <= cutoff) {
      identities.delete(key);
    }
  }
  globalTimestamps = trimWindow(globalTimestamps, now - MINUTE_MS);
}

export interface TurnQuotaLimits {
  maxPerIdentityPerHour: number;
  maxGlobalPerMinute: number;
}

/** 当前生效的 TURN 凭证配额（供签发与运维概览共用）。 */
export function getTurnQuotaLimits(env: NodeJS.ProcessEnv = process.env): TurnQuotaLimits {
  return {
    maxPerIdentityPerHour: positiveInt(env.TURN_CREDENTIAL_MAX_PER_HOUR, 30),
    maxGlobalPerMinute: positiveInt(env.TURN_CREDENTIAL_GLOBAL_MAX_PER_MINUTE, 120),
  };
}

export function checkTurnCredentialQuota(
  identity: string,
  options: QuotaOptions = {},
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): QuotaDecision {
  cleanup(now);
  const limits = getTurnQuotaLimits(env);
  const maxPerIdentity = options.maxPerIdentityPerHour ?? limits.maxPerIdentityPerHour;
  const maxGlobal = options.maxGlobalPerMinute ?? limits.maxGlobalPerMinute;

  globalTimestamps = trimWindow(globalTimestamps, now - MINUTE_MS);
  if (globalTimestamps.length >= maxGlobal) {
    return { ok: false, reason: 'global' };
  }

  const window = identities.get(identity) ?? { timestamps: [] };
  window.timestamps = trimWindow(window.timestamps, now - HOUR_MS);
  if (window.timestamps.length >= maxPerIdentity) {
    identities.set(identity, window);
    return { ok: false, reason: 'identity' };
  }

  window.timestamps.push(now);
  if (identities.size >= MAX_TRACKED_IDENTITIES && !identities.has(identity)) {
    // 超量时先清理最旧身份，避免无界增长（身份哈希不是敏感数据）
    const oldest = identities.keys().next().value;
    if (oldest) identities.delete(oldest);
  }
  identities.set(identity, window);
  globalTimestamps.push(now);
  return { ok: true };
}

/** Test-only: reset quota state. */
export function resetTurnCredentialQuotaForTests(): void {
  identities.clear();
  globalTimestamps = [];
  lastCleanup = 0;
}

/** Test-only: current tracked identity count. */
export function trackedTurnIdentityCount(): number {
  return identities.size;
}
