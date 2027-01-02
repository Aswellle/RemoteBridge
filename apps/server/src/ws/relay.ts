import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { WSMessage, WSMessageType, RELAY_UPLOAD_BUFFER_LIMIT } from '@remotebridge/shared';
import {
  getHostSocket,
  getClientSocket,
  getClientHost,
  getHostClients,
  forEachClient,
  getConnMeta,
} from './connection-registry';
import { publishClusterDeliver } from '../cluster/cluster-bus';
import { logger } from '../utils/logger';

function normalizeWireMessage(message: Partial<WSMessage>): WSMessage | null {
  if (!message.type) return null;
  return {
    id: message.id ?? randomUUID(),
    type: message.type,
    payload: message.payload ?? {},
    timestamp: message.timestamp ?? Date.now(),
    ...(message.sessionId ? { sessionId: message.sessionId } : {}),
    ...(message.senderId ? { senderId: message.senderId } : {}),
    ...(message.senderType ? { senderType: message.senderType } : {}),
  };
}

// ===== 发送 WS 消息（统一序列化） =====
export function sendWSMessage(ws: WebSocket, message: Partial<WSMessage>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      id: (message as any).id || randomUUID(),
      type: message.type,
      payload: message.payload || {},
      timestamp: message.timestamp || Date.now(),
      sessionId: message.sessionId,
    }));
  }
}
// ===== 中继消息到 Host =====
export function relayToHost(msg: WSMessage, hostId: string, sessionId?: string): boolean {
  const hostWs = getHostSocket(hostId);
  if (hostWs) {
    sendWSMessage(hostWs, msg);
    return true;
  }
  // 多实例：本地没有该 Host 的连接时经集群总线转发到持有连接的实例
  return publishClusterDeliver({
    target: { kind: 'host', hostId },
    ...(sessionId ? { sessionId } : {}),
    message: msg,
  });
}

// ===== 中继二进制帧到 Host（V2 Upload Chunk P1-01） =====
// 上传方向：Client → Relay → Host。Relay 无法向浏览器 WS 施加读背压，
// 当 Host 侧发送缓冲持续堆积时按上限断开 Client，避免 Relay 内存无限增长。
// 上限与客户端的 ACK 窗口共用一个常量：两者相等时窗口一填满就会顶到上限，
// 每一帧都判越界并断开连接（上传必在窗口大小处中断），因此由 shared 统一约束。

/**
 * 二进制帧转发结果。
 *
 * 二进制帧只走本地 socket：多实例部署时 Host 可能落在另一实例，此时不能
 * 静默丢弃（客户端会一直等到超时），必须把原因回传，让上层给客户端一个
 * 明确的 RESP_UPLOAD_ERROR。
 */
export type BinaryRelayResult =
  | { ok: true }
  | { ok: false; reason: 'no-session' | 'host-offline' | 'backpressure' };

export function relayBinaryToHost(buffer: Buffer, clientId: string): BinaryRelayResult {
  const hostId = getClientHost(clientId);
  if (!hostId) return { ok: false, reason: 'no-session' };
  const hostWs = getHostSocket(hostId);
  if (hostWs && hostWs.readyState === WebSocket.OPEN) {
    if (hostWs.bufferedAmount > RELAY_UPLOAD_BUFFER_LIMIT) {
      const clientWs = getClientSocket(clientId);
      clientWs?.close(4009, 'Upload backpressure limit exceeded');
      return { ok: false, reason: 'backpressure' };
    }
    hostWs.send(buffer);
    return { ok: true };
  }
  return { ok: false, reason: 'host-offline' };
}

// ===== 中继消息到 Client =====
export function relayToClient(msg: WSMessage, clientId: string, sessionId?: string): boolean {
  // 优先按 clientId 精确投递
  if (clientId) {
    const clientWs = getClientSocket(clientId);
    if (clientWs) {
      sendWSMessage(clientWs, msg);
      return true;
    }
  }

  // 回退：按 sessionId 查找对应 Client
  if (sessionId) {
    let found = false;
    forEachClient((_id, ws) => {
      const clientMeta = getConnMeta(ws);
      if (clientMeta?.sessionId === sessionId) {
        sendWSMessage(ws, msg);
        found = true;
      }
    });
    if (found) return true;
  }

  // 多实例：本地没有该 Client 的连接时经集群总线转发
  if (clientId) {
    return publishClusterDeliver({
      target: { kind: 'client', clientId },
      ...(sessionId ? { sessionId } : {}),
      message: msg,
    });
  }

  return false;
}

/**
 * Host → Client 投递：除了 clientId/sessionId，还必须验证目标 Client 确实属于
 * 该 Host，防止一个 Host 向其他 Host 的 Client 发送消息或响应。
 */
export function relayToClientFromHost(
  msg: WSMessage,
  clientId: string,
  sessionId: string | undefined,
  hostId: string,
): boolean {
  if (clientId) {
    const clientWs = getClientSocket(clientId);
    const clientMeta = clientWs ? getConnMeta(clientWs) : undefined;
    if (clientWs) {
      if (clientMeta?.hostId === hostId) {
        sendWSMessage(clientWs, msg);
        return true;
      }
      // 本地 socket 属于其他 Host：绝不转发，也不走集群总线
      return false;
    }
    // 多实例：目标 Client 不在本实例时经集群总线转发；接收端会复核 hostId/sessionId
    return publishClusterDeliver({
      target: { kind: 'client', clientId },
      hostId,
      ...(sessionId ? { sessionId } : {}),
      message: msg,
    });
  }

  if (sessionId) {
    let found = false;
    forEachClient((_id, ws) => {
      const clientMeta = getConnMeta(ws);
      if (clientMeta?.sessionId === sessionId && clientMeta.hostId === hostId) {
        sendWSMessage(ws, msg);
        found = true;
      }
    });
    return found;
  }

  return false;
}

