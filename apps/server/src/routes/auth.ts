import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import jwt from 'jsonwebtoken';
import { randomUUID, randomBytes } from 'node:crypto';
import { db, rotateHostTokenVersion } from '../db/client';
import { hosts, sessions, securityLogs } from '../db/schema';
import { eq, and, gt, isNull, or } from 'drizzle-orm';
import { generatePinWithHash, isValidPinFormat } from '../utils/pin';
import { computePinHmac } from '../utils/pin';
import { compare } from '@node-rs/bcrypt';

import { signHostToken, signClientAccessToken, signClientRefreshToken, verifyRefreshToken, verifyAccessToken, extractTokenFromHeader, extractTokenFromRequest } from '../utils/jwt';
import { verifyHostTokenActive } from '../utils/host-token-check';
import { notifyAndDisconnectClient } from '../ws/relay';
import { sendWSMessage } from '../ws/relay';
import { cancelTransfersBySession, getSessionTransferIds } from '../ws/file-tunnel';
import { isHostOnline, getHostSocket } from '../ws/connection-registry';
import { issueTicket } from '../ws/tickets';
import { resourceRegistry } from './resource-registry';
import { dropPendingResourcesForSession } from '../ws/pending-resources';
import { rejectPendingRequestsForSession } from '../ws/pending-requests';
import { RATE_LIMIT_CONFIG, WSMessageType } from '@remotebridge/shared';
import { authOrIpRateLimitKey } from '../utils/rate-limit-key';
import { publishClusterSessionRevoke } from '../cluster/cluster-bus';
import { SESSION_LIMITS } from '../config/session-limits';
import {
  evaluateRefreshRotation,
  normalizeRefreshVersion,
} from '../utils/refresh-rotation';
import type { ApiResponse, RegisterHostRequest, GeneratePinResponse, ConnectRequest, ConnectResponse } from '@remotebridge/shared';
const isProd = process.env.NODE_ENV === 'production';

function setCookies(reply: FastifyReply, accessToken: string, refreshToken: string): void {
  const secure = isProd ? '; Secure' : '';
  reply.raw.setHeader('Set-Cookie', [
    `rb_access=${encodeURIComponent(accessToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=7200${secure}`,
    `rb_refresh=${encodeURIComponent(refreshToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`,
  ]);
}

function clearCookies(reply: FastifyReply): void {
  const secure = isProd ? '; Secure' : '';
  reply.raw.setHeader('Set-Cookie', [
    `rb_access=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
    `rb_refresh=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
  ]);
}

/**
 * Refresh token 重放：旧版本的 refresh token 在宽限期外再次出现，说明凭据可能已泄露。
 * 与 Host 主动吊销一样，立即终止会话、取消传输、失效资源并断开现有 WS。
 */
