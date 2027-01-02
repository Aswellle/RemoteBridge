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
import { recordDesktopTelemetry } from '../diagnostics';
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
import { isIceConfigUsable, type RtcIceConfig } from './ice-config';
import {
  isHostP2pEnabled,
  resolveHostIceConfig,
  startHostIceRefresh,
  stopHostIceRefresh,
} from './ice-config-client';
import {
  createHostIdentitySigner,
  generateHostIdentityKey,
  type HostIdentitySigner,
} from './host-identity';
import { PeerManager, createNativePeerConnection } from './peer-manager';
import { P2pTransferManager } from './p2p-transfer';

let manager: PeerManager | null = null;
let p2pManager: P2pTransferManager | null = null;
let setupGeneration = 0;
/** setupPeerManager 每次重建时先撤销上一次注册的追加消息监听器 */
let listenerDisposers: Array<() => void> = [];

function disposePeerListeners(): void {
  for (const dispose of listenerDisposers) {
    try { dispose(); } catch { /* ignore */ }
  }
  listenerDisposers = [];
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** 读取或首次生成 Host 设备身份密钥（私钥经 safeStorage 加密存储）。 */
function resolveHostIdentitySigner(): HostIdentitySigner | null {
  try {
    let privateKeyPem = config.getHostIdentityPrivateKey();
    let publicKeySpkiBase64Url = config.getHostIdentityPublicKey();
    if (!privateKeyPem || !publicKeySpkiBase64Url) {
      const generated = generateHostIdentityKey();
      privateKeyPem = generated.privateKeyPem;
      publicKeySpkiBase64Url = generated.publicKeySpkiBase64Url;
      config.setHostIdentityPrivateKey(privateKeyPem);
      config.setHostIdentityPublicKey(publicKeySpkiBase64Url);
      log.info('已生成 Host 设备身份密钥');
    }
    return createHostIdentitySigner({ privateKeyPem, publicKeySpkiBase64Url });
  } catch (err) {
    log.warn('Host 设备身份密钥不可用，answer 将不包含指纹签名', err);
    return null;
  }
}

/** 每次创建/替换 RelayClient 后调用；重复调用会先清理旧 manager。 */
export function setupPeerManager(): void {
  disposePeerListeners();
  manager?.dispose('relay client replaced');
  manager = null;
  p2pManager?.dispose('relay client replaced');
  p2pManager = null;
  stopHostIceRefresh();
  // 先撤销旧句柄签发；只有本次初始化成功才重新开启
  setP2pDownloadAuthorizationEnabled(false);

  if (!config.getRtcEnabled()) {
    return;
  }

  void initializePeerManager(++setupGeneration);
}

async function initializePeerManager(generation: number): Promise<void> {
  const client = getRelayClient();
  if (!client) return;

  try {
    // 优先使用 Server 下发的短时 TURN 凭证；失败时退回本地 STUN-only。
    const iceConfig = await resolveHostIceConfig();
    if (generation !== setupGeneration) return;
    if (!isHostP2pEnabled()) {
      log.info('服务端灰度未启用 P2P，Host 保持 Legacy WSS');
      return;
    }
    if (!isIceConfigUsable(iceConfig)) {
      log.error('ICE 配置不可用（relay-only 但无 TURN），RTC 关闭，继续使用 Legacy WSS');
      return;
    }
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
      hostIdentity: resolveHostIdentitySigner() ?? undefined,
      maxPeers: positiveInt(process.env.RB_MAX_RTC_PEERS, 16),
      logger: log,
      onDataChannel: (sessionId, dc) => {
        p2p.attachChannel(sessionId, dc);
        // 连接建立后上报一次 Host 侧路径/候选统计（Relay 聚合，不转发）
        const timer = setTimeout(() => {
          const diag = current.getDiagnostics(sessionId);
          if (!diag) return;
          const state = current.getPeerState(sessionId);
          // 建连耗时、Peer 代数与连接标识一起上报：Direct 与 TURN 的协商开销
          // 要能比较，关联字段则让一条样本能回溯到具体连接与那一代 Peer。
          const connectionId = client.getConnectionId() ?? undefined;
          // 代数从 0 开始计数：`0` 是有效值，不能用真值判断把它当缺失值丢掉。
          const correlation = {
            sessionId,
            ...(connectionId ? { connectionId } : {}),
            ...(state ? { peerGeneration: state.peerGeneration } : {}),
          };
          const path = diag.path === 'turn' ? 'turn' : diag.path === 'direct' ? 'direct' : 'failed';
          recordDesktopTelemetry({
            path,
            correlation,
            ...(diag.rttMs !== undefined ? { rttMs: diag.rttMs } : {}),
            ...(state?.negotiationMs !== undefined ? { handshakeMs: state.negotiationMs } : {}),
          });
          client.send({
            type: WSMessageType.RTC_STATS,
            payload: {
              version: 1,
              path,
              role: 'host',
              ...correlation,
              selectedLocalType: diag.selectedLocalType,
              selectedRemoteType: diag.selectedRemoteType,
              transportType: diag.transportType,
              ...(diag.rttMs !== undefined ? { rttMs: diag.rttMs } : {}),
              ...(diag.bytesSent !== undefined ? { bytesSent: diag.bytesSent } : {}),
              ...(diag.bytesReceived !== undefined ? { bytesReceived: diag.bytesReceived } : {}),
              ...(state?.negotiationMs !== undefined ? { handshakeMs: state.negotiationMs } : {}),
            },
            sessionId,
          });
        }, 1000);
        timer.unref?.();
      },
    });

    // 使用追加监听器：SESSION_REVOKED 等类型 handlers.ts 已注册主处理器，
    // 直接 client.on 会把上传中止/渲染进程通知覆盖掉。
    listenerDisposers.push(
      client.addMessageListener(WSMessageType.RTC_SIGNAL, (payload: RtcSignalPayload) => {
        current.handleSignal(payload);
      }),
      client.addMessageListener(WSMessageType.CMD_P2P_TRANSFER_START, (payload: CmdP2pTransferStartPayload) => {
        p2p.handleStart(payload);
      }),
      client.addMessageListener(WSMessageType.CMD_P2P_TRANSFER_CANCEL, (payload: CmdP2pTransferCancelPayload) => {
        p2p.handleCancel(payload);
      }),
      client.addMessageListener(WSMessageType.CMD_P2P_UPLOAD_STOP, (payload: CmdP2pUploadStopPayload) => {
        p2p.handleStop(payload);
      }),
      client.addMessageListener(WSMessageType.SESSION_REVOKED, (payload: SessionRevokedPayload) => {
        current.closePeer(payload.sessionId, 'session revoked');
        p2p.detachChannel(payload.sessionId, 'session revoked');
      }),
    );
    // 控制面断开时先保留 P2P 通道：DataChannel 是独立链路，短暂抖动不应
    // 打断正在传输的文件。宽限期结束仍未恢复才清理。
    listenerDisposers.push(
      client.onConnectionClose(() => {
        current.handleControlClosed('control connection closed');
        p2p.handleControlClosed('control connection closed');
      }),
      client.onConnectionOpen(() => {
        current.handleControlOpened();
        p2p.handleControlOpened();
      }),
    );

    manager = current;
    setP2pDownloadAuthorizationEnabled(true);
    // TURN 短时凭证到期前刷新；刷新失败时回到环境变量回退配置。
    startHostIceRefresh((next: RtcIceConfig) => {
      if (generation !== setupGeneration) return;
      current.setIceConfig(next);
      if (!isIceConfigUsable(next)) {
        log.warn('刷新后的 ICE 配置不可用，关闭现有 PeerConnection');
        current.closeAll('ice config unusable');
        return;
      }
      // 凭证轮换后旧 Peer 仍持有过期凭证：主动重建一次，避免下一次重启
      // 或新 offer 用失效凭证协商。
      if (current.size > 0) {
        log.info('ICE 凭证已刷新，重建现有 Peer 以应用新凭证', { peers: current.size });
        current.restartAll('ice config refreshed');
      }
    });
    log.info('RTC PeerManager 已启用', {
      iceServers: iceConfig.iceServers.length,
      turnServers: iceConfig.iceServers.filter((server) => typeof server !== 'string').length,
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
  setupGeneration += 1;
  stopHostIceRefresh();
  manager?.dispose(reason);
  manager = null;
  p2pManager?.dispose(reason);
  p2pManager = null;
  setP2pDownloadAuthorizationEnabled(false);
}