// ===== 通用中继：根据发送者类型自动路由 =====
export function relayMessage(
  senderSocket: WebSocket,
  message: WSMessage,
  meta: { type: 'host' | 'client'; id: string; sessionId?: string; hostId?: string }
): void {
  if (meta.type === 'client') {
    // Client -> Host
    // 把路由信息注入 payload：Host 端 handler 只能拿到 payload（拿不到顶层字段），
    // 且必须在 RESP_* 中回显 clientId/sessionId，Relay 才能把响应路由回 Client。
    const hostId = getClientHost(meta.id);
    if (hostId) {
      const enrichedMessage = {
        ...message,
        payload: {
          ...(message.payload as object),
          clientId: meta.id,
          sessionId: meta.sessionId || message.sessionId,
          senderId: meta.id,
          senderType: meta.type,
          // 原始消息 id：两端各自持久化消息时以此做去重键
          messageId: message.id,
        },
        sessionId: meta.sessionId || message.sessionId,
        senderId: meta.id,
        senderType: meta.type,
      };
      if (relayToHost(enrichedMessage as WSMessage, hostId)) return;
    }
  } else {
    // Host -> Client：只允许发给自己 Host 房间内的 Client
    const clientId = (message.payload as any)?.clientId;
    if (clientId) {
      const enrichedMessage = {
        ...message,
        payload: {
          ...(message.payload as object),
          senderId: meta.id,
          senderType: meta.type,
          messageId: message.id,
        },
        senderId: meta.id,
        senderType: meta.type,
      };
      if (relayToClientFromHost(enrichedMessage as WSMessage, clientId, undefined, meta.id)) return;
    }
  }

  // 对方不在线
  sendWSMessage(senderSocket, {
    type: WSMessageType.ERROR,
    payload: { code: 'PEER_OFFLINE', message: '对方不在线' },
    timestamp: Date.now(),
  });
}

// ===== 通知 Host =====
export function notifyHost(hostId: string, type: WSMessageType, payload: unknown): void {
  const hostWs = getHostSocket(hostId);
  if (hostWs) {
    sendWSMessage(hostWs, {
      type,
      payload,
      timestamp: Date.now(),
    });
    return;
  }
  const message = normalizeWireMessage({ type, payload, timestamp: Date.now() });
  if (message) {
    publishClusterDeliver({ target: { kind: 'host', hostId }, message });
  }
}

// ===== 通知 Client 并断开连接（顺序保证：通知先送达，close 后发送） =====
// 先通过 sendWSMessage（同步发送，不等待 flush）发送通知，
// 再通过 setImmediate 关闭连接 —— 两个帧在同一个事件循环 tick 进入底层 TCP 缓冲，
// 内核保证顺序到达。
export function notifyAndDisconnectClient(
  clientId: string,
  type: WSMessageType,
  payload: unknown,
  code: number = 4003,
  reason: string = 'Session revoked',
  expectedSessionId?: string,
): boolean {
  const clientWs = getClientSocket(clientId);
  if (!clientWs) { logger.error({ clientId }, 'notifyAndDisconnectClient: client not in rooms'); return false; }
  if (clientWs.readyState !== WebSocket.OPEN) { logger.error({ clientId, readyState: clientWs.readyState }, 'notifyAndDisconnectClient: client socket not open'); return false; }

  // 同一 clientId 可能已经用新会话重新连上：只断开被吊销的那个会话的连接，
  // 不能把新会话的连接踢下线。
  const expectedSession = expectedSessionId ?? (payload as { sessionId?: string } | undefined)?.sessionId;
  if (expectedSession) {
    const meta = getConnMeta(clientWs);
    if (meta?.sessionId !== expectedSession) {
      logger.debug({ clientId, expectedSession, actualSession: meta?.sessionId }, 'notifyAndDisconnectClient: socket belongs to another session');
      return false;
    }
  }

  sendWSMessage(clientWs, { type, payload, timestamp: Date.now() });
  logger.debug({ clientId, type }, 'notifyAndDisconnectClient: sent message to client, scheduling close');

  setImmediate(() => {
    try {
      clientWs.close(code, reason);
      logger.debug({ clientId, code }, 'notifyAndDisconnectClient: close sent to client');
    } catch (err) {
      logger.error({ err, clientId }, 'notifyAndDisconnectClient: close failed');
    }
  });

  return true;
}

// ===== 广播消息给 Host 的所有 Client =====
export function broadcastToHostClients(hostId: string, message: Partial<WSMessage>): void {
  getHostClients(hostId).forEach((clientId) => {
    const clientWs = getClientSocket(clientId);
    if (clientWs && clientWs.readyState === WebSocket.OPEN) {
      sendWSMessage(clientWs, message);
    }
  });
}

// ===== 发送消息给特定 Client =====
export function sendToClient(clientId: string, message: Partial<WSMessage>): boolean {
  const clientWs = getClientSocket(clientId);
  if (clientWs && clientWs.readyState === WebSocket.OPEN) {
    sendWSMessage(clientWs, message);
    return true;
  }
  const wire = normalizeWireMessage(message);
  if (!wire) return false;
  return publishClusterDeliver({ target: { kind: 'client', clientId }, message: wire });
}

// ===== 发送消息给特定 Host =====
export function sendToHost(hostId: string, message: Partial<WSMessage>): boolean {
  const hostWs = getHostSocket(hostId);
  if (hostWs && hostWs.readyState === WebSocket.OPEN) {
    sendWSMessage(hostWs, message);
    return true;
  }
  const wire = normalizeWireMessage(message);
  if (!wire) return false;
  return publishClusterDeliver({ target: { kind: 'host', hostId }, message: wire });
}
