import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

/**
 * 已认证写接口的限流键：优先按调用方令牌（Bearer 或 rb_access cookie）的哈希
 * 隔离，避免同一出口 IP/NAT 后的不同用户互相挤占配额；未携带令牌时回退到 IP。
 * 只保存哈希前缀，令牌明文不进入限流存储的键。
 */
export function authOrIpRateLimitKey(request: FastifyRequest): string {
  const auth = request.headers.authorization;
  let token = '';
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    token = auth.slice(7).trim();
  }
  if (!token) {
    const cookieHeader = request.headers.cookie;
    if (typeof cookieHeader === 'string') {
      for (const part of cookieHeader.split(';')) {
        const trimmed = part.trim();
        const eq = trimmed.indexOf('=');
        if (eq > 0 && trimmed.slice(0, eq) === 'rb_access') {
          try {
            token = decodeURIComponent(trimmed.slice(eq + 1));
          } catch {
            token = trimmed.slice(eq + 1);
          }
          break;
        }
      }
    }
  }
  if (token) {
    return `tok:${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
  }
  return `ip:${request.ip || 'unknown'}`;
}
