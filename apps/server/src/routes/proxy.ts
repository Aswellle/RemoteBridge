import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { WebSocket } from 'ws';
import { verifyAccessToken, extractTokenFromRequest, ClientTokenPayload } from '../utils/jwt';
import { db } from '../db/client';
import { sessions, securityLogs } from '../db/schema';
import { eq, and, isNull } from 'drizzle-orm';
import { sendWSMessage } from '../ws/relay';
import { getHostSocket } from '../ws/connection-registry';
import { waitForHostResponse, HostRejectedError } from '../ws/pending-requests';
import { beginFileTransfer, endFileTransfer, cancelFileTransfer } from '../ws/file-tunnel';
import type { NormalizedFileChunk } from '../ws/file-tunnel';
import {
  WSMessageType,
  parseRangeHeader,
  shouldHonorIfRange,
  validateRangeAgainstSize,
} from '@remotebridge/shared';
import { randomUUID } from 'node:crypto';
import { waitForDrainOrClose } from '../utils/http-drain';
// reply.hijack() 之后 @fastify/cors 的钩子不再执行，流式响应必须手动补 CORS 头，
// 否则浏览器拦截代理下载/预览（curl/Node 不校验 CORS，API 级测试无感）
import { corsHeadersFor } from '../utils/cors';
import { resourceRegistry } from './resource-registry';
import { lookupHostOwner, isLocalInstance } from '../cluster/host-owner';
type ProxyRequest = FastifyRequest<{ Params: { sessionId: string }; Querystring: { filePath: string } }>;

// Node 把重复头解析成数组；If-Range 只接受单个校验器，取第一个即可
function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

// Host 返回的元数据会进入 HTTP 响应头，必须拒绝 CR/LF/NUL 防止响应头注入
function sanitizeHeaderValue(value: unknown, maxLength = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > maxLength) return undefined;
  if (/[\r\n\0]/.test(value)) return undefined;
  return value;
}

const ACTIVE_PREVIEW_EXT_RE = /\.(?:html?|xhtml|svg|xml|js|mjs|cjs|css)$/i;
const ACTIVE_PREVIEW_MIME_RE = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|text\/javascript|application\/javascript|text\/css)/i;

/**
 * 预览响应不允许主动内容（HTML/SVG/JS/CSS/XML）以可执行 MIME 或内联方式返回：
 * 文件来自用户主机，可能被伪造为 .pdf 实为 HTML；强制 octet-stream + attachment，
 * 即使浏览器直接打开也只触发下载，不会在 Relay/Web 同源执行脚本。
 */
function isActivePreviewContent(fileName: string | undefined, contentType: string | undefined): boolean {
  if (fileName && ACTIVE_PREVIEW_EXT_RE.test(fileName)) return true;
  if (contentType && ACTIVE_PREVIEW_MIME_RE.test(contentType.trim())) return true;
  return false;
}

/**
 * 取本实例上的 Host socket；本地没有时用归属表区分「真离线」和「在别的实例」。
 *
 * 二进制文件帧只走本地 socket，所以 Host 在别的实例时这里无法完成传输。
 * 关键是把原因说清楚：之前统一返回 HOST_OFFLINE，会让人误以为主机掉线，
 * 实际是多实例部署缺少粘性路由。
 */
async function resolveHostSocketOrReply(
  hostId: string,
): Promise<{ ws: WebSocket } | { error: 'offline' | 'other-instance' | 'unknown' }> {
  const ws = getHostSocket(hostId);
  if (ws && ws.readyState === WebSocket.OPEN) return { ws };

  const owner = await lookupHostOwner(hostId);
  if (owner && !isLocalInstance(owner)) return { error: 'other-instance' };
  // 归属未知（条目过期/Redis 不可用）时按离线处理，但用独立错误码区分
  return { error: owner ? 'offline' : 'unknown' };
}

