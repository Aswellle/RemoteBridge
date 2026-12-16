/**
 * 接收并应用来自其他实例的集群消息（M8）。
 *
 * - deliver：把消息投递给本地拥有的 Host/Client socket；client 目标必须与信封
 *   中的 hostId/sessionId 一致，防止错误路由或伪造信封跨会话投递。
 * - session-revoke：在本地关闭该会话的 Client 连接、取消本地传输并通知本地 Host
 *   取消对应传输。
 */
import { WebSocket } from 'ws';
import { WSMessageType } from '@remotebridge/shared';
import { logger } from '../utils/logger';
import {
  CLUSTER_INSTANCE_ID,
  getClusterBus,
  type ClusterEnvelope,
  type ClusterWireMessage,
} from './cluster-bus';
import {
  forEachClient,
  getClientSocket,
  getConnMeta,
  getHostSocket,
} from '../ws/connection-registry';
import { sendWSMessage } from '../ws/relay';
import {
  cancelTransfersBySession,
  getFileTransfer,
  getSessionTransferIds,
} from '../ws/file-tunnel';

export interface ClusterRouterHooks {
  /** 测试注入：覆盖默认的本地 session-revoke 清理 */
  onSessionRevoke?: (sessionId: string) => void;
}

/** 本地执行 session revoke：通知/断开本地 Client，取消本地传输并通知本地 Host。 */
export function applyLocalSessionRevoke(sessionId: string): void {
  const transferIds = getSessionTransferIds(sessionId);
  const hostIds = new Set<string>();
  for (const transferId of transferIds) {
    const hostId = getFileTransfer(transferId)?.hostId;
    if (hostId) hostIds.add(hostId);
  }
  cancelTransfersBySession(sessionId, 'session_revoked');

  for (const hostId of hostIds) {
    const hostWs = getHostSocket(hostId);
    if (!hostWs || hostWs.readyState !== WebSocket.OPEN) continue;
    for (const transferId of transferIds) {
      sendWSMessage(hostWs, {
        type: WSMessageType.CMD_CANCEL_TRANSFER,
        payload: { transferId, reason: 'session_revoked' },
        timestamp: Date.now(),
      });
    }
  }

  forEachClient((clientId, ws) => {
    const meta = getConnMeta(ws);
    if (meta?.sessionId !== sessionId) return;
    sendWSMessage(ws, {
      type: WSMessageType.SESSION_REVOKED,
      payload: { sessionId, reason: 'revoked_by_host', timestamp: Date.now() },
      timestamp: Date.now(),
    });
    setImmediate(() => {
      try {
        ws.close(4003, 'Session revoked');
      } catch {
        // ignore
      }
    });
  });
}

/** 应用一条来自其他实例的信封；返回是否在本地命中并投递。 */
export function applyClusterEnvelope(
  envelope: ClusterEnvelope,
  hooks: ClusterRouterHooks = {},
): boolean {
  if (envelope.kind === 'session-revoke') {
    if (hooks.onSessionRevoke) {
      hooks.onSessionRevoke(envelope.sessionId);
    } else {
      applyLocalSessionRevoke(envelope.sessionId);
    }
    return true;
  }

  const { target, hostId, sessionId, message } = envelope;
  if (target.kind === 'host') {
    const ws = getHostSocket(target.hostId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    sendWSMessage(ws, message);
    return true;
  }

  const ws = getClientSocket(target.clientId);
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  const meta = getConnMeta(ws);
  if (!meta || meta.type !== 'client') return false;
  if (hostId !== undefined && meta.hostId !== hostId) return false;
  if (sessionId !== undefined && meta.sessionId !== sessionId) return false;
  sendWSMessage(ws, message);
  return true;
}

/** 订阅当前集群总线；总线未启用时为空操作。返回取消订阅函数。 */
export function installClusterRouter(hooks: ClusterRouterHooks = {}): () => void {
  const bus = getClusterBus();
  if (!bus.enabled) return () => {};
  return bus.subscribe((wire: ClusterWireMessage) => {
    if (wire.origin === CLUSTER_INSTANCE_ID) return;
    try {
      applyClusterEnvelope(wire.envelope, hooks);
    } catch (err) {
      logger.warn({ err }, '应用集群消息失败');
    }
  });
}
