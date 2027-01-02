// ===== 实例身份（P1-07: 多实例架构封口） =====
import { INSTANCE_ID } from './instance';
export { INSTANCE_ID };

import { readFileSync } from 'fs';
import { join } from 'path';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import { initDatabase, startRetentionJob, getHealthStats, closeDatabase } from './db/client';
import { validateJwtSecrets } from './utils/secrets';
import { extractTokenFromHeader } from './utils/jwt';
import { verifyHostTokenActive } from './utils/host-token-check';
import { authRoutes } from './routes/auth';
import { hostsRoutes } from './routes/hosts';
import { messagesRoutes } from './routes/messages';
import { securityLogsRoutes } from './routes/security-logs';
import { proxyRoutes } from './routes/proxy';
import { networkRoutes } from './routes/network';
import { metricsRoutes } from './routes/metrics';
import { getRtcHealthSummary, getRtcMetrics } from './rtc/metrics';
import { validateTurnConfiguration } from './rtc/ice-config';
import { setupWebSocket } from './ws/handler';
import { initClusterBus, closeClusterBus, getClusterBus } from './cluster/cluster-bus';
import { checkClusterDeployment, type ClusterDeploymentStatus } from './cluster/deployment-guard';
import { initHostOwnerStore, closeHostOwnerStore } from './cluster/host-owner';
import { transferRegistry } from './ws/transfer-registry';
import { startTicketCleaner } from './ws/tickets';
import { CORS_OPTIONS, validateOrigin } from './utils/cors';
import { isTrustedProxyAddress } from './utils/trust-proxy';
// ===== 环境变量 =====
const PORT = parseInt(process.env.RELAY_PORT || '3002', 10);
const HOST = process.env.RELAY_HOST || '0.0.0.0';

// ===== 应用版本（来自 package.json，避免 /health 硬编码版本号与实际不一致） =====
// 先尝试 monorepo 路径（dist/../package.json = apps/server/package.json），
// 打包为 bundle.js 时 __dirname = resources/relay/，回退到同级 package.json（由 bundle-relay.mjs 写入）
function loadVersion(): string {
  for (const rel of ['../package.json', 'package.json']) {
    try { return (JSON.parse(readFileSync(join(__dirname, rel), 'utf-8')).version as string) || 'unknown'; } catch {}
  }
  return 'unknown';
}
const APP_VERSION = loadVersion();

// ===== 创建 Fastify 实例 =====
// 日志级别与 utils/logger.ts 的独立 pino 实例共用同一环境变量，保持两者一致
const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? 'info',
    // WS 鉴权兼容保留 ?token=<JWT>&ticket=... 查询串（90 天有效期的 Host token
    // 会随 req.url 进入 access log）；redact 不可条件化，改写序列化器在记录前
    // 把查询串中的 token/ticket 参数替换为 ***
    serializers: {
      req: (raw: { method?: string; url?: string; remoteAddress?: string }) => {
        const url = typeof raw.url === 'string'
          ? raw.url.replace(/([?&])(token|ticket)=([^&]*)/g, '$1$2=***')
          : raw.url;
        return { method: raw.method, url, remoteAddress: raw.remoteAddress };
      },
    },
  },
  // 部署在 Caddy 反向代理之后：只信任回环/私网代理写入的 X-Forwarded-For，
  // 确保限流按真实客户端 IP 计数，同时防止公网直连伪造 XFF 绕过限流/审计 IP
  trustProxy: (address: string) => isTrustedProxyAddress(address),
  // 单次请求体上限 1 MB，防止大体积 payload 占用内存/带宽
  bodyLimit: 1_048_576,
});

