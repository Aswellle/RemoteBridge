import { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { db } from '../db/client';
import { messages, sessions } from '../db/schema';
import { eq, and, desc, gt, asc } from 'drizzle-orm';
import { extractTokenFromRequest, verifyAccessToken } from '../utils/jwt';
import { verifyHostTokenActive } from '../utils/host-token-check';
import { checkClientSession } from '../utils/session-auth';
import { authOrIpRateLimitKey } from '../utils/rate-limit-key';
import { sendToClient, sendToHost } from '../ws/relay';
import { insertMessageRecord, markSessionMessagesRead } from '../ws/message-outbox';
import { WSMessageType, MESSAGE_TYPES , MAX_MESSAGE_TEXT_LENGTH } from '@remotebridge/shared';
import type { ApiResponse, Message } from '@remotebridge/shared';

// ===== 消息路由 =====
// 消息类型的唯一运行时来源是 shared 的 `MESSAGE_TYPES`（api-types.ts）：
// REST 回退用它派生白名单做 fail-closed 枚举校验；
// `test/message-type-contract.test.ts` 把 Drizzle schema 枚举与 shared 锁在一起防漂移。

export async function messagesRoutes(fastify: FastifyInstance): Promise<void> {
  // --- GET /messages/:sessionId ---
  // 拉取消息历史（分页）
  fastify.get<{
    Params: { sessionId: string };
    Querystring: { page?: string; limit?: string; since?: string; sinceSeq?: string };
  }>('/messages/:sessionId', async (request, reply) => {
    // 验证 JWT
    const token = extractTokenFromRequest(request.headers);
    if (!token) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
        timestamp: Date.now(),
      });
    }

    let payload: any;
    try {
      payload = verifyAccessToken(token);
      if (payload.type === 'host') verifyHostTokenActive(token);
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }

    const { sessionId } = request.params;
    // parseInt 对非数字返回 NaN：SQLite 的 LIMIT/OFFSET 绑定 NaN 会按 NULL
    // 语义返回全量行（无界响应集），非法值一律回退默认
    const parsePagination = (raw: string | undefined, fallback: number): number => {
      const n = parseInt(raw || '', 10);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const page = parsePagination(request.query.page as string | undefined, 1);
    const limit = Math.min(parsePagination(request.query.limit as string | undefined, 50), 100);
    const sinceRaw = request.query.since ? parseInt(request.query.since, 10) : undefined;
    const since = sinceRaw !== undefined && Number.isFinite(sinceRaw) ? sinceRaw : undefined;

    // 验证会话归属
    const session = await db.select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);

    if (!session.length) {
      return reply.code(404).send({
        success: false,
        data: null,
        error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' },
        timestamp: Date.now(),
      });
    }

    // 验证会话未被吊销
    if (session[0].revokedAt) {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
        timestamp: Date.now(),
      });
    }

    // 验证权限（只能查看自己的会话）
    // Client 令牌必须与会话三方绑定一致（sub/clientId、hostId、sessionId），
    // 否则任意 Host 只要让客户端用 victim 的 clientId 连接，就能拿到其历史消息。
    const isHost = payload.type === 'host' && payload.sub === session[0].hostId;
    let isClient = false;
    if (
      payload.type === 'client' &&
      payload.sub === session[0].clientId &&
      payload.hostId === session[0].hostId &&
      payload.sessionId === sessionId
    ) {
      const status = await checkClientSession(payload);
      if (status === 'revoked') {
        return reply.code(403).send({
          success: false,
          data: null,
          error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
          timestamp: Date.now(),
        });
      }
      isClient = status === 'active';
    }

    if (!isHost && !isClient) {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'FORBIDDEN', message: '无权访问此会话的消息' },
        timestamp: Date.now(),
      });
    }

    // sinceSeq：outbox cursor 增量同步。序号单调，比 createdAt（秒级）更精确：
    // 同一秒内多条消息用 since 过滤会漏。历史行 seq 为 NULL，不在增量结果里。
    const sinceSeqRaw = request.query.sinceSeq ? parseInt(request.query.sinceSeq, 10) : undefined;
    const sinceSeq = sinceSeqRaw !== undefined && Number.isFinite(sinceSeqRaw) && sinceSeqRaw >= 0
      ? sinceSeqRaw
      : undefined;

    // 查询消息
    const conditions = [eq(messages.sessionId, sessionId)];
    if (sinceSeq !== undefined) {
      conditions.push(gt(messages.seq, sinceSeq));
    } else if (since) {
      conditions.push(gt(messages.createdAt, since));
    }

    // 增量同步按 seq 升序（cursor 语义），分页/全量按时间倒序（最新在前）
    const result = await db.select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(sinceSeq !== undefined ? asc(messages.seq) : desc(messages.createdAt))
      .limit(limit)
      .offset(sinceSeq !== undefined ? 0 : (page - 1) * limit);

    const response: ApiResponse<Message[]> = {
      success: true,
      data: result.map(m => ({
        id: m.id,
        sessionId: m.sessionId,
        direction: m.direction as 'host_to_client' | 'client_to_host',
        content: m.content,
        type: m.type as Message['type'],
        createdAt: m.createdAt,
        readAt: m.readAt || undefined,
        ...(m.seq !== null && m.seq !== undefined ? { seq: m.seq } : {}),
        ...(m.acceptedAt !== null && m.acceptedAt !== undefined ? { acceptedAt: m.acceptedAt } : {}),
      })),
      error: null,
      timestamp: Date.now(),
    };

    return reply.send(response);
  });

  // --- GET /messages/client/history ---
  // 客户端拉取跨会话完整消息历史（用当前 JWT 中的 clientId + hostId 聚合所有未吊销会话）
  fastify.get<{
    Querystring: { page?: string; limit?: string };
  }>('/messages/client/history', async (request, reply) => {
    const token = extractTokenFromRequest(request.headers);
    if (!token) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
        timestamp: Date.now(),
      });
    }

    let payload: any;
    try {
      payload = verifyAccessToken(token);
      if (payload.type === 'host') verifyHostTokenActive(token);
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }

    if (payload.type !== 'client') {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'FORBIDDEN', message: '仅客户端令牌可访问此接口' },
        timestamp: Date.now(),
      });
    }

    const sessionStatus = await checkClientSession(payload);
    if (sessionStatus === 'revoked') {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
        timestamp: Date.now(),
      });
    }
    if (sessionStatus !== 'active') {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }

    const clientId: string = payload.sub;
    const hostId: string = payload.hostId;
    const page = Math.max(1, parseInt(request.query.page || '1', 10));
    const limit = Math.min(parseInt(request.query.limit || '50', 10), 200);

    // JOIN 代替两步 inArray：避免 SQLite "too many SQL variables" 在会话数 >999 时崩溃（PERF-H2）。
    // 吊销（revokedAt）只杀 token 鉴权能力，历史消息内容应继续可见——不按 revokedAt 过滤。
    const result = await db.select({
      id: messages.id,
      sessionId: messages.sessionId,
      direction: messages.direction,
      content: messages.content,
      type: messages.type,
      createdAt: messages.createdAt,
      readAt: messages.readAt,
      seq: messages.seq,
      acceptedAt: messages.acceptedAt,
    })
      .from(messages)
      .innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .where(and(
        eq(sessions.clientId, clientId),
        eq(sessions.hostId, hostId),
      ))
      .orderBy(desc(messages.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);

    const response: ApiResponse<Message[]> = {
      success: true,
      data: result.map(m => ({
        id: m.id,
        sessionId: m.sessionId,
        direction: m.direction as 'host_to_client' | 'client_to_host',
        content: m.content,
        type: m.type as Message['type'],
        createdAt: m.createdAt,
        readAt: m.readAt || undefined,
        ...(m.seq !== null && m.seq !== undefined ? { seq: m.seq } : {}),
        ...(m.acceptedAt !== null && m.acceptedAt !== undefined ? { acceptedAt: m.acceptedAt } : {}),
      })),
      error: null,
      timestamp: Date.now(),
    };

    return reply.send(response);
  });

  // --- POST /messages/:sessionId ---
  // 通过 REST 发送消息（降级备用，优先走 WebSocket）
  fastify.post<{
    Params: { sessionId: string };
    Body: { content: string; type?: string; idempotencyKey?: string };
  }>('/messages/:sessionId', {
    config: {
      rateLimit: {
        max: 120,
        timeWindow: '1 minute',
        keyGenerator: authOrIpRateLimitKey,
      },
    },
  }, async (request, reply) => {
    // 验证 JWT
    const token = extractTokenFromRequest(request.headers);
    if (!token) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
        timestamp: Date.now(),
      });
    }

    let payload: any;
    try {
      payload = verifyAccessToken(token);
      if (payload.type === 'host') verifyHostTokenActive(token);
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }

    const { sessionId } = request.params;
    const { content, type = 'text', idempotencyKey } = request.body;

    if (!content || content.trim().length === 0) {
      return reply.code(400).send({
        success: false,
        data: null,
        error: { code: 'EMPTY_CONTENT', message: '消息内容不能为空' },
        timestamp: Date.now(),
      });
    }

    // 与 WS 路径的 MSG_TEXT 校验器同上限（32KB）：bodyLimit 1MB 下不限长会让
    // REST 回退路径写出远超 WS 语义的大消息
    if (typeof content !== 'string' || content.length > MAX_MESSAGE_TEXT_LENGTH) {
      return reply.code(400).send({
        success: false,
        data: null,
        error: { code: 'CONTENT_TOO_LONG', message: `消息内容不能超过 ${MAX_MESSAGE_TEXT_LENGTH} 字符` },
        timestamp: Date.now(),
      });
    }

    // REST 回退的消息始终以 MSG_TEXT 语义推送/入库 —— 不接受 'file'
    // （'file' 行只能由 RESP_UPLOAD_ACK 等文件传输路径写入，否则会伪造文件历史记录）。
    // 白名单从 shared MESSAGE_TYPES 派生（排除 'notification'：REST 无推送载荷语义）。
    const REST_MESSAGE_TYPES = MESSAGE_TYPES.filter(
      (t): t is Message['type'] => t !== 'file' && t !== 'notification',
    );
    if (!REST_MESSAGE_TYPES.includes(type as Message['type'])) {
      return reply.code(400).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TYPE', message: '消息类型不合法' },
        timestamp: Date.now(),
      });
    }

    // 验证会话归属
    const session = await db.select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);

    if (!session.length) {
      return reply.code(404).send({
        success: false,
        data: null,
        error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' },
        timestamp: Date.now(),
      });
    }

    // 验证会话未被吊销
    if (session[0].revokedAt) {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
        timestamp: Date.now(),
      });
    }

    // 验证权限
    // 同 GET：Client 令牌必须与会话三方绑定一致，避免自建 Host + 冒用 clientId
    // 跨租户读取/写入他人的会话。
    const isHost = payload.type === 'host' && payload.sub === session[0].hostId;
    let isClient = false;
    if (
      payload.type === 'client' &&
      payload.sub === session[0].clientId &&
      payload.hostId === session[0].hostId &&
      payload.sessionId === sessionId
    ) {
      const status = await checkClientSession(payload);
      if (status === 'revoked') {
        return reply.code(403).send({
          success: false,
          data: null,
          error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
          timestamp: Date.now(),
        });
      }
      isClient = status === 'active';
    }

    if (!isHost && !isClient) {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'FORBIDDEN', message: '无权在此会话中发送消息' },
        timestamp: Date.now(),
      });
    }

    // 创建消息记录（REST 回退与 WS 路径共用 outbox，序号与幂等语义一致）
    const now = Math.floor(Date.now() / 1000);
    const messageId = randomUUID();
    const direction = isHost ? 'host_to_client' : 'client_to_host';

    // 幂等键来自发送端（与 WS 路径同语义）：REST 回退重试不会写出重复消息。
    // 只接受 URL 安全字符，且不能长到撑爆索引
    const normalizedKey = typeof idempotencyKey === 'string'
      && idempotencyKey.length > 0
      && idempotencyKey.length <= 128
      && /^[A-Za-z0-9_-]+$/.test(idempotencyKey)
      ? idempotencyKey
      : undefined;

    const record = insertMessageRecord({
      id: messageId,
      sessionId,
      direction,
      content: content.trim(),
      type: type as Message['type'],
      ...(normalizedKey ? { idempotencyKey: normalizedKey } : {}),
    });

    // 幂等命中时 insertMessageRecord 返回的是原行 id：推送与响应都必须用它，
    // 否则重发会广播出一个表里不存在的 messageId，对端按它去重就对不上。
    const storedId = record.id;

    // 通过 WebSocket 实时推送
    // id/payload.messageId 必须与 messages 表里的行 id 一致 ——
    // 两端据此做去重主键（见 RelayRoutingFields 路由字段约定），否则会与正常
    // WS 中继路径产生不同的去重键，导致桌面端/Web 端重复持久化同一条消息。
    const senderType = isHost ? 'host' : 'client';
    if (isHost) {
      sendToClient(session[0].clientId, {
        id: storedId,
        type: WSMessageType.MSG_TEXT,
        payload: {
          content: content.trim(),
          senderId: payload.sub,
          senderType,
          clientId: session[0].clientId,
          sessionId,
          messageId: storedId,
          seq: record.seq,
        },
        timestamp: Date.now(),
        sessionId,
      });
    } else {
      sendToHost(session[0].hostId, {
        id: storedId,
        type: WSMessageType.MSG_TEXT,
        payload: {
          content: content.trim(),
          senderId: payload.sub,
          senderType,
          clientId: payload.sub,
          sessionId,
          messageId: storedId,
          seq: record.seq,
        },
        timestamp: Date.now(),
        sessionId,
      });
    }

    const response: ApiResponse<Message> = {
      success: true,
      data: {
        id: storedId,
        sessionId,
        direction,
        content: content.trim(),
        type: type as Message['type'],
        createdAt: now,
        seq: record.seq,
        acceptedAt: record.acceptedAt,
      },
      error: null,
      timestamp: Date.now(),
    };

    return reply.code(201).send(response);
  });

  // --- POST /messages/:sessionId/read ---
  // 标记会话内 Host → Client 的消息为已读。
  // 已读状态属于「谁读的」：只允许该会话的 Client 调用，Host 不需要已读语义。
  fastify.post<{ Params: { sessionId: string } }>(
    '/messages/:sessionId/read',
    {
      config: {
        rateLimit: {
          max: 120,
          timeWindow: '1 minute',
          keyGenerator: authOrIpRateLimitKey,
        },
      },
    },
    async (request, reply) => {
      const token = extractTokenFromRequest(request.headers);
      if (!token) {
        return reply.code(401).send({
          success: false,
          data: null,
          error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
          timestamp: Date.now(),
        });
      }

      let payload: any;
      try {
        payload = verifyAccessToken(token);
      } catch {
        return reply.code(401).send({
          success: false,
          data: null,
          error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
          timestamp: Date.now(),
        });
      }

      if (payload.type !== 'client') {
        return reply.code(403).send({
          success: false,
          data: null,
          error: { code: 'FORBIDDEN', message: '仅客户端可标记已读' },
          timestamp: Date.now(),
        });
      }

      const { sessionId } = request.params;
      const session = await db.select()
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);

      if (!session.length) {
        return reply.code(404).send({
          success: false,
          data: null,
          error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' },
          timestamp: Date.now(),
        });
      }

      // 只允许会话自身的 Client 标记，避免任意客户端改写他人已读状态
      // 令牌必须绑定到当前会话且会话仍有效（吊销后不能继续写已读状态）。
      if (
        session[0].clientId !== payload.sub ||
        session[0].hostId !== payload.hostId ||
        payload.sessionId !== sessionId
      ) {
        return reply.code(403).send({
          success: false,
          data: null,
          error: { code: 'FORBIDDEN', message: '无权操作此会话' },
          timestamp: Date.now(),
        });
      }

      if (session[0].revokedAt) {
        return reply.code(403).send({
          success: false,
          data: null,
          error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
          timestamp: Date.now(),
        });
      }

      const sessionStatus = await checkClientSession(payload);
      if (sessionStatus === 'revoked') {
        return reply.code(403).send({
          success: false,
          data: null,
          error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
          timestamp: Date.now(),
        });
      }
      if (sessionStatus !== 'active') {
        return reply.code(403).send({
          success: false,
          data: null,
          error: { code: 'FORBIDDEN', message: '无权操作此会话' },
          timestamp: Date.now(),
        });
      }

      const updated = markSessionMessagesRead(sessionId);
      return reply.send({
        success: true,
        data: { updated },
        error: null,
        timestamp: Date.now(),
      });
    },
  );
}