async function revokeSessionForRefreshReuse(params: {
  sessionId: string;
  hostId: string;
  clientId: string;
  now: number;
}): Promise<void> {
  const { sessionId, hostId, clientId, now } = params;

  await db.update(sessions)
    .set({ revokedAt: now })
    .where(eq(sessions.id, sessionId));

  const transferIds = getSessionTransferIds(sessionId);
  cancelTransfersBySession(sessionId, 'session_revoked');
  resourceRegistry.invalidateSession(sessionId);
  dropPendingResourcesForSession(sessionId);
  rejectPendingRequestsForSession(sessionId);

  const hostWs = getHostSocket(hostId);
  if (hostWs) {
    for (const transferId of transferIds) {
      sendWSMessage(hostWs, {
        type: WSMessageType.CMD_CANCEL_TRANSFER,
        payload: { transferId, reason: 'session_revoked' },
        timestamp: Date.now(),
      });
    }
  }

  try {
    await db.insert(securityLogs).values({
      id: randomUUID(),
      hostId,
      clientId,
      eventType: 'REVOKE',
      detail: JSON.stringify({ sessionId, reason: 'refresh_token_reuse' }),
      createdAt: now,
    });
  } catch {
    // 审计日志失败不阻止吊销
  }

  try {
    notifyAndDisconnectClient(
      clientId,
      WSMessageType.SESSION_REVOKED,
      { sessionId, reason: 'refresh_token_reuse', timestamp: Date.now() },
      4003,
      'Session revoked',
      sessionId,
    );
  } catch {
    // 客户端可能已离线
  }
  // 多实例：通知其他实例关闭该会话的本地连接并取消传输
  publishClusterSessionRevoke(sessionId);
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  // SL1: 转义 name 中的 RegExp 特殊字符，防止恶意 cookie 名触发 ReDoS
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${escapedName}=([^;]*)`));
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

// ===== PIN 缺省有效期（秒） =====
const PIN_DEFAULT_EXPIRES_IN = 300;

// ===== /auth/generate-pin 限流键：按 Host 而非 IP 计数 =====
// Token 无效/缺失时退回按 IP 计数（请求会在 handler 内被拒绝为 401，不消耗 PIN 生成额度的语义）
function pinGenerateRateLimitKey(req: FastifyRequest): string {
  const token = extractTokenFromHeader(req.headers.authorization);
  if (token) {
    try {
      const payload = verifyHostTokenActive(token);
      return `pin:host:${payload.sub}`;
    } catch {
      // 无效令牌交由 handler 返回 401
    }
  }
  return `pin:ip:${req.ip}`;
}

// ===== 认证路由 =====
export async function authRoutes(fastify: FastifyInstance): Promise<void> {
  // --- POST /auth/register-host ---
  // PC 端首次注册，获得 hostId 和 secret
  // 未认证端点：按 IP 限流，避免无限创建主机行造成 DB 增长 DoS（P1-9）
  fastify.post<{ Body: RegisterHostRequest }>('/auth/register-host', {
    config: {
      rateLimit: {
        max: RATE_LIMIT_CONFIG.REGISTER_HOST_MAX,
        timeWindow: RATE_LIMIT_CONFIG.WINDOW_MS,
      },
    },
  }, async (request, reply) => {
    const { name, os, version } = request.body;

    // 参数校验
    if (!name || typeof name !== 'string' || name.length < 1 || name.length > 100) {
      return reply.code(400).send({
        success: false,
        data: null,
        error: { code: 'INVALID_NAME', message: '主机名长度必须在 1-100 之间' },
        timestamp: Date.now(),
      });
    }

    const hostId = randomUUID();
    const secret = randomBytes(32).toString('hex');

    // 创建主机记录（pin_hash 暂时为空，后续生成 PIN 时填充）
    await db.insert(hosts).values({
      id: hostId,
      name,
      os: os || null,
      version: version || null,
      pinHash: '',
      createdAt: Math.floor(Date.now() / 1000),
    });

    // 签发 Host JWT（新主机版本为 0）
    const hostToken = signHostToken(hostId, 0);

    const response: ApiResponse<{ hostId: string; secret: string; token: string }> = {
      success: true,
      data: { hostId, secret, token: hostToken },
      error: null,
      timestamp: Date.now(),
    };

    return reply.code(201).send(response);
  });

  // --- POST /auth/generate-pin ---
  // Host 请求生成一次性连接 PIN 码
  fastify.post('/auth/generate-pin', {
    config: {
      rateLimit: {
        max: RATE_LIMIT_CONFIG.PIN_GENERATE_MAX,
        timeWindow: RATE_LIMIT_CONFIG.WINDOW_MS,
        keyGenerator: pinGenerateRateLimitKey,
      },
    },
  }, async (request, reply) => {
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

    // 解析过期时间（缺省 5 分钟；PIN 是一次性入口凭证，不允许永不过期）
    const { expiresIn } = (request.body as any) || {};
    const MAX_PIN_EXPIRES_IN = 24 * 60 * 60; // SM5: 上限 24 小时，防止签发永久有效的 PIN
    const effectiveExpiresIn =
      typeof expiresIn === 'number' && expiresIn > 0
        ? Math.min(expiresIn, MAX_PIN_EXPIRES_IN)
        : PIN_DEFAULT_EXPIRES_IN;
    const pinExpiresAt = Math.floor(Date.now() / 1000) + effectiveExpiresIn;

    // 生成 PIN（包裹 try-catch 以便 Fastify 能返回有意义的 500 而非空响应）
    let pin: string;
    try {
      const result = await generatePinWithHash(8);
      pin = result.pin;

      await db.update(hosts)
        .set({
          pinHash: result.hash,
          pinHmac: result.hmac,
          pinExpiresAt,
        })
        .where(eq(hosts.id, hostId));
    } catch (err: any) {
      request.log.error({ err, hostId }, 'generate-pin 内部错误');
      return reply.code(500).send({
        success: false,
        data: null,
        error: { code: 'PIN_GENERATION_FAILED', message: `生成连接码失败: ${err?.message ?? '未知错误'}` },
        timestamp: Date.now(),
      });
    }

    const response: ApiResponse<GeneratePinResponse> = {
      success: true,
      data: {
        pin,
        expiresAt: pinExpiresAt,
      },
      error: null,
      timestamp: Date.now(),
    };

    return reply.send(response);
  });

  // --- POST /auth/connect ---
  // Web Client 使用 PIN 码连接 Host
  fastify.post<{ Body: ConnectRequest }>('/auth/connect', {
    config: {
      rateLimit: {
        max: RATE_LIMIT_CONFIG.AUTH_MAX,
        timeWindow: RATE_LIMIT_CONFIG.WINDOW_MS,
      },
    },
  }, async (request, reply) => {
    const { pin, clientId, clientLabel } = request.body;
    const ip = request.ip || 'unknown';

    // 参数校验
    if (!pin || !isValidPinFormat(pin)) {
      return reply.code(400).send({
        success: false,
        data: null,
        error: { code: 'INVALID_PIN_FORMAT', message: 'PIN 码格式无效（需要 8 位字母数字）' },
        timestamp: Date.now(),
      });
    }
    if (!clientId) {
      return reply.code(400).send({
        success: false,
        data: null,
        error: { code: 'MISSING_CLIENT_ID', message: '缺少客户端 ID' },
        timestamp: Date.now(),
      });
    }

    if (clientId.length > 128) {
      return reply.code(400).send({
        success: false,
        data: null,
        error: { code: 'INVALID_CLIENT_ID', message: '客户端 ID 无效（最大 128 字符）' },
        timestamp: Date.now(),
      });
    }

    // P1-06: PIN HMAC 索引化 — 先计算 HMAC，再精确查找，避免全表 bcrypt
    const pinHmac = computePinHmac(pin);
    const now = Math.floor(Date.now() / 1000);

    const matchedHosts = await db.select()
      .from(hosts)
      .where(
        and(
          eq(hosts.isBanned, 0),
          eq(hosts.pinHmac, pinHmac),
          or(isNull(hosts.pinExpiresAt), gt(hosts.pinExpiresAt, now)),
        )
      )
      .limit(1);

    const matchedHost = matchedHosts[0] || null;

    if (!matchedHost || !matchedHost.pinHash) {
      // 记录认证失败。detail 不携带 PIN 片段：8 位 PIN 记录前 4 位会把
      // 在线爆破空间从 31^8 压到 31^4，而片段几乎无取证价值
      await db.insert(securityLogs).values({
        id: randomUUID(),
        clientId,
        eventType: 'AUTH_FAIL',
        detail: JSON.stringify({ reason: 'pin_not_matched' }),
        ipAddress: ip,
        createdAt: now,
      });

      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_PIN', message: 'PIN 码无效或已过期' },
        timestamp: Date.now(),
      });
    }

    const isValid = await compare(pin, matchedHost.pinHash);
    if (!isValid) {
      // 针对有效 PIN 的 bcrypt 失败是最可疑的爆破路径，此前恰恰没有审计记录
      await db.insert(securityLogs).values({
        id: randomUUID(),
        hostId: matchedHost.id,
        clientId,
        eventType: 'AUTH_FAIL',
        detail: JSON.stringify({ reason: 'pin_hash_mismatch' }),
        ipAddress: ip,
        createdAt: now,
      });

      return reply.code(401).send({ success: false, data: null, error: { code: 'INVALID_PIN', message: 'PIN 码无效或已过期' }, timestamp: Date.now() });
    }

    // Connect 滥用防护：在消费 PIN 前检查活跃会话上限。
    // 超限不消费 PIN，用户腾出会话后可继续使用当前 PIN。
    const activeSessions = await db.select({ id: sessions.id, clientId: sessions.clientId })
      .from(sessions)
      .where(and(
        eq(sessions.hostId, matchedHost.id),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, now),
      ));
    if (activeSessions.length >= SESSION_LIMITS.maxActivePerHost) {
      return reply.code(429).send({
        success: false,
        data: null,
        error: { code: 'SESSION_LIMIT_EXCEEDED', message: '该主机的活跃会话数已达上限，请稍后重试' },
        timestamp: Date.now(),
      });
    }
    if (activeSessions.filter((session) => session.clientId === clientId).length >= SESSION_LIMITS.maxActivePerClient) {
      return reply.code(429).send({
        success: false,
        data: null,
        error: { code: 'SESSION_LIMIT_EXCEEDED', message: '该设备的活跃会话数已达上限，请先断开旧会话' },
        timestamp: Date.now(),
      });
    }

    // PIN 验证成功，创建会话。
    // 先原子消费 PIN 再插会话：并发请求在消费阶段即以 409 退出，
    // 不会先留下无凭据的孤儿 session 行
    // 原子消费：只有 pinHash/pinHmac 仍与本次校验时一致才清除。
    // 仅判断 pinHash != '' 会在并发 generate-pin 覆盖为新 PIN 时误消费掉新 PIN
    // （旧 PIN 校验已通过、随后把新 PIN 清空）；CAS 比较旧 hash 可同时挡住这两种竞态。
    // drizzle better-sqlite3 的 update 返回 RunResult {changes,lastInsertRowid}（恒 truthy），
    // 必须判 .changes 而非对象本身，否则并发场景下 409 分支永远不会触发（PIN 可被重复使用）
    const pinConsumed = await db.update(hosts)
      .set({ pinHash: '', pinHmac: '', pinExpiresAt: null })
      .where(and(
        eq(hosts.id, matchedHost.id),
        eq(hosts.pinHash, matchedHost.pinHash),
        eq(hosts.pinHmac, pinHmac),
        or(isNull(hosts.pinExpiresAt), gt(hosts.pinExpiresAt, now)),
      ));

    if (!pinConsumed.changes) {
      // 另一个并发请求已消费此 PIN
      return reply.code(409).send({
        success: false,
        data: null,
        error: { code: 'PIN_ALREADY_USED', message: 'PIN 码已被使用，请重新生成' },
        timestamp: Date.now(),
      });
    }

    const sessionId = randomUUID();
    const accessToken = signClientAccessToken(clientId, sessionId, matchedHost.id);
    const refreshToken = signClientRefreshToken(clientId, sessionId, matchedHost.id, 0);
    const expiresAt = Math.floor(Date.now() / 1000) + 2 * 60 * 60; // 2 小时

    await db.insert(sessions).values({
      id: sessionId,
      hostId: matchedHost.id,
      clientId,
      clientLabel: clientLabel || null,
      expiresAt,
      createdAt: now,
    });

    // 记录会话创建
    await db.insert(securityLogs).values({
      id: randomUUID(),
      hostId: matchedHost.id,
      clientId,
      eventType: 'SESSION_CREATED',
      detail: JSON.stringify({ sessionId }),
      ipAddress: ip,
      createdAt: now,
    });

    // 将 token 写入 httpOnly cookie（02a-S11）。曾在 body 中同时回显两个 token 以兼容
    // 过渡期旧客户端，但 body 是 JS 可读的——任何 XSS 都能在响应到达 app-store.ts 之前
    // 拦截 axios 响应读走它们，这恰好抵消了迁移到 httpOnly cookie 的意义。Web 端早已只
    // 解构 { sessionId, hostInfo }（从未读过 body 里的 token），故直接移除，不再回显。
    setCookies(reply, accessToken, refreshToken);

    const response: ApiResponse<ConnectResponse> = {
      success: true,
      data: {
        sessionId,
        hostInfo: {
          hostId: matchedHost.id,
          name: matchedHost.name,
          os: matchedHost.os || 'unknown',
          online: isHostOnline(matchedHost.id),
        },
      },
      error: null,
      timestamp: Date.now(),
    };

    return reply.send(response);
  });

  // --- POST /auth/refresh ---
  // 刷新 Access Token；优先从 rb_refresh cookie 读（02a-S11），兼容 body 传参（旧客户端/测试）
  // 限流：这是唯一未限流的认证端点，而它直接消费 30 天有效期的 refresh token 签发新 token，
  // 不加限制会是最便宜的滥用面（JWT 验证 + DB 读 + 两次签名 + DB 写，无需任何凭据即可反复触发）
  fastify.post('/auth/refresh', {
    config: {
      rateLimit: {
        max: RATE_LIMIT_CONFIG.AUTH_MAX,
        timeWindow: RATE_LIMIT_CONFIG.WINDOW_MS,
      },
    },
  }, async (request, reply) => {
    const cookieRefresh = parseCookieValue(request.headers.cookie, 'rb_refresh');
    const { refreshToken: bodyRefreshToken } = (request.body as any) || {};
    const refreshToken = cookieRefresh || bodyRefreshToken;

    if (!refreshToken) {
      return reply.code(400).send({
        success: false,
        data: null,
        error: { code: 'MISSING_REFRESH_TOKEN', message: '缺少刷新令牌' },
        timestamp: Date.now(),
      });
    }

    // 验证 refresh token（独立密钥 + use:'refresh' 标记，access token 不可用于刷新）
    let payload: any;
    try {
      payload = verifyRefreshToken(refreshToken);
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_REFRESH_TOKEN', message: '刷新令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }

    // 检查会话是否被吊销
    const session = await db.select()
      .from(sessions)
      .where(eq(sessions.id, payload.sessionId))
      .limit(1);

    if (!session.length || session[0].revokedAt) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
        timestamp: Date.now(),
      });
    }
    // S5: absolute session lifetime check (30 days from creation)
    const MAX_SESSION_AGE_SECONDS = 30 * 24 * 60 * 60;
    const now = Math.floor(Date.now() / 1000);
    if (session[0].createdAt && (now - session[0].createdAt) > MAX_SESSION_AGE_SECONDS) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'SESSION_EXPIRED', message: '会话已过期，请重新连接' },
        timestamp: Date.now(),
      });
    }

    // 轮换 refresh token：token 携带会话内的版本号，成功刷新后版本 +1。
    // 旧版本在宽限期外再次出现视为重放（凭据泄露），立即吊销整个会话。
    const currentVersion = normalizeRefreshVersion(session[0].refreshVersion);
    const presentedVersion = normalizeRefreshVersion(payload.ver);
    let decision = evaluateRefreshRotation({
      presentedVersion,
      currentVersion,
      rotatedAt: session[0].refreshRotatedAt ?? null,
      now,
    });
    const newExpiresAt = Math.floor(Date.now() / 1000) + 2 * 60 * 60;

    if (decision === 'reuse') {
      await revokeSessionForRefreshReuse({
        sessionId: payload.sessionId,
        hostId: session[0].hostId,
        clientId: session[0].clientId,
        now,
      });
      clearCookies(reply);
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'REFRESH_TOKEN_REUSED', message: '刷新令牌已被使用，会话已吊销' },
        timestamp: Date.now(),
      });
    }

    let nextVersion = currentVersion;
    if (decision === 'rotate') {
      nextVersion = currentVersion + 1;
      const bumped = await db.update(sessions)
        .set({
          refreshVersion: nextVersion,
          refreshRotatedAt: now,
          expiresAt: newExpiresAt,
          lastActiveAt: now,
        })
        .where(and(
          eq(sessions.id, payload.sessionId),
          eq(sessions.refreshVersion, currentVersion),
        ));

      if (!bumped.changes) {
        // 另一个并发刷新已推进版本：重新读取最新版本，宽限期内按并发刷新处理
        const latest = await db.select()
          .from(sessions)
          .where(eq(sessions.id, payload.sessionId))
          .limit(1);
        const latestVersion = normalizeRefreshVersion(latest[0]?.refreshVersion);
        decision = latest.length && !latest[0].revokedAt
          ? evaluateRefreshRotation({
            presentedVersion,
            currentVersion: latestVersion,
            rotatedAt: latest[0].refreshRotatedAt ?? null,
            now,
          })
          : 'reuse';

        if (decision === 'reuse') {
          await revokeSessionForRefreshReuse({
            sessionId: payload.sessionId,
            hostId: session[0].hostId,
            clientId: session[0].clientId,
            now,
          });
          clearCookies(reply);
          return reply.code(401).send({
            success: false,
            data: null,
            error: { code: 'REFRESH_TOKEN_REUSED', message: '刷新令牌已被使用，会话已吊销' },
            timestamp: Date.now(),
          });
        }
        nextVersion = latestVersion;
      }
    } else {
      // 并发刷新的宽限路径：不推进版本，只更新活动时间
      await db.update(sessions)
        .set({ expiresAt: newExpiresAt, lastActiveAt: now })
        .where(eq(sessions.id, payload.sessionId));
    }

    // 签发新的 access token 与携带当前版本的 refresh token
    const newAccessToken = signClientAccessToken(
      payload.sub,
      payload.sessionId,
      payload.hostId
    );
    const newRefreshToken = signClientRefreshToken(
      payload.sub,
      payload.sessionId,
      payload.hostId,
      nextVersion
    );

    // SECURITY (SEC-C1): cookie 路径绝对不在 body 里回传明文 token。
    // XSS 可以 fetch('/auth/refresh', {credentials:'include'}) 拿到响应 body，
    // 从 data.accessToken 读走 JWT，完全绕过 httpOnly cookie 防护（02a-S11）。
    // 非 cookie 路径（Host 端 / Legacy 非浏览器客户端）仍走 body 以保持向后兼容。
    if (cookieRefresh) {
      setCookies(reply, newAccessToken, newRefreshToken);
      return reply.send({
        success: true,
        data: { accessToken: '' },
        error: null,
        timestamp: Date.now(),
      } as ApiResponse<{ accessToken: string }>);
    }

    return reply.send({
      success: true,
      data: { accessToken: newAccessToken, refreshToken: newRefreshToken },
      error: null,
      timestamp: Date.now(),
    } as ApiResponse<{ accessToken: string; refreshToken: string }>);
  });

  // --- GET /auth/ws-ticket ---
  // Web 客户端在建立 WebSocket 前调用，用 httpOnly cookie 换取 30 秒一次性票据（02a-S11）
  fastify.get('/auth/ws-ticket', {
    config: {
      rateLimit: {
        max: 20,
        timeWindow: RATE_LIMIT_CONFIG.WINDOW_MS,
      },
    },
  }, async (request, reply) => {
    // 接受 cookie（web 客户端）或 Authorization 头（降级 / 测试）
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
        error: { code: 'FORBIDDEN', message: '仅客户端令牌可申请 WS 票据' },
        timestamp: Date.now(),
      });
    }

    // 确认会话仍然有效
    const session = await db.select()
      .from(sessions)
      .where(eq(sessions.id, payload.sessionId))
      .limit(1);

    if (!session.length || session[0].revokedAt) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'SESSION_REVOKED', message: '会话已被吊销' },
        timestamp: Date.now(),
      });
    }

    const ticket = issueTicket(payload.sub, payload.sessionId, payload.hostId);

    return reply.send({
      success: true,
      data: { ticket },
      error: null,
      timestamp: Date.now(),
    });
  });

  // --- POST /auth/logout ---
  // Web 客户端主动登出时清除 httpOnly cookie（02a-S11）
  fastify.post('/auth/logout', {
    config: {
      rateLimit: {
        max: 60,
        timeWindow: '1 minute',
        keyGenerator: authOrIpRateLimitKey,
      },
    },
  }, async (_request, reply) => {
    clearCookies(reply);
    return reply.send({
      success: true,
      data: null,
      error: null,
      timestamp: Date.now(),
    });
  });

  // --- DELETE /auth/revoke/:sessionId ---
  // Host 吊销某个 Client 会话
  fastify.delete<{ Params: { sessionId: string } }>('/auth/revoke/:sessionId', {
    config: {
      rateLimit: {
        max: 30,
        timeWindow: RATE_LIMIT_CONFIG.WINDOW_MS,
      },
    },
  }, async (request, reply) => {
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

    const { sessionId } = request.params;

    // 查找会话
    const session = await db.select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.hostId, hostId),
        )
      )
      .limit(1);

    if (!session.length) {
      return reply.code(404).send({
        success: false,
        data: null,
        error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' },
        timestamp: Date.now(),
      });
    }

    // 吊销会话
    const now = Math.floor(Date.now() / 1000);
    await db.update(sessions)
      .set({ revokedAt: now })
      .where(eq(sessions.id, sessionId));

    // P0-07: Cancel all active transfers for this session BEFORE notifying client
    // 先收集传输 ID，再取消并通知 Host 中断读盘
    const transferIds = getSessionTransferIds(sessionId);
    cancelTransfersBySession(sessionId, 'session_revoked');

    // 吊销后旧资源句柄与未完成的资源授权立即失效
    resourceRegistry.invalidateSession(sessionId);
    dropPendingResourcesForSession(sessionId);
    rejectPendingRequestsForSession(sessionId);

    // 通知 Host 取消所有属于该 session 的传输（Host 中止读盘/写盘）
    if (transferIds.length > 0) {
      const hostWs = getHostSocket(hostId);
      if (hostWs) {
        for (const tid of transferIds) {
          sendWSMessage(hostWs, {
            type: WSMessageType.CMD_CANCEL_TRANSFER,
            payload: { transferId: tid, reason: 'session_revoked' },
            timestamp: Date.now(),
          });
        }
      }
    }
    // 记录安全日志
    await db.insert(securityLogs).values({
      id: randomUUID(),
      hostId,
      clientId: session[0].clientId,
      eventType: 'REVOKE',
      detail: JSON.stringify({ sessionId, revokedBy: 'host' }),
      createdAt: now,
    });

    // 通知 Client 会话已吊销并主动断开其 WS 连接
    // （JWT 在 2h 内仍然有效，必须把已建立的连接立刻踢掉才能让吊销即时生效）
    try {
      const notified = notifyAndDisconnectClient(
        session[0].clientId,
        WSMessageType.SESSION_REVOKED,
        { sessionId, reason: 'revoked_by_host', timestamp: Date.now() },
        4003,
        'Session revoked',
        sessionId,
      );
      if (!notified) {
        request.log.warn({ clientId: session[0].clientId, sessionId }, 'revoke: client not connected, WS notify/disconnect skipped');
      }
    } catch {
      // 通知失败不影响吊销本身（数据库状态已更新）
    }
    // 多实例：通知其他实例关闭该会话的本地连接并取消传输
    publishClusterSessionRevoke(sessionId);

    const response: ApiResponse<null> = {
      success: true,
      data: null,
      error: null,
      timestamp: Date.now(),
    };

    return reply.send(response);
  });

  // --- POST /auth/host-token-refresh ---
  // Host 主动轮换自己的 JWT（02a-S13）。
  // 适用场景：桌面端 token-rotator.ts 检测到 token 剩余有效期 ≤ 30d 时调用。
  // 不验证主机记录是否存在（verifyHostToken 已签名校验），直接签发新 token。
  fastify.post('/auth/host-token-refresh', {
    config: {
      rateLimit: {
        max: RATE_LIMIT_CONFIG.PIN_GENERATE_MAX, // 5 次/分钟/host，复用同档限制
        timeWindow: RATE_LIMIT_CONFIG.WINDOW_MS,
        keyGenerator: (req) => {
          const tok = extractTokenFromHeader(req.headers.authorization);
          try {
            const p = verifyHostTokenActive(tok!);
            return `host-token-refresh:${p.sub}`;
          } catch {
            return `host-token-refresh:${req.ip}`;
          }
        },
      },
    },
  }, async (request, reply) => {
    const token = extractTokenFromHeader(request.headers.authorization);
    if (!token) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'MISSING_TOKEN', message: '缺少认证令牌' },
        timestamp: Date.now(),
      });
    }

    let payload: any;
    try {
      payload = verifyHostTokenActive(token);
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: 'Host token 无效或已过期' },
        timestamp: Date.now(),
      });
    }

    // SM3: 检查主机是否已被封禁（verifyHostToken 只验证签名，不检查 DB 状态）
    // 仅当主机记录存在且 is_banned=1 时拒绝；不在 DB 中的主机不阻断（JWT 本身已验证）
    const hostRow = await db.select({ isBanned: hosts.isBanned })
      .from(hosts)
      .where(eq(hosts.id, payload.sub))
      .limit(1);

    if (hostRow.length && hostRow[0].isBanned) {
      return reply.code(403).send({
        success: false,
        data: null,
        error: { code: 'HOST_BANNED', message: '主机已被封禁' },
        timestamp: Date.now(),
      });
    }

    // 原子递增版本并记录轮换时间：旧 token 只有上一版且在宽限窗口内才继续有效
    const newVersion = rotateHostTokenVersion(payload.sub, Math.floor(Date.now() / 1000));
    if (newVersion === null) {
      return reply.code(404).send({
        success: false,
        data: null,
        error: { code: 'HOST_NOT_FOUND', message: '主机不存在' },
        timestamp: Date.now(),
      });
    }
    const newToken = signHostToken(payload.sub, newVersion);
    // 从新 token 中读取 exp（避免重复计算 90d 偏移量）
    const decoded = jwt.decode(newToken) as { exp: number };

    return reply.send({
      success: true,
      data: { token: newToken, expiresAt: decoded.exp },
      error: null,
      timestamp: Date.now(),
    });
  });
}