/** 把 Host 不可达的原因写成统一的 HTTP 错误响应。 */
function sendHostUnavailable(
  reply: FastifyReply,
  error: 'offline' | 'other-instance' | 'unknown',
): void {
  if (error === 'other-instance') {
    reply.code(503).send({
      success: false,
      data: null,
      error: {
        code: 'HOST_ON_OTHER_INSTANCE',
        message: '目标主机连接在另一个实例上；多实例部署需要粘性路由才能传输文件',
      },
      timestamp: Date.now(),
    });
    return;
  }
  reply.code(502).send({
    success: false,
    data: null,
    error: {
      code: 'HOST_OFFLINE',
      message: error === 'offline' ? '目标主机不在线' : '目标主机归属未知',
    },
    timestamp: Date.now(),
  });
}

// ===== Range 头解析（PR-04: 严格 Range 语义） =====
// 语法解析与可满足性校验统一复用 @remotebridge/shared，避免 Proxy / Host
// 各自实现导致行为漂移；parseRangeHeader 返回 null 表示语法非法。

// ===== 经 WS 隧道从 Host 拉取文件并流式写入 HTTP 响应 =====
// Host 的文件服务器只监听 127.0.0.1，Relay 跨 NAT 无法 HTTP 直连——
// 文件内容借道 Host 的出站 WS 连接以 RESP_FILE_CHUNK 分块回传。
// hostUrl 是 RESP_*_READY 返回的令牌 URL，这里只取其中的单次令牌。
//
// 调用本函数后响应即被接管（hijack）：成功、失败都由这里收尾，
// 调用方不得再操作 reply。仅在发送 CMD 之前的参数错误会以异常抛回。
async function tunnelFromHost(
  hostWs: WebSocket,
  hostUrl: string,
  rangeHeader: string | undefined,
  ifRangeHeader: string | undefined,
  origin: string | undefined,
  reply: FastifyReply,
  extraHeaders: Record<string, string> = {},
  validators: { etag?: string; lastModified?: string } = {},
  clientId?: string,
  sessionId?: string,
  hostId?: string,
  previewFileName?: string,
  fileSize?: number,
): Promise<void> {
  const token = new URL(hostUrl).searchParams.get('token');
  if (!token) {
    // 正常流程不会走到这里：RESP_*_READY 必须带令牌 URL。缺少令牌时
    // 无法向 Host 发起 CMD_FETCH_FILE，直接以 502 结束，避免后续空指针。
    reply.code(502).send({
      success: false,
      data: null,
      error: { code: 'PROXY_ERROR', message: '主机返回的文件地址缺少令牌' },
      timestamp: Date.now(),
    });
    return;
  }
  // If-Range 不匹配说明文件已在两次请求之间变化：忽略 Range 发完整 200，
  // 让客户端丢弃旧片段重新下载，而不是把两个版本拼接成“完整”文件
  const honorRange = shouldHonorIfRange(ifRangeHeader, validators.etag, validators.lastModified);
  const range = honorRange ? parseRangeHeader(rangeHeader) : undefined;
  const corsHdrs = corsHeadersFor(origin);
  const transferId = randomUUID();

  if (rangeHeader && honorRange && !range) {
    reply.code(416)
      .header('Accept-Ranges', 'bytes')
      .header('Content-Type', 'application/json; charset=utf-8')
      .headers(corsHdrs)
      .send(JSON.stringify({ error: { code: 'INVALID_RANGE', message: 'Range 头格式错误或 end < start' } }));
    return undefined;
  }

  // Host READY 已给出文件大小：在向 Host 发起隧道请求前即可判断 Range 是否可满足，
  // 不可满足直接回 416（否则 Host 拒绝 INVALID_RANGE 会被映射成 502）。
  if (
    range &&
    typeof fileSize === 'number' &&
    Number.isFinite(fileSize) &&
    fileSize >= 0
  ) {
    const unsatisfiable = validateRangeAgainstSize(range, fileSize);
    if (unsatisfiable) {
      reply.code(416)
        .header('Accept-Ranges', 'bytes')
        .header('Content-Range', `bytes */${fileSize}`)
        .header('Content-Type', 'application/json; charset=utf-8')
        .headers(corsHdrs)
        .send(JSON.stringify({ error: { code: 'RANGE_NOT_SATISFIABLE', message: 'Range 超出文件大小' } }));
      return undefined;
    }
  }




  reply.hijack();
  const raw = reply.raw;
  return new Promise((resolve) => {
    let headersSent = false;
    // Host 声明的响应字节数；Host 未声明 totalSize 时为 null（chunked 响应）
    let declaredLength: number | null = null;
    let writtenBytes = 0;
    let finished = false;
    let rangeValidated = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      endFileTransfer(transferId);
      resolve();
    };

    beginFileTransfer(
      transferId,
      {
        onChunk: async (chunk: NormalizedFileChunk) => {
          if (finished) return;

          if (!rangeValidated && range) {
            rangeValidated = true;
            const totalSize = chunk.totalSize ?? 0;
            const unsatisfiable = validateRangeAgainstSize(range, totalSize);
            if (unsatisfiable) {
              cancelFileTransfer(transferId, 'proxy_closed');
              raw.writeHead(416, {
                'Content-Range': `bytes */${totalSize}`,
                'Accept-Ranges': 'bytes',
                ...corsHdrs,
              });
              raw.end();
              finish();
              return;
            }
          }

          if (!headersSent) {
            headersSent = true;
            const isPartial = range != null;
            const totalSize = chunk.totalSize ?? 0;
            const rangeStart = chunk.rangeStart ?? 0;
            const rangeEnd = chunk.rangeEnd ?? 0;
            if (
              !Number.isInteger(totalSize) || totalSize < 0 ||
              !Number.isInteger(rangeStart) || rangeStart < 0 ||
              !Number.isInteger(rangeEnd) || rangeEnd < rangeStart
            ) {
              reply.log.error({ transferId, totalSize, rangeStart, rangeEnd }, 'Host 返回了非法 Range 元数据，终止响应');
              cancelFileTransfer(transferId, 'proxy_closed');
              raw.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', ...corsHdrs });
              raw.end(JSON.stringify({ error: { code: 'PROXY_ERROR', message: '主机返回了非法的文件元数据' } }));
              finish();
              return;
            }
            const contentLength = rangeEnd - rangeStart + 1;
            let contentType = sanitizeHeaderValue(extraHeaders['Content-Type'] || chunk.contentType) || 'application/octet-stream';
            const headers: Record<string, string | number> = {
              'Content-Type': contentType,
              'Accept-Ranges': 'bytes',
              // 预览内容按扩展名声明类型；不允许浏览器再自行嗅探，否则一个
              // 扩展名是 .pdf、内容是 HTML 的文件在被直接打开时可能被当成页面
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              ...corsHdrs,
              ...extraHeaders,
            };
            // 预览响应统一加 CSP sandbox + no-referrer；主动内容强制下载
            if (previewFileName !== undefined) {
              headers['Content-Security-Policy'] = 'sandbox';
              headers['Referrer-Policy'] = 'no-referrer';
              if (isActivePreviewContent(previewFileName, contentType)) {
                contentType = 'application/octet-stream';
                headers['Content-Type'] = contentType;
                const safeName = encodeURIComponent(previewFileName.split(/[/\\]/).pop() || 'preview');
                headers['Content-Disposition'] = `attachment; filename*=UTF-8''${safeName}`;
              }
            }
            // Host 未声明 totalSize 时不能按 0 长度声明 Content-Length——
            // 后续真实字节会触发 ERR_HTTP_CONTENT_LENGTH_MISMATCH；改用
            // chunked 响应（不声明长度）
            if (chunk.totalSize !== undefined && chunk.totalSize > 0) {
              declaredLength = contentLength;
              headers['Content-Length'] = contentLength;
            } else if (totalSize === 0) {
              declaredLength = 0;
              headers['Content-Length'] = 0;
            }
            // 客户端续传时用 If-Range 回传这些校验器；下一次请求也要能读到
            const etag = sanitizeHeaderValue(validators.etag);
            const lastModified = sanitizeHeaderValue(validators.lastModified);
            if (etag) headers['ETag'] = etag;
            if (lastModified) headers['Last-Modified'] = lastModified;
            if (isPartial) {
              headers['Content-Range'] = `bytes ${rangeStart}-${rangeEnd}/${totalSize}`;
            }
            raw.writeHead(isPartial ? 206 : 200, headers);
          }

          if (chunk.data.length > 0) {
            if (finished || raw.destroyed) return;
            // 声明长度与实际写入不一致时 fail-fast：Node 对超写会抛
            // ERR_HTTP_CONTENT_LENGTH_MISMATCH 破坏响应，少写则让客户端
            // 无限等待；主动断开让下载端按截断响应处理（可续传重试）
            if (declaredLength !== null && writtenBytes + chunk.data.length > declaredLength) {
              reply.log.error(
                { transferId, declaredLength, writtenBytes: writtenBytes + chunk.data.length },
                'Host 响应字节数超过声明长度，终止响应',
              );
              cancelFileTransfer(transferId, 'proxy_closed');
              raw.destroy();
              finish();
              return;
            }
            const ok = raw.write(chunk.data);
            writtenBytes += chunk.data.length;
            if (!ok) {
              // 客户端可能在等待 drain 期间断开：close/error 也必须结束等待，
              // 否则 onChunk 永远不返回，传输槽位与 Promise 会泄漏
              await waitForDrainOrClose(raw);
              if (finished || raw.destroyed) return;
            }
          }
          if (chunk.eof) {
            if (declaredLength !== null && writtenBytes !== declaredLength) {
              reply.log.error(
                { transferId, declaredLength, writtenBytes },
                'Host 响应字节数与声明长度不一致，终止响应',
              );
              cancelFileTransfer(transferId, 'proxy_closed');
              raw.destroy();
              finish();
              return;
            }
            raw.end();
            finish();
          }
        },
        onError: (err: Error) => {
          if (finished) return;
          if (!headersSent) {
            reply.log.error({ err }, '文件隧道传输失败');
            raw.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', ...corsHdrs });
            raw.end(JSON.stringify({
              success: false,
              data: null,
              error: { code: 'TUNNEL_ERROR', message: '文件隧道传输失败' },
              timestamp: Date.now(),
            }));
          } else {
            raw.destroy(err);
          }
          finish();
        },
      },
      30000,
      sessionId,
      hostId,
      clientId,
    );

    raw.on('close', () => {
      if (!finished) {
        // PR-04/P0-01: 先设置 cancel 状态（审计日志 + 状态机），再通知 Host
        cancelFileTransfer(transferId, 'proxy_closed');
        if (hostWs.readyState === 1) {
          sendWSMessage(hostWs, {
            type: WSMessageType.CMD_CANCEL_TRANSFER,
            payload: { transferId, reason: 'proxy_closed' },
            timestamp: Date.now(),
          });
        }
      }
      finish();
    });
    sendWSMessage(hostWs, {
      type: WSMessageType.CMD_FETCH_FILE,
      payload: {
        transferId,
        token,
        rangeStart: range?.start,
        rangeEnd: range?.end,
        clientId,
      },
      timestamp: Date.now(),
    });
  });
}
// ===== 验证 Client JWT =====
// 02a-S11 之后 Web 端走 rb_access cookie，不再有可读的 Authorization 头 —— 必须支持两条路径，
// 否则任何非本机部署（Web 必经此代理）的下载/预览都会 401。
function authenticateClient(request: FastifyRequest, reply: FastifyReply): ClientTokenPayload | null {
  const token = extractTokenFromRequest(request.headers);
  if (!token) {
    reply.code(401).send({
      success: false,
      data: null,
      error: { code: 'UNAUTHORIZED', message: '缺少认证令牌' },
      timestamp: Date.now(),
    });
    return null;
  }

  try {
    const payload = verifyAccessToken(token);
    if (payload.type !== 'client') {
      throw new Error('Invalid token type');
    }
    return payload as ClientTokenPayload;
  } catch {
    reply.code(401).send({
      success: false,
      data: null,
      error: { code: 'INVALID_TOKEN', message: '认证令牌无效或已过期' },
      timestamp: Date.now(),
    });
    return null;
  }
}