// ===== 注册插件 =====
async function registerPlugins() {
  // CORS（策略统一定义在 utils/cors.ts，proxy 隧道的手动补头与之共享）
  await app.register(cors, CORS_OPTIONS);

  // CSRF 纵深防御：带 cookie 的状态变更请求如果携带 Origin/Referer，
  // 必须来自 CORS allowlist 中的来源；无 Origin 的非浏览器客户端保持可用。
  // SameSite=Strict 已是主防线，这里覆盖代理/旧浏览器等边界。
  app.addHook('preHandler', async (request, reply) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return;
    const cookie = request.headers.cookie;
    if (!cookie || (!cookie.includes('rb_access=') && !cookie.includes('rb_refresh='))) return;

    const origin = request.headers.origin;
    if (origin) {
      if (validateOrigin(origin)) return;
    } else {
      const referer = request.headers.referer;
      if (!referer) return;
      try {
        if (validateOrigin(new URL(referer).origin)) return;
      } catch {
        // 无法解析的 Referer 一律拒绝
      }
    }

    return reply.code(403).send({
      success: false,
      data: null,
      error: { code: 'CSRF_ORIGIN_REJECTED', message: '请求来源不被允许' },
      timestamp: Date.now(),
    });
  });

  // 限流（global: false — 仅对显式声明 config.rateLimit 的路由生效，见 routes/auth.ts）
  await app.register(rateLimit, {
    global: false,
    // 抛出的对象需自带 statusCode，否则 Fastify 默认错误处理会回退到 500；
    // 本项目未启用 ban 选项，respCtx.statusCode 恒为 429
    errorResponseBuilder: () => ({
      statusCode: 429,
      success: false,
      data: null,
      error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' },
      timestamp: Date.now(),
    }),
  });

  // WebSocket
  const wsOpts: any = { maxPayload: 1024 * 1024 };
  await app.register(websocket, wsOpts);
}

// 部署自检结论：启动时写入，/health 暴露给监控与运维核对
let clusterDeployment: ClusterDeploymentStatus | null = null;

// ===== 注册路由 =====
function buildHealthPayload(): { ok: boolean; body: Record<string, unknown> } {
  const db = getHealthStats();

  if (!db.ok) {
    return {
      ok: false,
      body: {
        status: 'error',
        timestamp: Date.now(),
        instance_id: INSTANCE_ID,
        version: APP_VERSION,
        db,
      },
    };
  }
  return {
    ok: true,
    body: {
      status: 'ok',
      instance_id: INSTANCE_ID,
      timestamp: Date.now(),
      version: APP_VERSION,
      db,
      transfers: {
        active: transferRegistry.activeCount(),
      },
      // RTC 路径分布/TURN 使用量聚合；不含 SDP/candidate/用户数据
      rtc: getRtcHealthSummary(),
      // 用于运维监控与背压 soak 测试；不包含用户数据
      memory: process.memoryUsage(),
      // 多实例部署形态：dataPlane 恒为 local-socket，requirement 说明粘性路由要求
      ...(clusterDeployment ? { cluster: clusterDeployment } : {}),
    },
  };
}

async function registerRoutes() {
  // liveness 只表示进程仍在响应；数据库故障不应触发容器重启
  app.get('/health/live', async () => ({
    status: 'ok',
    timestamp: Date.now(),
    instance_id: INSTANCE_ID,
  }));

  // readiness 带数据库写探测，供反代/编排系统决定是否继续导流
  app.get('/health/ready', async (_request, reply) => {
    const health = buildHealthPayload();
    if (!health.ok) reply.code(503);
    return health.body;
  });

  app.get('/health', async (_request, reply) => {
    const health = buildHealthPayload();
    if (!health.ok) reply.code(503);
    return health.body;
  });

  // Transfer metrics endpoint (P2-04: Observability)
  // 需 Host JWT：fileName/sessionId/clientId 属用户数据，不能对未认证者开放
  app.get('/api/v1/metrics/transfers', async (request, reply) => {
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
      hostId = verifyHostTokenActive(token).sub;
    } catch {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
        timestamp: Date.now(),
      });
    }
    // 多租户隔离：只返回属于当前 Host 的活跃传输（sessionId/clientId 属用户数据）
    const active = transferRegistry.getActive().filter((t) => t.hostId === hostId);
    return {
      active_count: active.length,
      active: active.map((t) => ({
        id: t.transferId,
        direction: t.direction,
        state: t.state,
        fileName: t.fileName,
        totalBytes: t.totalBytes,
        transferredBytes: t.transferredBytes,
        progress: t.totalBytes > 0 ? Math.round((t.transferredBytes / t.totalBytes) * 100) : 0,
        sessionId: t.sessionId,
        clientId: t.clientId,
        startedAt: t.createdAt,
        lastActivityAt: t.lastActivityAt,
      })),
    };
  });

  // RTC 路径/TURN 用量聚合指标（需 Host JWT，与 transfers 指标一致）
  app.get('/api/v1/metrics/rtc', async (request, reply) => {
    const token = extractTokenFromHeader(request.headers.authorization);
    if (!token) {
      return reply.code(401).send({
        success: false,
        data: null,
        error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
        timestamp: Date.now(),
      });
    }
    try {
      verifyHostTokenActive(token);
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
      data: getRtcMetrics(),
      error: null,
      timestamp: Date.now(),
    };
  });

  // API 状态
  app.get('/api/v1/status', async () => {
    return {
      success: true,
      data: {
        uptime: process.uptime(),
        timestamp: Date.now(),
      },
    };
  });

  // 认证路由
  await app.register(authRoutes, { prefix: '/api/v1' });

  // Host 信息路由
  await app.register(hostsRoutes, { prefix: '/api/v1' });

  // 消息路由
  await app.register(messagesRoutes, { prefix: '/api/v1' });

  // 安全日志路由
  await app.register(securityLogsRoutes, { prefix: '/api/v1' });

  // 文件代理路由
  await app.register(proxyRoutes, { prefix: '/api/v1' });

  // 网络/ICE 配置（短时 TURN 凭证）
  await app.register(networkRoutes, { prefix: '/api/v1' });

  // 运维概览指标
  await app.register(metricsRoutes, { prefix: '/api/v1' });
}

