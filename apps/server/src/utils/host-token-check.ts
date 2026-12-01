import { getHostTokenState } from '../db/client';
import { verifyHostToken, type HostTokenPayload } from './jwt';

/**
 * 旧 Host token 的宽限窗口：轮换后短时间内仍接受上一版 token，
 * 覆盖正在途中的请求；超过窗口后旧版本立即失效。
 */
export const HOST_TOKEN_GRACE_MS = (() => {
  const parsed = Number(process.env.RB_HOST_TOKEN_GRACE_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 60_000;
})();

/**
 * 校验 Host JWT 签名与轮换版本。
 *
 * - 当前版本始终接受；
 * - 上一版本仅在最近一次轮换后的宽限窗口内接受；
 * - 更早版本拒绝；
 * - DB 中没有该 Host 时保持旧行为（仅校验签名），避免迁移期/测试合成 token 被误杀。
 */
export function verifyHostTokenActive(
  token: string,
  nowMs: number = Date.now(),
): HostTokenPayload {
  const payload = verifyHostToken(token);
  const state = getHostTokenState(payload.sub);
  if (!state) return payload;

  const tokenVersion = payload.ver ?? 0;
  if (tokenVersion === state.version) return payload;

  const inGrace =
    tokenVersion === state.version - 1 &&
    state.rotatedAt !== null &&
    nowMs - state.rotatedAt * 1000 <= HOST_TOKEN_GRACE_MS;

  if (inGrace) return payload;

  throw new Error('Host token has been superseded');
}