// ===== 验证会话（返回行以避免二次查询，PM2） =====
async function validateSession(
  sessionId: string,
  reply: FastifyReply,
): Promise<{ hostId: string; clientId: string } | null> {
  const rows = await db.select()
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)))
    .limit(1);

  if (!rows.length) {
    reply.code(404).send({
      success: false,
      data: null,
      error: { code: 'SESSION_NOT_FOUND', message: '会话不存在或已被吊销' },
      timestamp: Date.now(),
    });
    return null;
  }

  return { hostId: rows[0].hostId, clientId: rows[0].clientId };
}

// ===== CQ-H1: 提取公共代理逻辑，消除 download/preview 路由的 ~85% 重复代码 =====
async function proxyFileRequest(
  request: ProxyRequest,
  reply: FastifyReply,
  mode: 'download' | 'preview',
): Promise<void> {
  const { sessionId } = request.params;
  const { filePath } = request.query;

  // 1. 验证 Client JWT
  const payload = authenticateClient(request, reply);
  if (!payload) return;

  // 2. SH4: 确保 JWT 中的 sessionId 与 URL 参数一致，防止持有已吊销会话 token 的
  //    Client 借用其他活跃会话绕过吊销检查
  if (payload.sessionId !== sessionId) {
    return reply.code(403).send({
      success: false,
      data: null,
      error: { code: 'SESSION_MISMATCH', message: '令牌会话与请求会话不匹配' },
      timestamp: Date.now(),
    });
  }

  // 3. 验证 filePath
  if (!filePath) {
    return reply.code(400).send({
      success: false,
      data: null,
      error: { code: 'MISSING_FILE_PATH', message: '缺少 filePath 参数' },
      timestamp: Date.now(),
    });
  }

  // 4. 验证会话（同时取 hostId，避免二次查询）
  const sessionRow = await validateSession(sessionId, reply);
  if (!sessionRow) return;

  // 5. 查找 Host WebSocket（区分离线与「在另一实例」）
  const { hostId } = sessionRow;
  const resolved = await resolveHostSocketOrReply(hostId);
  if ('error' in resolved) {
    sendHostUnavailable(reply, resolved.error);
    return;
  }
  const hostWs = resolved.ws;

  // 6. 注册等待（必须先于发送，避免响应先到）→ 向 Host 发送 CMD_REQUEST_*
  const isDownload = mode === 'download';
  const requestId = randomUUID();
  const respPromise = waitForHostResponse(
    requestId,
    isDownload ? WSMessageType.RESP_DOWNLOAD_READY : WSMessageType.RESP_PREVIEW_READY,
    isDownload ? [WSMessageType.RESP_DOWNLOAD_ERROR] : [WSMessageType.RESP_PREVIEW_ERROR],
    10000,
    { hostId, sessionId },
  );
  sendWSMessage(hostWs, {
    type: isDownload ? WSMessageType.CMD_REQUEST_DOWNLOAD : WSMessageType.CMD_REQUEST_PREVIEW,
    payload: { filePath, requestId, clientId: payload.sub, sessionId },
    timestamp: Date.now(),
    sessionId,
  });

  // 7. 等待 Host 签发令牌，写访问日志，经 WS 隧道流式传输
  try {
    const resp = (await respPromise) as any;

    try {
      await db.insert(securityLogs).values({
        id: randomUUID(),
        hostId,
        clientId: payload.sub,
        eventType: isDownload ? 'ACCESS_DOWNLOAD' : 'ACCESS_PREVIEW',
        detail: JSON.stringify({ action: isDownload ? 'proxy_download' : 'proxy_preview', filePath, sessionId }),
        ipAddress: request.ip || 'unknown',
        createdAt: Math.floor(Date.now() / 1000),
      });
    } catch {
      // 日志写入失败不影响主流程
    }

    const fileUrl = isDownload ? resp.downloadUrl : resp.previewUrl;
    const fileName = resp.fileName || filePath.split('/').pop() || 'download';
    const extraHeaders: Record<string, string> = isDownload
      ? {
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
          'Content-Type': 'application/octet-stream',
        }
      : { 'Cache-Control': 'no-store' };

    await tunnelFromHost(
      hostWs,
      fileUrl,
      request.headers.range,
      singleHeader(request.headers['if-range']),
      request.headers.origin,
      reply,
      extraHeaders,
      { etag: resp.etag, lastModified: resp.lastModified },
      payload.sub,
      sessionId,
      hostId,
      isDownload ? undefined : fileName,
      typeof resp.fileSize === 'number' ? resp.fileSize : undefined,
    );
  } catch (err: any) {
    request.log.error({ err }, isDownload ? '代理下载失败' : '代理预览失败');
    // Host 明确拒绝时 message 是给用户看的（如「文件内容不是有效的 PDF」），
    // 透出并带上 Host 的错误码；超时、断连等基础设施故障保留通用文案，
    // 不把内部细节暴露给客户端
    const rejected = err instanceof HostRejectedError;
    return reply.code(502).send({
      success: false,
      data: null,
      error: {
        code: rejected && err.code ? err.code : 'PROXY_ERROR',
        message: rejected ? err.message : isDownload ? '代理下载失败' : '代理预览失败',
      },
      timestamp: Date.now(),
    });
  }
}

