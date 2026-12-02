/**
 * Web 端 P2P 会话（PeerConnection + P2pTransferClient 单例）
 *
 * 每个 Relay WS 会话最多一条 rb-file-v1 DataChannel；控制消息仍走 WS。
 * 由 useWebSocket 在连接建立/关闭时创建与销毁，下载/上传模块只读取
 * `getWebPeerSession()`，不直接持有 PeerConnection。
 */
import type { RtcSignalPayload, WSMessage } from '@remotebridge/shared';
import { BrowserPeerManager, type BrowserIceConfig, type PeerPath } from './peer-manager';
import { P2pTransferClient, type P2pProgressInfo } from './p2p-transfer';

export interface WebPeerSessionOptions {
  sessionId: string;
  clientId: string;
  sendSignal: (payload: RtcSignalPayload) => void;
  sendControl: (message: Partial<WSMessage>) => boolean;
  iceConfig?: BrowserIceConfig;
  onPathChange?: (path: PeerPath) => void;
  onError?: (err: unknown) => void;
}

type ProgressListener = (info: P2pProgressInfo) => void;

export class WebPeerSession {
  private readonly peer: BrowserPeerManager;
  private readonly client: P2pTransferClient;
  private readonly progressListeners = new Set<ProgressListener>();
  private closed = false;

  constructor(private readonly options: WebPeerSessionOptions) {
    this.peer = new BrowserPeerManager({
      sessionId: options.sessionId,
      clientId: options.clientId,
      sendSignal: options.sendSignal,
      iceConfig: options.iceConfig,
      onPathChange: options.onPathChange,
      onError: options.onError,
    });
    this.client = new P2pTransferClient({
      sessionId: options.sessionId,
      clientId: options.clientId,
      sendControl: options.sendControl,
      getDataChannel: () => this.peer.getDataChannel(),
      onProgress: (info) => {
        for (const listener of this.progressListeners) listener(info);
      },
    });
  }

  /** 发起 offer；不等待通道 open（由使用方按需检查） */
  start(): void {
    void this.peer.connect().catch((err) => this.options.onError?.(err));
  }

  handleSignal(payload: RtcSignalPayload): void {
    void this.peer.handleSignal(payload).catch((err) => this.options.onError?.(err));
  }

  handleControlMessage(message: WSMessage): boolean {
    if (this.closed) return false;
    return this.client.handleControlMessage(message);
  }

  getP2pTransferClient(): P2pTransferClient {
    return this.client;
  }

  getPath(): PeerPath | null {
    return this.peer.getPath();
  }

  isChannelOpen(): boolean {
    const channel = this.peer.getDataChannel();
    return !!channel && channel.readyState === 'open';
  }

  isClosed(): boolean {
    return this.closed;
  }

  onProgress(listener: ProgressListener): () => void {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  close(reason = 'closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.progressListeners.clear();
    void this.peer.close(reason);
  }
}

let current: WebPeerSession | null = null;

export function startWebPeerSession(options: WebPeerSessionOptions): WebPeerSession {
  if (current && !current.isClosed()) {
    current.close('session replaced');
  }
  const session = new WebPeerSession(options);
  current = session;
  session.start();
  return session;
}

export function getWebPeerSession(): WebPeerSession | null {
  return current && !current.isClosed() ? current : null;
}

export function closeWebPeerSession(reason = 'closed'): void {
  current?.close(reason);
  current = null;
}

/** Test-only: clear the singleton between tests. */
export function resetWebPeerSessionForTests(): void {
  current?.close('test reset');
  current = null;
}
