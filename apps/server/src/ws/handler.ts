import { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { verifyToken, TokenPayload } from '../utils/jwt';
import { verifyHostTokenActive } from '../utils/host-token-check';
import { db, isSessionRevoked } from '../db/client';
import { sessions, messages } from '../db/schema';
import { eq } from 'drizzle-orm';
import {
  WSMessage,
  WSMessageType,
  validateMessage,
  decodeUploadChunkFrame,
  type RtcSignalPayload,
  type RtcStatsPayload,
} from '@remotebridge/shared';
import {
  sendWSMessage,
  relayMessage,
  relayBinaryToHost,
  relayToClient,
  relayToClientFromHost,
  notifyHost,
  broadcastToHostClients,
  sendToClient,
  sendToHost,
} from './relay';
import {
  ConnectionMeta,
  registerHost,
  unregisterHost,
  registerClient,
  unregisterClient,
  getClientSocket,
  getClientHost,
  getHostSocket,
  rebindClientToHost,
  clearHostClients,
  forEachHost,
  forEachClient,
  clearAll,
  getConnMeta,
  setConnMeta,
} from './connection-registry';
import { resolvePendingRequest, rejectPendingRequestsForHost, rejectAllPendingRequests } from './pending-requests';
import { insertMessageRecord, type OutboxRecord } from './message-outbox';
import { connectionLimiter, type ConnectionLease } from './connection-limits';
import { MessageTokenBucket } from './message-rate-limit';
import { handleRtcSignal } from './rtc-signaling';
import { recordRtcStats } from '../rtc/metrics';
import { installClusterRouter } from '../cluster/cluster-router';
import { claimHostOwner, releaseHostOwner } from '../cluster/host-owner';

// ===== 每连接消息写入限速（固定窗口） =====
// 认证后的连接可高频灌 32KB 消息：90 天保留期内 messages 表无界增长，
// 且逐条 fire-and-forget 写库占用 IO。超限的消息整体拒绝（不落库、不中继）
const MSG_WRITE_WINDOW_MS = 60_000;
const MSG_WRITE_MAX_PER_WINDOW = 60;
const msgWriteWindows = new WeakMap<object, { count: number; windowStart: number }>();

function checkMessageWriteRate(socket: object): boolean {
  const now = Date.now();
  const state = msgWriteWindows.get(socket);
  if (!state || now - state.windowStart >= MSG_WRITE_WINDOW_MS) {
    msgWriteWindows.set(socket, { count: 1, windowStart: now });
    return true;
  }
  state.count += 1;
  return state.count <= MSG_WRITE_MAX_PER_WINDOW;
}

// 每连接 JSON 消息令牌桶：与聊天落库限速独立，覆盖目录浏览、上传控制等所有控制消息
const messageBuckets = new WeakMap<object, MessageTokenBucket>();
function checkMessageRate(socket: object): boolean {
  let bucket = messageBuckets.get(socket);
  if (!bucket) {
    bucket = new MessageTokenBucket();
    messageBuckets.set(socket, bucket);
  }
  return bucket.take();
}
import {
  trackPendingResource,
  takePendingResource,
  dropPendingResourcesForClient,
  sweepPendingResources,
} from './pending-resources';
import { resourceRegistry } from '../routes/resource-registry';
import { resolveFileTunnelMessage, resolveFileTunnelBinaryFrame, cancelFileTransfer, cancelTransfersBySession, failTransfersByHost, getFileTransfer } from './file-tunnel';
import { redeemTicket } from './tickets';
import { BinaryFrameLimiter } from './binary-frame-limiter';
import { decodeFileChunkFrame } from '@remotebridge/shared';
import { logger } from '../utils/logger';

// ===== 心跳配置 =====
const HEARTBEAT_INTERVAL = 30000;  // 30 秒
const HEARTBEAT_TIMEOUT = 60000;   // 60 秒无响应则关闭

// P1-04: pending resource grants are tracked by requestId in ws/pending-resources
// and removed on every terminal path (ready/error/timeout/disconnect/revoke).

// P0-02: 二进制帧并发上限 — 防止慢速 HTTP consumer 下 Promise 无界堆积。
// 具体限流逻辑见 binary-frame-limiter.ts。
const binaryFrameLimiter = new BinaryFrameLimiter();


// ===== 设置 WebSocket 处理 =====
export function setupWebSocket(app: FastifyInstance): void {
  // 跨实例控制面消息：订阅集群总线（单实例模式下为空操作）
  const uninstallClusterRouter = installClusterRouter();
  // 心跳定时器
  const heartbeatTimer = setInterval(() => {
    const now = Date.now();

    // 清理没有等到 Host 响应的资源授权，避免 Map 长期保留
    sweepPendingResources(now);
    // 没有新授权时也要清掉过期句柄，避免 Registry 长期保留无人可用的记录
    resourceRegistry.cleanup();

    // 检查所有 Host 连接（超时只 close，由 close 事件统一清理房间，避免重复/竞态删除）
    forEachHost((hostId, ws) => {
      const meta = getConnMeta(ws);
      if (meta && now - meta.lastPong > HEARTBEAT_TIMEOUT) {
        app.log.warn(`Host ${hostId} 心跳超时，关闭连接`);
        ws.close(4000, 'Heartbeat timeout');
      } else {
        // 顺带续期归属表，避免长时间在线的 Host 因 TTL 过期被判为未知归属
        void claimHostOwner(hostId);
        sendWSMessage(ws, { type: WSMessageType.PING, timestamp: now });
      }
    });

    // 检查所有 Client 连接
    forEachClient((clientId, ws) => {
      const meta = getConnMeta(ws);
      if (meta && now - meta.lastPong > HEARTBEAT_TIMEOUT) {
        app.log.warn(`Client ${clientId} 心跳超时，关闭连接`);
        ws.close(4000, 'Heartbeat timeout');
      } else {
        sendWSMessage(ws, { type: WSMessageType.PING, timestamp: now });
      }
    });
  }, HEARTBEAT_INTERVAL);

  // WebSocket 端点
  app.get('/ws', { websocket: true }, (socket, req) => {
    // 认证前先分配 IP 连接名额：未认证连接同样会占用 socket/内存
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const ipLease = connectionLimiter.acquire(clientIp);
    if (!ipLease) {
      socket.close(4008, 'Connection limit exceeded');
      return;
    }
    socket.once('close', () => ipLease.release());

    const url = new URL(req.url, `http://${req.headers.host}`);
    const queryToken = url.searchParams.get('token');
    const authHeader = req.headers['authorization'] as string | undefined;
    // SEC: 支持从 Authorization: Bearer <token> 头部读取（推荐，避免 token 出现在 URL/日志），
    // 同时保留 query param 作为向后兼容（旧版桌面端）。
    let token = queryToken;
    if (!token && authHeader) {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader);
      if (match) token = match[1];
    }
    const ticket = url.searchParams.get('ticket');
    const type = url.searchParams.get('type') as 'host' | 'client';
    // 客户端自报版本（Web 端握手时带上，供 Host 端展示）。
    // 严格校验：该值会进入 Host 端界面，只接受短小的版本号字符集，
    // 其余一律视为未上报，避免任意字符串被当作版本展示。
    const rawVer = url.searchParams.get('ver') ?? '';
    const clientVersion = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/.test(rawVer) ? rawVer : undefined;

    if (!type || !['host', 'client'].includes(type)) {
      socket.close(4001, 'Missing or invalid parameters');
      return;
    }

    // 设置连接元数据（两条认证路径均填充到同一 meta 结构）
    let meta: ConnectionMeta;

    if (type === 'client' && ticket) {
      // --- 新路径：一次性 WS 票据（web 客户端，02a-S11）---
      const ticketData = redeemTicket(ticket);
      if (!ticketData) {
        app.log.warn('WebSocket 票据无效或已过期');
        socket.close(4001, 'Invalid or expired ticket');
        return;
      }
      meta = {
        type: 'client',
        id: ticketData.clientId,
        sessionId: ticketData.sessionId,
        hostId: ticketData.hostId,
        lastPong: Date.now(),
        connectedAt: Date.now(),
      };
    } else if (token) {
      // --- 旧路径：直接 JWT（Host 桌面端，旧版 web 客户端过渡期）---
      let payload: TokenPayload;
      try {
        payload = verifyToken(token);
        if (payload.type !== type) throw new Error('Token type mismatch');
        if (payload.type === 'client' && payload.use === 'refresh') throw new Error('Refresh token not allowed');
        // Host token 还需通过轮换版本校验；旧版本只有在宽限窗口内才允许建连
        if (payload.type === 'host') verifyHostTokenActive(token);
      } catch (err) {
        app.log.warn({ err }, 'WebSocket 认证失败');
        socket.close(4001, 'Unauthorized');
        return;
      }
      meta = {
        type,
        id: payload.sub,
        lastPong: Date.now(),
      };
      // 收窄到 client 类型后 sessionId/hostId 必然存在
      if (payload.type === 'client') {
        meta.sessionId = payload.sessionId;
        meta.hostId = payload.hostId;
        meta.connectedAt = Date.now();
      }
    } else {
      socket.close(4001, 'Missing or invalid parameters');
      return;
    }

    // 单 Host 客户端数量上限（Host 自身连接不计入）
    if (meta.type === 'client' && meta.hostId) {
      const hostSlot: ConnectionLease | null = connectionLimiter.acquireHostSlot(meta.hostId);
      if (!hostSlot) {
        socket.close(4008, 'Host client limit exceeded');
        return;
      }
      socket.once('close', () => hostSlot.release());
    }

    // 同一 Host/Client 重连时，先注册新 socket 再关闭旧 socket：
    // 旧 close 事件看到映射已指向新连接会提前返回，不会触发 Host 离线清理。
    const previousSocket = meta.type === 'host'
      ? getHostSocket(meta.id)
      : getClientSocket(meta.id);

    setConnMeta(socket, meta);

    // 注册到房间管理（meta.id = payload.sub 或 ticketData.clientId，两条路径均已填充）
    if (type === 'host') {
      registerHost(meta.id, socket);
      // 记录归属，供其他实例判断该 Host 是否落在本实例；失败只降级为未知归属
      void claimHostOwner(meta.id);
      if (previousSocket && previousSocket !== socket) {
        previousSocket.close(4002, 'Replaced by new connection');
      }
      app.log.info(`Host ${meta.id} 已连接`);

      // Host（重）上线：Host 掉线时 close 事件清空了房间映射，
      // 仍在线的 Client 的映射必须在这里重建，否则它们的 CMD_* 永远 PEER_OFFLINE；
      // 同时广播 HOST_ONLINE，让 Web 端解除"主机离线"状态
      forEachClient((clientId, clientWs) => {
        const clientMeta = getConnMeta(clientWs);
        if (clientMeta?.hostId === meta.id) {
          rebindClientToHost(clientId, meta.id);
          const now = Date.now();
          sendWSMessage(clientWs, {
            type: WSMessageType.HOST_ONLINE,
            payload: { hostId: meta.id, timestamp: now },
            timestamp: now,
          });
          // Host 重连/重启后需要重建在线客户端视图（托盘计数等）：向 Host 补发带 resync 标记的
          // CLIENT_JOINED 快照，Host 端只同步本地状态，不触发「新客户端已连接」通知
          sendWSMessage(socket, {
            type: WSMessageType.CLIENT_JOINED,
            payload: {
              clientId,
              clientLabel: clientMeta.clientLabel ?? '',
              timestamp: now,
              resync: true,
            },
            timestamp: now,
          });
        }
      });
    } else {
      // SM6: 在注册消息处理器之前同步检查会话吊销状态（消除 ~10ms 异步窗口）
      if (!meta.sessionId || isSessionRevoked(meta.sessionId)) {
        app.log.warn(`Client ${meta.id} 会话已吊销，拒绝连接`);
        socket.close(4003, 'Session revoked');
        return;
      }
      registerClient(meta.id, socket, meta.hostId, clientVersion);
      if (previousSocket && previousSocket !== socket) {
        previousSocket.close(4002, 'Replaced by new connection');
      }
      app.log.info(`Client ${meta.id} 已连接`);
      // 异步部分：取 clientLabel 并通知 Host
      validateClientSession(socket, meta, app);
    }

    // 消息处理
    socket.on('message', (data, isBinary) => {
      // 二进制帧：V2 有两种用途：
      // 1. Host → Relay 文件隧道分块（decodeFileChunkFrame）
      // 2. Client → Relay → Host 上传分块（upload chunk binary frame）
      if (isBinary) {
        if (meta.type === 'host') {
          // Host → Relay: 文件隧道帧（带并发上限，防止背压下 Promise 堆积）
          if (binaryFrameLimiter.isOverloaded()) {
            app.log.warn('二进制帧队列已满，关闭 Host 连接以限制内存占用');
            socket.close(4008, 'Binary frame queue overflow');
            return;
          }
          try {
            const decoded = decodeFileChunkFrame(data as Buffer);
            void binaryFrameLimiter.run(() => resolveFileTunnelBinaryFrame(decoded, meta.id))
              .catch((err: unknown) => {
                app.log.error({ err }, '处理文件隧道二进制帧失败');
              });
          } catch (err) {
            app.log.error('解析文件隧道二进制帧失败:', err as any);
          }
        } else {
          // Client → Relay → Host: V2 upload binary chunk forwarding
          // 直接以 binary 帧原样转发给 Host，Host 端 onBinary 处理器解码
          const result = relayBinaryToHost(data as Buffer, meta.id);
          if (!result.ok) {
            notifyUploadRelayFailure(socket, meta, data as Buffer, result.reason, app);
          }
        }
        return;
      }

      // 在 JSON.parse 之前限速，覆盖畸形消息/伪造 type 的洪泛
      if (!checkMessageRate(socket)) {
        logger.warn({ connectionType: meta.type, connectionId: meta.id }, 'WebSocket 消息频率超限，关闭连接');
        socket.close(4008, 'Message rate limit exceeded');
        return;
      }

      try {
        const raw = JSON.parse(data.toString());
        const message = validateMessage(raw, meta.type);
        void handleMessage(socket, message, meta).catch((err: unknown) => app.log.error({ err }, 'handleMessage 未捕获异常'));
      } catch (err) {
        app.log.error({ err }, '解析 WebSocket 消息失败');
        const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : 'INVALID_MESSAGE';
        sendWSMessage(socket, {
          type: WSMessageType.ERROR,
          payload: { code, message: '消息格式无效' },
          timestamp: Date.now(),
        });
      }
    });

    // 连接关闭
    socket.on('close', (code: number, reason: Buffer) => {
      const meta = getConnMeta(socket);
      if (meta) {
        if (meta.type === 'host') {
          if (!unregisterHost(meta.id, socket)) {
            app.log.info(`Host ${meta.id} 旧连接关闭（已被新连接替换）`);
            return;
          }
          app.log.info(`Host ${meta.id} 已断开 (${code}: ${reason})`);
          void releaseHostOwner(meta.id);
          resourceRegistry.invalidateHost(meta.id);
          rejectPendingRequestsForHost(meta.id);
          // 正在经隧道回传的下载立即失败，客户端不必等到空闲超时
          failTransfersByHost(meta.id);
          clearHostClients(meta.id).forEach((clientId) => {
            const clientWs = getClientSocket(clientId);
            if (clientWs) {
              sendWSMessage(clientWs, {
                type: WSMessageType.HOST_OFFLINE,
                payload: { hostId: meta.id, timestamp: Date.now() },
                timestamp: Date.now(),
              });
            }
          });
        } else {
          if (!unregisterClient(meta.id, socket)) {
            app.log.info(`Client ${meta.id} 旧连接关闭（已被新连接替换）`);
            return;
          }
          app.log.info(`Client ${meta.id} 已断开 (${code}: ${reason})`);
          dropPendingResourcesForClient(meta.id);
          resourceRegistry.invalidateClient(meta.id);
          if (meta.sessionId) {
            cancelTransfersBySession(meta.sessionId, 'client_disconnect');
          }
          if (meta.hostId) {
            notifyHost(meta.hostId, WSMessageType.CLIENT_LEFT, {
              clientId: meta.id,
              timestamp: Date.now(),
            });
          }
        }
      }
    });

    // 错误处理
    socket.on('error', (err: Error) => {
      app.log.error({ err }, 'WebSocket 错误');
    });

    // 发送连接成功消息
    sendWSMessage(socket, {
      type: WSMessageType.ACK,
      payload: { message: 'Connected', type },
      timestamp: Date.now(),
    });
  });

  // 优雅关闭：清理定时器并主动断开所有连接（code 1001），
  // 房间状态是纯内存的，干净断开能让 Host/Client 立即触发重连到新实例
  app.addHook('onClose', () => {
    uninstallClusterRouter();
    clearInterval(heartbeatTimer);
    rejectAllPendingRequests();
    forEachHost((_hostId, ws) => ws.close(1001, 'Server shutting down'));
    forEachClient((_clientId, ws) => ws.close(1001, 'Server shutting down'));
    clearAll();
  });
}

