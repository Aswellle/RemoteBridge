/**
 * 将 PeerManager 接入现有 RelayClient 控制通道。
 *
 * 仅在 RTC feature flag 打开时初始化；原生模块加载失败不会影响 Host 启动，
 * 文件传输继续走 Legacy WSS。所有信令都通过现有 RTC_SIGNAL 消息收发。
 */
import {
  WSMessageType,
  type CmdP2pTransferCancelPayload,
  type CmdP2pTransferStartPayload,
  type CmdP2pUploadStopPayload,
  type RtcSignalPayload,
  type SessionRevokedPayload,
} from '@remotebridge/shared';
import { config } from '../config/store';
import { getRelayClient } from '../ws-client/client';
import log from '../logger';
import { openAuthorizedDownload } from '../transfer/open-download';
import {
  consumeP2pDownloadAuthorization,
  setP2pDownloadAuthorizationEnabled,
} from '../transfer/p2p-download-auth';
import {
  beginUploadTransfer,
  cancelUploadTransfer,
  pauseUploadTransfer,
  processUploadChunkData,
} from '../ws-client/handlers';
import { getRtcIceConfig } from './ice-config';
import { PeerManager, createNativePeerConnection } from './peer-manager';
import { P2pTransferManager } from './p2p-transfer';

let manager: PeerManager | null = null;
let p2pManager: P2pTransferManager | null = null;

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** 每次创建/替换 RelayClient 后调用；重复调用会先清理旧 manager。 */
export function setupPeerManager(): void {
  manager?.dispose('relay client replaced');
  manager = null;
  p2pManager?.dispose('relay client replaced');
  p2pManager = null;
  // 先撤销旧句柄签发；只有本次初始化成功才重新开启
  setP2pDownloadAuthorizationEnabled(false);

  if (!config.getRtcEnabled()) {
    return;
  }

  const client = getRelayClient();
  if (!client) return;

  try {
    const iceConfig = getRtcIceConfig();
    const p2p = new P2pTransferManager({
      sendControl: (message) => client.send(message),
      openDownload: openAuthorizedDownload,
      consumeDownloadHandle: consumeP2pDownloadAuthorization,
      beginUpload: beginUploadTransfer,
      processUploadChunk: processUploadChunkData,
      cancelUpload: cancelUploadTransfer,
      pauseUpload: pauseUploadTransfer,
      logger: log,
    });
    p2pManager = p2p;

    const current = new PeerManager({
      createPeerConnection: createNativePeerConnection,
      sendSignal: (payload: RtcSignalPayload) =>
        client.send({
          type: WSMessageType.RTC_SIGNAL,
          payload,
          sessionId: payload.sessionId,
        }),
      iceConfig,
      maxPeers: positiveInt(process.env.RB_MAX_RTC_PEERS, 16),
      logger: log,
      onDataChannel: (sessionId, dc) => p2p.attachChannel(sessionId, dc),
    });

    client.on(WSMessageType.RTC_SIGNAL, (payload: RtcSignalPayload) => {
      current.handleSignal(payload);
    });
    client.on(WSMessageType.CMD_P2P_TRANSFER_START, (payload: CmdP2pTransferStartPayload) => {
      p2p.handleStart(payload);
    });
    client.on(WSMessageType.CMD_P2P_TRANSFER_CANCEL, (payload: CmdP2pTransferCancelPayload) => {
      p2p.handleCancel(payload);
    });
    client.on(WSMessageType.CMD_P2P_UPLOAD_STOP, (payload: CmdP2pUploadStopPayload) => {
      p2p.handleStop(payload);
    });
    client.on(WSMessageType.SESSION_REVOKED, (payload: SessionRevokedPayload) => {
      current.closePeer(payload.sessionId, 'session revoked');
      p2p.detachChannel(payload.sessionId, 'session revoked');
    });
    client.onConnectionClose(() => {
      current.closeAll('control connection closed');
      p2p.dispose('control connection closed');
    });

    manager = current;
    setP2pDownloadAuthorizationEnabled(true);
    log.info('RTC PeerManager 已启用', {
      iceServers: iceConfig.iceServers.length,
      iceTransportPolicy: iceConfig.iceTransportPolicy,
      maxPeers: positiveInt(process.env.RB_MAX_RTC_PEERS, 16),
    });
  } catch (err) {
    // 原生模块缺失/加载失败时安静回退：Legacy WSS 不受影响
    log.error('RTC PeerManager 初始化失败，继续使用 Legacy WSS:', err);
    manager = null;
  }
}

export function getPeerManager(): PeerManager | null {
  return manager;
}

export function shutdownPeerManager(reason = 'shutdown'): void {
  manager?.dispose(reason);
  manager = null;
  p2pManager?.dispose(reason);
  p2pManager = null;
  setP2pDownloadAuthorizationEnabled(false);
}
