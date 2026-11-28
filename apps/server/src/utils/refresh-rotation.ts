/**
 * Refresh token 轮换判定。
 *
 * 每次刷新成功都会把会话的 refresh_version +1，并签发携带新版本的 refresh token。
 * 同一版本再次出现时正常轮换；恰好落后一版且仍在宽限期内时按并发刷新处理
 * （多个标签页同时刷新，不能把先到的 token 变成错误来源）；其余旧版本视为重放。
 */
export const REFRESH_ROTATION_GRACE_SECONDS = 10;

export type RefreshRotationDecision = 'rotate' | 'grace' | 'reuse';

export function evaluateRefreshRotation(params: {
  presentedVersion: number;
  currentVersion: number;
  rotatedAt: number | null;
  now: number;
  graceSeconds?: number;
}): RefreshRotationDecision {
  const { presentedVersion, currentVersion, rotatedAt, now } = params;
  if (presentedVersion === currentVersion) return 'rotate';

  const graceSeconds = params.graceSeconds ?? REFRESH_ROTATION_GRACE_SECONDS;
  const withinGrace = rotatedAt !== null
    && rotatedAt <= now
    && now - rotatedAt <= graceSeconds;

  if (presentedVersion === currentVersion - 1 && withinGrace) return 'grace';
  return 'reuse';
}

/** token 里的 ver 缺失/非法时按 0 处理（兼容轮换上线前签发的旧 token） */
export function normalizeRefreshVersion(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
