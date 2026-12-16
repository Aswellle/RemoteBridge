/**
 * 运维指标路由（M8）
 *
 * GET /metrics/overview
 * - Host JWT 或有效 Client 会话（Bearer 或 rb_access cookie）均可；
 * - 只返回计数与聚合指标，不包含文件名、路径、IP、SDP 或 candidate；
 * - 多实例部署时为本实例视角。
 */
import { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client';
import { sessions } from '../db/schema';
import { extractTokenFromRequest, verifyAccessToken } from '../utils/jwt';
import { verifyHostTokenActive } from '../utils/host-token-check';
import { buildMetricsOverview } from '../metrics/overview';

export async function metricsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/metrics/overview', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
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

    try {
      const payload = verifyAccessToken(token);
      if (payload.type === 'host') {
        verifyHostTokenActive(token);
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

    return {
      success: true,
      data: await buildMetricsOverview(),
      error: null,
      timestamp: Date.now(),
    };
  });
}