// ===== 启动服务器 =====
async function start() {
  try {
    // 生产环境下校验 JWT 密钥强度，配置不安全则拒绝启动
    validateJwtSecrets();
    // TURN 配置半残（缺 URL/secret 或 secret 过短）时生产拒绝启动
    validateTurnConfiguration();

    // 初始化数据库
    initDatabase();

    // 启动数据保留清理任务（90 天，每天一次）
    startRetentionJob();

    // 启动 WS 票据过期清理（60 秒一次，02a-S11）
    startTicketCleaner().unref();

    // 注册插件和路由
    await registerPlugins();
    await registerRoutes();

    // 跨实例控制面总线：未设置 RB_REDIS_URL 时保持单实例模式
    await initClusterBus();
    // Host 归属表：让其他实例能区分「主机离线」与「主机在另一实例」
    initHostOwnerStore();

    // 多实例部署自检：控制面可跨实例、二进制文件帧不行，这个约束必须在
    // 启动时就可见，否则只会在某次下载返回 HOST_ON_OTHER_INSTANCE 时才暴露
    {
      const guard = checkClusterDeployment({
        redisConfigured: Boolean(process.env.RB_REDIS_URL?.trim()),
        busEnabled: getClusterBus().enabled,
      });
      clusterDeployment = guard.status;
      for (const warning of guard.warnings) {
        app.log.warn(warning);
      }
    }

    // 设置 WebSocket 处理
    setupWebSocket(app);

    // 启动服务器
    await app.listen({ port: PORT, host: HOST });

    app.log.info(`🆔 实例 ID: ${INSTANCE_ID}`);

    app.log.info(`🚀 RemoteBridge Relay Server 启动于 http://${HOST}:${PORT}`);
    app.log.info(`📡 WebSocket 端点: ws://${HOST}:${PORT}/ws`);
    app.log.info(`🔗 健康检查: http://${HOST}:${PORT}/health`);
    app.log.info(`🔐 认证 API: http://${HOST}:${PORT}/api/v1/auth/*`);
    app.log.info(`👥 主机 API: http://${HOST}:${PORT}/api/v1/hosts/*`);
    app.log.info(`💬 消息 API: http://${HOST}:${PORT}/api/v1/messages/*`);
    app.log.info(`🔒 安全日志 API: http://${HOST}:${PORT}/api/v1/security-logs`);
    app.log.info(`📁 文件代理 API: http://${HOST}:${PORT}/api/v1/proxy/*`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

// 处理优雅关闭
async function shutdown(signal: string): Promise<void> {
  app.log.info(`收到 ${signal} 信号，正在关闭...`);
  try {
    await app.close();
    await closeHostOwnerStore();
    await closeClusterBus();
    closeDatabase();
    process.exit(0);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start();