// ===== 上传二进制帧转发失败的通知 =====
/**
 * 二进制帧无法转发给 Host 时，把原因回传给 Client。
 *
 * 多实例部署下 Host 可能落在另一实例，此时二进制帧不能跨实例转发（文件字节
 * 不进 Redis）。如果不回传原因，客户端会一直等到上传超时；这里发一条
 * RESP_UPLOAD_ERROR，让前端立即停止并把传输标为失败。
 */
function notifyUploadRelayFailure(
  socket: WebSocket,
  meta: ConnectionMeta,
  frame: Buffer,
  reason: 'no-session' | 'host-offline' | 'backpressure',
  app: FastifyInstance,
): void {
  // backpressure 已由 relayBinaryToHost 关闭连接（4009），无需再发消息
  if (reason === 'backpressure') return;

  let uploadId = '';
  try {
    uploadId = decodeUploadChunkFrame(frame).transferId;
  } catch {
    // 帧本身无法解析时仍尝试通知，只是缺少 uploadId
  }

  const message = reason === 'no-session'
    ? '会话已失效，上传已中断'
    : '目标主机不在当前实例上，上传已中断（多实例部署需要粘性路由）';
  app.log.warn(
    { clientId: meta.id, uploadId, reason },
    '上传二进制帧无法转发给 Host，已通知 Client 中断',
  );
  sendWSMessage(socket, {
    type: WSMessageType.RESP_UPLOAD_ERROR,
    payload: {
      uploadId,
      code: reason === 'no-session' ? 'SESSION_INVALID' : 'HOST_UNAVAILABLE',
      message,
      clientId: meta.id,
      sessionId: meta.sessionId,
    },
    timestamp: Date.now(),
  });
}

