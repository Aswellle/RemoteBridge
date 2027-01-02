import { db } from '../db/client';
import { sessions } from '../db/schema';
import { eq } from 'drizzle-orm';

export type ClientSessionStatus = 'active' | 'revoked' | 'invalid';

interface ClientTokenClaims {
  type?: string;
  sub?: string;
  hostId?: string;
  sessionId?: string;
}

/**
 * 校验客户端访问令牌所绑定的会话是否仍然有效。
 *
 * 访问令牌本身有 2h 有效期，但会话可能被 Host 提前吊销；只验签不查会话会让
 * 吊销后的访问令牌继续访问历史消息 / 安全日志等接口。这里同时校验令牌声明
 * 与会话行是否一致（clientId / hostId / sessionId），防止跨会话冒用。
 */
export async function checkClientSession(payload: ClientTokenClaims): Promise<ClientSessionStatus> {
  if (
    payload.type !== 'client' ||
    typeof payload.sub !== 'string' ||
    typeof payload.hostId !== 'string' ||
    typeof payload.sessionId !== 'string'
  ) {
    return 'invalid';
  }

  const rows = await db
    .select({
      id: sessions.id,
      clientId: sessions.clientId,
      hostId: sessions.hostId,
      revokedAt: sessions.revokedAt,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(eq(sessions.id, payload.sessionId))
    .limit(1);

  if (!rows.length) return 'invalid';
  const session = rows[0];
  if (session.clientId !== payload.sub || session.hostId !== payload.hostId) return 'invalid';
  if (session.revokedAt) return 'revoked';
  if (session.expiresAt <= Math.floor(Date.now() / 1000)) return 'revoked';
  return 'active';
}
