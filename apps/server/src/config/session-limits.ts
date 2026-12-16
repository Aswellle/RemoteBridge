/**
 * Connect 会话上限（Host / Client 维度）。
 * 在消费 PIN 前检查，超限返回 SESSION_LIMIT_EXCEEDED 且 PIN 仍可复用。
 */
function positiveIntEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export const SESSION_LIMITS = {
  maxActivePerHost: positiveIntEnv(process.env.CONNECT_MAX_ACTIVE_SESSIONS_PER_HOST, 20),
  maxActivePerClient: positiveIntEnv(process.env.CONNECT_MAX_ACTIVE_SESSIONS_PER_CLIENT, 5),
} as const;
