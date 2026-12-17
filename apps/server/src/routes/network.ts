/**
 * 网络/ICE 配置路由
 *
 * GET /network/ice-config
 * - Host JWT 或 Client access token（Bearer 或 rb_access cookie）均可；
 * - 返回 STUN 与短时 TURN 凭证，长期 shared secret 永不出服务端；
 * - TURN 未配置时返回 STUN-only（或 relay-only 下明确失败）；
 * - 按身份限流，签发失败返回可区分错误码，客户端继续走 Legacy WSS。
 */
import { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client';
import { sessions } from '../db/schema';
import { extractTokenFromRequest, verifyAccessToken } from '../utils/jwt';
import { verifyHostTokenActive } from '../utils/host-token-check';
import {
  buildIceConfig,
  getIceConfigOptions,
  isTurnConfigured,
  type IceRole,
} from '../rtc/ice-config';
import { checkTurnCredentialQuota } from '../rtc/credential-quota';
import { recordIceConfig, recordTurnCredential } from '../rtc/metrics';
import { resolveRollout } from '../rtc/rollout';

export async function networkRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/network/ice-config', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const token = extractTokenFromRequest(request.headers);
    if (!token) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
        timestamp: Date.now(),
      });
    }

    let role: IceRole;
    let identity: string;
    try {
      const payload = verifyAccessToken(token);
      if (payload.type === 'host') {
        verifyHostTokenActive(token);
        role = 'host';
        identity = payload.sub;
      } else if (payload.type === 'client') {
        if (!payload.sessionId) throw new Error('missing session');
        const rows = await db.select()
          .from(sessions)
          .where(and(eq(sessions.id, payload.sessionId), eq(sessions.clientId, payload.sub)))
          .limit(1);
        if (!rows[0] || rows[0].revokedAt) {
          return reply.code(403).send({
            success: false,
            data: null,
            error: { code: 'SESSION_REVOKED', message: '会话已失效' },
            timestamp: Date.now(),
          });
        }
        role = 'client';
        identity = payload.sub;
      } else {
        throw new Error('invalid token type');
      }
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }

    const options = getIceConfigOptions();
    const query = request.query as { policy?: string; region?: string } | undefined;
    const policyOverride = query?.policy;
    const requestedRegion = typeof query?.region === 'string' ? query.region : undefined;
    // 灰度按身份稳定分桶：同一会话每次拿到同样的结论，不会来回抖动。
    const rollout = resolveRollout(`${role}:${identity}`);

    // 只有会签发 TURN 凭证的请求才消耗配额；STUN-only 请求不占额度
    if (isTurnConfigured(options, requestedRegion)) {
      const quota = checkTurnCredentialQuota(`${role}:${identity}`);
      if (!quota.ok) {
        recordIceConfig('rate_limited');
        recordTurnCredential(quota.reason === 'global' ? 'denied_global' : 'denied_identity');
        return reply.code(429).send({
          success: false,
          data: null,
          error: {
            code: 'TURN_CREDENTIAL_DENIED',
            message: 'TURN 凭证申请过于频繁，请稍后重试',
          },
          timestamp: Date.now(),
        });
      }
    }

    const result = buildIceConfig({
      role,
      identity,
      options,
      policyOverride,
      region: requestedRegion,
      rollout,
    });
    if (!result.ok) {
      recordIceConfig('unavailable');
      return reply.code(503).send({
        success: false,
        data: null,
        error: { code: result.code, message: result.message },
        timestamp: Date.now(),
      });
    }

    recordIceConfig(result.data.turnEnabled ? 'turn_issued' : 'issued');
    if (result.data.turnEnabled) recordTurnCredential('issued');

    return {
      success: true,
      data: result.data,
      error: null,
      timestamp: Date.now(),
    };
  });
}
