import { FastifyInstance } from 'fastify';
import { db } from '../db/client';
import { hosts, sessions } from '../db/schema';
import { eq, and, isNull, gt } from 'drizzle-orm';
import { extractTokenFromHeader, verifyAccessToken } from '../utils/jwt';
import { verifyHostTokenActive } from '../utils/host-token-check';
import { checkClientSession } from '../utils/session-auth';
import {
  isHostOnline,
  getClientSocket,
  getConnMeta,
  getClientHost,
  getClientVersion,
} from '../ws/connection-registry';
import type { ApiResponse, HostInfo, ClientInfo } from '@remotebridge/shared';

/** 客户端当前在线连接所绑定的 sessionId；未连接或连接属于其他 Host 时返回 undefined */
function onlineSessionIdFor(clientId: string, hostId: string): string | undefined {
  if (getClientHost(clientId) !== hostId) return undefined;
  const ws = getClientSocket(clientId);
  return ws ? getConnMeta(ws)?.sessionId : undefined;
}

// ===== Host 信息路由 =====
export async function hostsRoutes(fastify: FastifyInstance): Promise<void> {
  // --- GET /hosts/:hostId/status ---
  // 查询 Host 在线状态。Client 与 Host JWT 均可，但都只能查询自己关联的主机：
  // Client 凭 token 中的 hostId 声明，Host 只能查自己（sub）。
  fastify.get<{ Params: { hostId: string } }>('/hosts/:hostId/status', async (request, reply) => {
    const token = extractTokenFromHeader(request.headers.authorization);
    if (!token) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
        timestamp: Date.now(),
      });
    }

    let scopedHostId: string;
    try {
      const payload = verifyAccessToken(token);
      if (payload.type === 'client') {
        // 已吊销/过期会话的访问令牌不能继续查询主机状态
        if ((await checkClientSession(payload)) !== 'active') {
          throw new Error('Client session is not active');
        }
        scopedHostId = payload.hostId;
      } else if (payload.type === 'host') {
        verifyHostTokenActive(token);
        scopedHostId = payload.sub;
      } else {
        throw new Error('Invalid token type');
      }
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }

    const { hostId } = request.params;

    if (hostId !== scopedHostId) {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'FORBIDDEN', message: '无权查询其他主机的状态' },
        timestamp: Date.now(),
      });
    }

    // 查询主机信息
    const host = await db.select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);

    if (!host.length) {
      return reply.code(404).send({
        success: false,
        data: null,
        error: { code: 'HOST_NOT_FOUND', message: '主机不存在' },
        timestamp: Date.now(),
      });
    }

    // 检查是否在线（通过 WebSocket 房间管理）
    const online = isHostOnline(hostId);

    const response: ApiResponse<HostInfo> = {
      success: true,
      data: {
        hostId: host[0].id,
        name: host[0].name,
        os: host[0].os || 'unknown',
        online,
        lastSeen: host[0].lastSeenAt || undefined,
        version: host[0].version || undefined,
      },
      error: null,
      timestamp: Date.now(),
    };

    return reply.send(response);
  });

  // --- GET /hosts/:hostId/clients ---
  // Host 查询已连接的 Client 列表（需 Host JWT）
  fastify.get<{ Params: { hostId: string } }>('/hosts/:hostId/clients', async (request, reply) => {
    // 验证 Host JWT
    const token = extractTokenFromHeader(request.headers.authorization);
    if (!token) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
        timestamp: Date.now(),
      });
    }

    let hostId: string;
    try {
      const payload = verifyHostTokenActive(token);
      hostId = payload.sub;
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }

    // 验证路径参数与 token 中的 hostId 一致
    if (hostId !== request.params.hostId) {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'FORBIDDEN', message: '无权访问其他主机的客户端列表' },
        timestamp: Date.now(),
      });
    }

    // 查询所有未吊销且未过期的会话（SQL 层过滤，避免把失效行传到应用层再丢弃）
    const nowSec = Math.floor(Date.now() / 1000);
    const activeSessions = await db.select()
      .from(sessions)
      .where(
        and(
          eq(sessions.hostId, hostId),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, nowSec)
        )
      );

    // 同一物理设备（clientId）可能因多次通过 PIN 码连接而产生多条 session 记录。
    // 按 clientId 去重：在线连接绑定的 session 优先（吊销它才能真正踢下线），
    // 其余保留最近活跃的那条 session（lastActiveAt 优先，否则取 createdAt）。
    const latestByClient = new Map<string, typeof activeSessions[0]>();
    for (const s of activeSessions) {
      const existing = latestByClient.get(s.clientId);
      if (!existing) {
        latestByClient.set(s.clientId, s);
        continue;
      }
      const onlineSessionId = onlineSessionIdFor(s.clientId, hostId);
      const thisOnline = onlineSessionId === s.id;
      const existingOnline = onlineSessionId === existing.id;
      if (thisOnline !== existingOnline) {
        if (thisOnline) latestByClient.set(s.clientId, s);
        continue;
      }
      const thisTs = s.lastActiveAt ?? s.createdAt;
      const existingTs = existing.lastActiveAt ?? existing.createdAt;
      if (thisTs > existingTs) latestByClient.set(s.clientId, s);
    }

    // 获取在线状态（仅统计当前连接属于本 Host 且绑定到该会话的客户端）
    const clients: ClientInfo[] = Array.from(latestByClient.values()).map(s => {
      const online = onlineSessionIdFor(s.clientId, hostId) === s.id;
      return {
        clientId: s.clientId,
        sessionId: s.id, // 吊销操作需要会话 id（clientId 无法定位会话）
        label: s.clientLabel || '未知设备',
        lastSeenAt: s.lastActiveAt || s.createdAt,
        isTrusted: false, // 信任标记由桌面端本地 DB 维护，列表合并在桌面端完成
        online,
        // 客户端自报版本只存在于内存（连接期间有效）：离线客户端无从得知，故留空
        version: online ? getClientVersion(s.clientId) : undefined,
      };
    });

    const response: ApiResponse<ClientInfo[]> = {
      success: true,
      data: clients,
      error: null,
      timestamp: Date.now(),
    };

    return reply.send(response);
  });
}