/**
 * 校验会话归属：Host 只能读写自己名下、且属于目标 Client 的有效会话。
 * 用于 Host 发起的 MSG_TEXT 落库与 RESP_UPLOAD_ACK 文件历史落库，
 * 防止恶意 Host 伪造 sessionId 向其他租户的会话注入历史消息。
 */
async function findOwnedSession(
  sessionId: string,
  hostId: string,
  clientId?: string,
): Promise<{ id: string; hostId: string; clientId: string } | undefined> {
  if (!sessionId) return undefined;
  const rows = await db
    .select({
      id: sessions.id,
      hostId: sessions.hostId,
      clientId: sessions.clientId,
      revokedAt: sessions.revokedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const row = rows[0];
  if (!row || row.revokedAt || row.hostId !== hostId) return undefined;
  if (clientId && row.clientId !== clientId) return undefined;
  return { id: row.id, hostId: row.hostId, clientId: row.clientId };
}

// ===== 客户端会话校验（吊销检查 + clientLabel 加载） =====
async function validateClientSession(
  socket: WebSocket,
  meta: ConnectionMeta,
  app: FastifyInstance,
): Promise<void> {
  try {
    if (!meta.sessionId) {
      socket.close(4003, 'Missing session');
      return;
    }

    const rows = await db.select()
      .from(sessions)
      .where(eq(sessions.id, meta.sessionId))
      .limit(1);

    if (!rows.length || rows[0].revokedAt) {
      app.log.warn(`Client ${meta.id} 会话已吊销或不存在，拒绝连接`);
      socket.close(4003, 'Session revoked');
      return;
    }

    // 会话必须属于当前 Host 与 Client，防止 ticket/JWT 被跨房间复用
    if (rows[0].hostId !== meta.hostId || rows[0].clientId !== meta.id) {
      app.log.warn(`Client ${meta.id} 会话归属不匹配，拒绝连接`);
      unregisterClient(meta.id, socket);
      socket.close(4003, 'Session mismatch');
      return;
    }

    meta.clientLabel = rows[0].clientLabel || undefined;

    // 校验通过，通知 Host 有新 Client 加入（带标签，供 Host 端展示/登记）
    if (meta.hostId) {
      notifyHost(meta.hostId, WSMessageType.CLIENT_JOINED, {
        clientId: meta.id,
        clientLabel: meta.clientLabel,
        timestamp: Date.now(),
      });
    }
  } catch (err) {
    app.log.error('校验客户端会话失败:', err as any);
    // CQ-H2: 验证失败时关闭 zombie 连接，防止无 sessionId 的客户端长期占用 room
    unregisterClient(meta.id, socket);
    socket.close(4000, '内部错误，请重连');
  }
}

// ===== 消息处理 =====
async function handleMessage(socket: WebSocket, message: WSMessage, meta: ConnectionMeta): Promise<void> {
  switch (message.type) {
    case WSMessageType.PONG: {
      // 更新最后响应时间
      const pongMeta = getConnMeta(socket);
      if (pongMeta) pongMeta.lastPong = Date.now();
      break;
    }

    case WSMessageType.PING:
      // 回显请求 id —— 对端依赖 id 匹配 pending ping 来计算 RTT
      sendWSMessage(socket, {
        id: message.id,
        type: WSMessageType.PONG,
        timestamp: Date.now(),
      } as Partial<WSMessage>);
      break;

    case WSMessageType.RTC_SIGNAL: {
      // 信令只做 session-scoped 转发；目标由连接元数据推导，不进入持久化/中继路径
      handleRtcSignal(socket, meta, message.payload as RtcSignalPayload);
      break;
    }

    case WSMessageType.RTC_STATS: {
      // 端侧连接路径统计：Relay 消费后丢弃，绝不转发给对端
      recordRtcStats(
        meta.type === 'host' ? 'host' : 'client',
        message.payload as RtcStatsPayload,
      );
      break;
    }

    case WSMessageType.MSG_TEXT: {
      // Host 连接的 meta 没有 sessionId（一个 Host 可对应多个会话），
      // 它发消息只带目标 clientId —— sessionId 必须从目标 Client 的连接元数据反查。
      // 不补这个字段的话，Host→Client 的消息会因 sessionId 为空而从不持久化，
      // Web 端拉历史永远看不到主机发来的消息。
      const payload = message.payload as {
        content?: string;
        messageId?: string;
        idempotencyKey?: string;
        clientTimestamp?: number;
        clientId?: string;
      };
      if (meta.type === 'host') {
        // Host 发消息必须指定目标 clientId，且该 Client 必须在线且属于本 Host；
        // sessionId 以目标 Client 连接元数据为准，Host 不能自行指定他人会话。
        const targetClientId = payload.clientId;
        const targetWs = targetClientId ? getClientSocket(targetClientId) : undefined;
        const targetMeta = targetWs ? getConnMeta(targetWs) : undefined;
        if (targetWs) {
          if (!targetMeta || targetMeta.hostId !== meta.id) {
            sendWSMessage(socket, {
              type: WSMessageType.ERROR,
              payload: { code: 'FORBIDDEN', message: '目标客户端不属于当前主机' },
              timestamp: Date.now(),
            });
            return;
          }
          if (message.sessionId && message.sessionId !== targetMeta.sessionId) {
            sendWSMessage(socket, {
              type: WSMessageType.ERROR,
              payload: { code: 'FORBIDDEN', message: '会话与目标客户端不匹配' },
              timestamp: Date.now(),
            });
            return;
          }
          if (targetMeta.sessionId) {
            message.sessionId = targetMeta.sessionId;
          }
        }
      }

      // 消息持久化：先落库再投递（outbox）。主键优先用发送端的原始消息 id
      // （relay 注入的 messageId / 顶层 id）——Web/桌面端本地列表用的是同一个 id，
      // 历史拉取时才能按 id 去重，否则"在线收到 + 历史加载"会出现同一条消息两个 id。
      // 顺序不能反过来：先投递再落库的话，进程在写库前退出就会「对端已收到、
      // 历史里没有」，重连后拉不到这条消息。
      const direction = meta.type === 'host' ? 'host_to_client' : 'client_to_host';
      const sessionId = meta.sessionId || message.sessionId || '';

      if (meta.type === 'host' && sessionId) {
        const owned = await findOwnedSession(sessionId, meta.id, payload.clientId);
        if (!owned) {
          sendWSMessage(socket, {
            type: WSMessageType.ERROR,
            payload: { code: 'FORBIDDEN', message: '无权向该会话发送消息' },
            timestamp: Date.now(),
          });
          return;
        }
      }

      if (sessionId && payload.content) {
        // 每连接限速：认证后的连接可高频灌消息，90 天保留期内表无界增长
        if (!checkMessageWriteRate(socket)) {
          sendWSMessage(socket, {
            type: WSMessageType.ERROR,
            payload: { code: 'RATE_LIMITED', message: '消息发送过于频繁，请稍后再试' },
            timestamp: Date.now(),
          });
          return;
        }

        let record: OutboxRecord;
        try {
          record = insertMessageRecord({
            id: payload.messageId || message.id || randomUUID(),
            sessionId,
            direction,
            content: payload.content,
            type: 'text',
            ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
          });
        } catch (err) {
          // 落库失败不能静默继续投递：那会让对端看到一条永远拉不到的消息
          logger.error({ err }, '消息落库失败，拒绝投递');
          sendWSMessage(socket, {
            type: WSMessageType.ERROR,
            payload: { code: 'MESSAGE_PERSIST_FAILED', message: '消息未能保存，请重试' },
            timestamp: Date.now(),
          });
          return;
        }

        // 发送端据此把本地状态从 queued 改为 accepted，并记下会话序号
        sendWSMessage(socket, {
          type: WSMessageType.MSG_ACCEPTED,
          payload: {
            messageId: record.id,
            seq: record.seq,
            acceptedAt: record.acceptedAt,
          },
          timestamp: Date.now(),
        });

        // 把序号带进 payload，接收端按 seq 排序与去重
        (message.payload as Record<string, unknown>).seq = record.seq;
      }
      // 落库成功后才投递
      relayMessage(socket, message, meta);
      break;
    }

    case WSMessageType.MSG_DELIVERED: {
      // 接收端确认已本地持久化：转发给原发送端作为送达回执。
      // 只做转发，不改库——送达语义属于两端，服务端不记录。
      const delivered = message.payload as {
        messageId?: string;
        deliveredAt?: number;
        clientId?: string;
        sessionId?: string;
      };
      if (!delivered?.messageId) break;

      const receipt = {
        type: WSMessageType.MSG_DELIVERY_RECEIPT,
        payload: {
          messageId: delivered.messageId,
          deliveredAt: delivered.deliveredAt ?? Date.now(),
        },
        timestamp: Date.now(),
      };

      if (meta.type === 'host') {
        // Host 发的送达确认针对 Client 发来的消息 → 回给该 Client
        if (delivered.clientId) {
          sendToClient(delivered.clientId, receipt);
        }
      } else {
        // Client 发的送达确认针对 Host 发来的消息 → 回给该 Client 所属 Host
        const hostId = meta.hostId || getClientHost(meta.id);
        if (hostId) {
          sendToHost(hostId, receipt);
        }
      }
      break;
    }

    case WSMessageType.HOST_DIRS_UPDATED:
      // Host 目录变更通知：广播给该 Host 的所有在线 Client。
      // Host 连接的 meta 只填充 type/id（hostId 字段仅 client 连接才有），
      // 以 meta.type === 'host' + meta.id（= hostId）判断。
      if (meta.type === 'host') {
        broadcastToHostClients(meta.id, {
          type: WSMessageType.HOST_DIRS_UPDATED,
          payload: message.payload,
          timestamp: Date.now(),
        });
      }
      break;

    case WSMessageType.CMD_LIST_DIR:
    case WSMessageType.CMD_LIST_ALLOWED:
    case WSMessageType.CMD_REQUEST_DOWNLOAD:
    case WSMessageType.CMD_REQUEST_PREVIEW:
    case WSMessageType.CMD_UPLOAD_FILE_CHUNK:
    case WSMessageType.UPLOAD_START:
    case WSMessageType.UPLOAD_END:
    case WSMessageType.UPLOAD_CANCEL:
    case WSMessageType.CMD_LIST_UPLOAD_TARGETS:
    case WSMessageType.CMD_UPLOAD_PRECHECK:
    case WSMessageType.CMD_UPLOAD_RESUME:
    case WSMessageType.CMD_P2P_TRANSFER_START:
    case WSMessageType.CMD_P2P_TRANSFER_CANCEL:
    case WSMessageType.CMD_P2P_UPLOAD_STOP:
      // P1-04: Create an opaque resource grant for download/preview requests
      // from clients, so the Host's RESP_*_READY can carry a resourceId.
      if (
        meta.type === 'client' &&
        (message.type === WSMessageType.CMD_REQUEST_DOWNLOAD || message.type === WSMessageType.CMD_REQUEST_PREVIEW)
      ) {
        const req = message.payload as { requestId?: string; filePath?: string };
        const hostId = meta.hostId || getClientHost(meta.id);
        if (req.requestId && req.filePath && hostId && getHostSocket(hostId)) {
          const mode = message.type === WSMessageType.CMD_REQUEST_DOWNLOAD ? 'download' : 'preview';
          const resourceId = resourceRegistry.create(
            req.filePath,
            meta.sessionId || '',
            hostId,
            meta.id,
            mode,
          );
          if (resourceId) {
            trackPendingResource(req.requestId, resourceId, meta.sessionId || '', meta.id);
          } else {
            logger.warn({ clientId: meta.id, sessionId: meta.sessionId }, '资源句柄达到上限，拒绝新授权');
          }
        }
      }
      relayMessage(socket, message, meta);
      break;
    case WSMessageType.CMD_CANCEL_TRANSFER: {
      // P0-02: Relay forwards cancel to Host
      if (meta.type === 'host') {
        // Host-initiated cancel (e.g. user cancelled on desktop) — 只能取消自己的传输
        const payload = message.payload as { transferId?: string; reason?: string };
        if (payload.transferId) {
          const transfer = getFileTransfer(payload.transferId);
          if (transfer?.hostId === meta.id) {
            cancelFileTransfer(payload.transferId, payload.reason as Parameters<typeof cancelFileTransfer>[1]);
          }
        }
      } else {
        // Client-initiated cancel: forward to Host
        relayMessage(socket, message, meta);
      }
      break;
    }

    case WSMessageType.RESP_FILE_CHUNK:
    case WSMessageType.RESP_FILE_ERROR:
      // 文件隧道帧只属于服务端代理，永不中继给 Client
      // （无主帧——传输已超时/被取消——也在 resolve 内静默丢弃）
      resolveFileTunnelMessage(message, meta.id);
      break;

    case WSMessageType.RESP_DIR_LIST:
    case WSMessageType.RESP_DIR_ERROR:
    case WSMessageType.RESP_DOWNLOAD_READY:
    case WSMessageType.RESP_DOWNLOAD_ERROR:
    case WSMessageType.RESP_PREVIEW_READY:
    case WSMessageType.RESP_PREVIEW_ERROR:
    case WSMessageType.RESP_UPLOAD_ACK:
    case WSMessageType.RESP_UPLOAD_ERROR:
    case WSMessageType.RESP_UPLOAD_TARGETS:
    case WSMessageType.RESP_UPLOAD_PRECHECK:
    case WSMessageType.RESP_UPLOAD_PROGRESS:
    case WSMessageType.RESP_UPLOAD_RESUME:
    case WSMessageType.RESP_P2P_TRANSFER_ACCEPTED:
    case WSMessageType.RESP_P2P_TRANSFER_PROGRESS:
    case WSMessageType.RESP_P2P_TRANSFER_ACK:
    case WSMessageType.RESP_P2P_TRANSFER_COMPLETE:
    case WSMessageType.RESP_P2P_TRANSFER_ERROR:
    case WSMessageType.RESP_P2P_UPLOAD_STOPPED:
    case WSMessageType.MSG_NOTIFICATION:
      // 文件上传成功：persist 一条 type:'file' 的消息，否则这次文件发送在
      // P1-04: Inject resourceId into download/preview responses (host → client).
      // The pending grant is removed on every terminal path so it cannot leak.
      if (
        message.type === WSMessageType.RESP_DOWNLOAD_READY ||
        message.type === WSMessageType.RESP_PREVIEW_READY
      ) {
        const p = message.payload as {
          requestId?: string;
          clientId?: string;
          sessionId?: string;
          resourceId?: string;
        };
        if (p.requestId) {
          const pendingGrant = takePendingResource(p.requestId);
          const responseSessionId = p.sessionId || message.sessionId;
          const bindingMatches =
            pendingGrant !== undefined &&
            (p.clientId === undefined || p.clientId === pendingGrant.clientId) &&
            (responseSessionId === undefined || responseSessionId === pendingGrant.sessionId);
          if (pendingGrant && bindingMatches) {
            p.resourceId = pendingGrant.resourceId;
            // Relay 知道发起请求的 Client/Session；不依赖 Host 回显也能正确路由，
            // 同时防止被篡改的 Host 把响应转给其他 Client。
            p.clientId = pendingGrant.clientId;
            p.sessionId = pendingGrant.sessionId;
          } else if (pendingGrant) {
            resourceRegistry.invalidate(pendingGrant.resourceId);
            logger.warn(
              { requestId: p.requestId, clientId: p.clientId, sessionId: responseSessionId },
              '下载/预览响应与待处理资源授权不匹配，已丢弃资源句柄',
            );
          }
        }
      } else if (
        message.type === WSMessageType.RESP_DOWNLOAD_ERROR ||
        message.type === WSMessageType.RESP_PREVIEW_ERROR
      ) {
        const p = message.payload as { requestId?: string; clientId?: string; sessionId?: string };
        if (p.requestId) {
          const pendingGrant = takePendingResource(p.requestId);
          if (pendingGrant) {
            // 请求失败后句柄不可能再被兑换，立即回收而不是等 TTL
            resourceRegistry.invalidate(pendingGrant.resourceId);
            // 错误响应同样需要路由回发起请求的 Client
            p.clientId = pendingGrant.clientId;
            p.sessionId = pendingGrant.sessionId;
          }
        }
      }

      // messages 表里完全没有痕迹——CMD_UPLOAD_FILE_CHUNK 本身只是分块转发
      // （见上面的 case），从未写库；不补这条的话 Web 端跨 session 拉历史、
      // 桌面端重新打开会话都看不到任何文件发送记录。用 uploadId 做主键（同一次
      // 上传的多个分块共享这个 id，天然防止 RESP_UPLOAD_ACK 重复处理时重复插入）。
      if (message.type === WSMessageType.RESP_UPLOAD_ACK) {
        try {
          const uploadPayload = message.payload as { uploadId?: string; fileName?: string; sessionId?: string; clientId?: string };
          const now = Math.floor(Date.now() / 1000);
          const sessionId = message.sessionId || uploadPayload.sessionId || '';
          if (sessionId && uploadPayload.fileName && uploadPayload.uploadId) {
            // 只允许把文件历史写入该 Host 自己名下、且属于目标 Client 的有效会话
            const owned = meta.type === 'host'
              ? await findOwnedSession(sessionId, meta.id, uploadPayload.clientId)
              : undefined;
            if (owned) {
              await db.insert(messages).values({
                id: uploadPayload.uploadId,
                sessionId,
                direction: 'client_to_host',
                content: uploadPayload.fileName,
                type: 'file',
                createdAt: now,
              }).onConflictDoNothing();
            }
          }
        } catch (err) {
          logger.error({ err }, '持久化文件上传消息失败');
        }
      }
      // 先检查是否为服务端（代理）发起的请求 —— 命中则消费，不向 Client 中继
      if (resolvePendingRequest(message, meta.id)) {
        break;
      }
      // 面向 Client 的下载/预览响应：剥离 Host 本机文件服务器 URL（内含单次令牌），
      // 浏览器只能拿 opaque resourceId 经 Relay 代理访问，令牌不再下发到前端。
      if (
        meta.type === 'host' &&
        (message.type === WSMessageType.RESP_DOWNLOAD_READY ||
          message.type === WSMessageType.RESP_PREVIEW_READY)
      ) {
        const p = message.payload as { downloadUrl?: string; previewUrl?: string };
        if (p && typeof p === 'object') {
          delete p.downloadUrl;
          delete p.previewUrl;
        }
      }
      // Host 响应，转发给对应的 Client（必须验证 Client 属于该 Host）
      if (meta.type === 'host') {
        const sessionId = message.sessionId || (message.payload as any)?.sessionId;
        const clientId = (message.payload as any)?.clientId;
        relayToClientFromHost(message, clientId || '', sessionId, meta.id);
      } else {
        // 方向校验已禁止 Client 发送 RESP_*，保留防御性分支
        const sessionId = message.sessionId || (message.payload as any)?.sessionId;
        const clientId = (message.payload as any)?.clientId;
        relayToClient(message, clientId || '', sessionId);
      }
      break;

    default:
      sendWSMessage(socket, {
        type: WSMessageType.ERROR,
        payload: { code: 'UNKNOWN_TYPE', message: `未知消息类型: ${message.type}` },
        timestamp: Date.now(),
      });
  }
}
