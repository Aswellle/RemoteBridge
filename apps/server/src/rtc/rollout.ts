/**
 * P2P 灰度开关（canary rollout）
 *
 * 部署侧需要能「只对一小部分会话启用 P2P」，并在出问题时立刻全量关掉，
 * 而不是改客户端构建。这里给出两个环境变量：
 *
 * - `RTC_KILL_SWITCH=1`：立即对所有会话关闭 P2P（优先级最高）
 * - `RTC_ROLLOUT_PERCENT=0..100`：按身份稳定分桶的启用比例，未设置时视为 100
 *
 * 分桶必须稳定：同一 identity 每次都落到同一 cohort，否则同一用户会在
 * 「能用 P2P / 不能用」之间反复切换，传输路径来回抖动。因此用身份哈希而
 * 不是随机数，且不引入时间因子。
 */
import { createHash } from 'node:crypto';

export interface RolloutOptions {
  /** 全局 kill switch：开启后所有会话都不启用 P2P */
  killSwitch: boolean;
  /** 启用比例（0–100） */
  percent: number;
}

export interface RolloutDecision {
  enabled: boolean;
  /** 命中比例时返回 cohort 标签，便于日志与指标按桶聚合 */
  cohort: string | null;
  percent: number;
}

const COHORT_BUCKETS = 100;

function parsePercent(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 100;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 100;
  return Math.min(COHORT_BUCKETS, Math.max(0, Math.floor(parsed)));
}

function isTruthy(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

export function getRolloutOptions(env: NodeJS.ProcessEnv = process.env): RolloutOptions {
  return {
    killSwitch: isTruthy(env.RTC_KILL_SWITCH),
    percent: parsePercent(env.RTC_ROLLOUT_PERCENT),
  };
}

/**
 * 稳定分桶：把身份映射到 0–99 的桶号。
 *
 * 用 sha256 而不是取模字符串长度，避免相似身份（同一前缀的 clientId）
 * 落到相邻桶导致灰度分布不均。
 */
export function cohortBucket(identity: string): number {
  const digest = createHash('sha256').update(identity).digest();
  return digest[0] % COHORT_BUCKETS;
}

export function resolveRollout(
  identity: string,
  options: RolloutOptions = getRolloutOptions(),
): RolloutDecision {
  if (options.killSwitch) {
    return { enabled: false, cohort: null, percent: 0 };
  }
  if (options.percent >= COHORT_BUCKETS) {
    return { enabled: true, cohort: 'all', percent: options.percent };
  }
  if (options.percent <= 0) {
    return { enabled: false, cohort: null, percent: 0 };
  }
  const bucket = cohortBucket(identity);
  const enabled = bucket < options.percent;
  return {
    enabled,
    cohort: enabled ? `p${options.percent}` : null,
    percent: options.percent,
  };
}