// ===== 代理路由 =====
// 测试环境可放宽限流（RL_PROXY_MAX），生产默认 10/min；proxy-ratelimit 测试
// 使用未设置该变量的独立 relay，仍验证真实默认值。
const PROXY_RATE_MAX = (() => {
  const parsed = Number(process.env.RL_PROXY_MAX);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
})();

export async function proxyRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get<{ Params: { sessionId: string }; Querystring: { filePath: string } }>(
    '/proxy/download/:sessionId',
    {
      config: {
        rateLimit: {
          max: PROXY_RATE_MAX,
          timeWindow: '1 minute',
        },
      },
    },
    (request, reply) => proxyFileRequest(request, reply, 'download'),
  );

  fastify.get<{ Params: { sessionId: string }; Querystring: { filePath: string } }>(
    '/proxy/preview/:sessionId',
    {
      config: {
        rateLimit: {
          max: PROXY_RATE_MAX,
          timeWindow: '1 minute',
        },
      },
    },
    (request, reply) => proxyFileRequest(request, reply, 'preview'),
  );

  // V2 (P1-04): Opaque resource route — filePath never in URL
  fastify.get('/proxy/resource/:resourceId', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const { resourceId } = request.params as { resourceId: string };
      const payload = authenticateClient(request, reply);
      if (!payload) return;

      // 1. 只读校验身份绑定：错误身份不能消耗合法持有者的下载授权
      const resource = resourceRegistry.resolve(resourceId);
      if (!resource) {
        return reply.code(404).send({ success: false, data: null, error: { code: 'RESOURCE_NOT_FOUND', message: '资源不存在或已过期' }, timestamp: Date.now() });
      }
      if (resource.clientId !== payload.sub || resource.sessionId !== payload.sessionId) {
        return reply.code(403).send({ success: false, data: null, error: { code: 'RESOURCE_FORBIDDEN', message: '资源与当前客户端不匹配' }, timestamp: Date.now() });
      }

      // 2. 会话必须仍然有效，且 Host/Client 绑定与资源记录一致
      const sessionRow = await validateSession(resource.sessionId, reply);
      if (!sessionRow) return;
      if (sessionRow.hostId !== resource.hostId || sessionRow.clientId !== payload.sub) {
        return reply.code(403).send({ success: false, data: null, error: { code: 'RESOURCE_FORBIDDEN', message: '资源与当前会话不匹配' }, timestamp: Date.now() });
      }

      // 3. 先向 Host 请求新的单次令牌，成功后再原子消费授权：
      //    Host 离线/拒绝/超时等失败路径不消耗单次下载授权，客户端可安全重试；
      //    并发请求同时到达时也只有一个能消费成功（其余返回 404），不会双重下载。
      const resolvedGrantHost = await resolveHostSocketOrReply(resource.hostId);
      if ('error' in resolvedGrantHost) {
        sendHostUnavailable(reply, resolvedGrantHost.error);
        return;
      }
      const hostWs = resolvedGrantHost.ws;
      const requestId = randomUUID();
      const isDownload = resource.mode === 'download';
      const respPromise = waitForHostResponse(requestId,
        isDownload ? WSMessageType.RESP_DOWNLOAD_READY : WSMessageType.RESP_PREVIEW_READY,
        isDownload ? [WSMessageType.RESP_DOWNLOAD_ERROR] : [WSMessageType.RESP_PREVIEW_ERROR], 10000,
        { hostId: resource.hostId, sessionId: resource.sessionId });
      sendWSMessage(hostWs, { type: isDownload ? WSMessageType.CMD_REQUEST_DOWNLOAD : WSMessageType.CMD_REQUEST_PREVIEW, payload: { filePath: resource.filePath, requestId, clientId: payload.sub, sessionId: resource.sessionId }, timestamp: Date.now(), sessionId: resource.sessionId });
      try {
        const resp = (await respPromise) as any;
        const grant = resourceRegistry.consume(resourceId, payload.sub, payload.sessionId);
        if (!grant) {
          return reply.code(404).send({ success: false, data: null, error: { code: 'RESOURCE_NOT_FOUND', message: '资源不存在或已过期' }, timestamp: Date.now() });
        }
        try { await db.insert(securityLogs).values({ id: randomUUID(), hostId: grant.hostId, clientId: payload.sub, eventType: isDownload ? 'ACCESS_DOWNLOAD' : 'ACCESS_PREVIEW', detail: JSON.stringify({ action: isDownload ? 'proxy_download' : 'proxy_preview', resourceId, sessionId: grant.sessionId }), ipAddress: request.ip || 'unknown', createdAt: Math.floor(Date.now() / 1000) }); } catch { /* non-fatal */ }
        const fileUrl = isDownload ? resp.downloadUrl : resp.previewUrl;
        const fileName = resp.fileName || resource.filePath.split(/[/\\]/).pop() || 'download';
        const extraHeaders: Record<string, string> = isDownload ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`, 'Content-Type': 'application/octet-stream' } : { 'Cache-Control': 'no-store' };
        await tunnelFromHost(
          hostWs,
          fileUrl,
          request.headers.range,
          singleHeader(request.headers['if-range']),
          request.headers.origin,
          reply,
          extraHeaders,
          { etag: resp.etag, lastModified: resp.lastModified },
          payload.sub,
          grant.sessionId,
          grant.hostId,
          isDownload ? undefined : fileName,
          typeof resp.fileSize === 'number' ? resp.fileSize : undefined,
        );
      } catch (err: any) {
        request.log.error({ err }, isDownload ? '资源代理下载失败' : '资源代理预览失败');
        const rejected = err instanceof HostRejectedError;
        return reply.code(502).send({
          success: false,
          data: null,
          error: {
            code: rejected && err.code ? err.code : 'PROXY_ERROR',
            message: rejected ? err.message : isDownload ? '代理下载失败' : '代理预览失败',
          },
          timestamp: Date.now(),
        });
      }
    },
  );
}
