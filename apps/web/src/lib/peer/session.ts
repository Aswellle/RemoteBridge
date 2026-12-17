/**
 * Web 端 P2P 会话（PeerConnection + P2pTransferClient 单例）
 *
 * 每个 Relay WS 会话最多一条 rb-file-v1 DataChannel；控制消息仍走 WS。
 * 由 useWebSocket 在连接建立/关闭时创建与销毁，下载/上传模块只读取
 * `getWebPeerSession()`，不直接持有 PeerConnection。
 */
import type { RtcSignalPayload, RtcStatsPayload, WSMessage } from '@remotebridge/shared';
import { BrowserPeerManager, type BrowserIceConfig, type PeerPath } from './peer-manager';
import { P2pTransferClient, type P2pProgressInfo } from './p2p-transfer';

export interface WebPeerSessionOptions {
  sessionId: string;
  clientId: string;
  /** Host 标识：用于 Host 指纹签名校验与 TOFU 固定（M8） */
  hostId?: string;
  sendSignal: (payload: RtcSignalPayload) => void;
  sendControl: (message: Partial<WSMessage>) => boolean;
  iceConfig?: BrowserIceConfig;
  /** 重建 Peer 前重新拉取 ICE 配置（TURN 凭证到期/切换区域） */
  refreshIceConfig?: () => Promise<BrowserIceConfig | null>;
  /**
   * 当前区域连不通时请求下一个区域的配置；返回 null 表示没有可切换的区域。
   * 由调用方决定「下一个区域」是谁，本模块只负责触发与重建。
   */
  requestRegionFailover?: () => Promise<BrowserIceConfig | null>;
  onPathChange?: (path: PeerPath) => void;
  onError?: (err: unknown) => void;
  /** 连接路径/候选统计上报（Relay 聚合，不转发） */
  reportStats?: (payload: Omit<RtcStatsPayload, 'version' | 'role'>) => void;
}

type ProgressListener = (info: P2pProgressInfo) => void;

/** 单个会话最多切换几次 TURN 区域；再多只会放大失败 */
const MAX_REGION_SWITCH_ATTEMPTS = 1;

export class WebPeerSession {
  private readonly peer: BrowserPeerManager;
  private readonly client: P2pTransferClient;
  private readonly progressListeners = new Set<ProgressListener>();
  private closed = false;
  private lastReportKey = '';
  /** 已尝试的区域切换次数；连接成功后清零，避免在坏区域间来回重连 */
  private regionSwitchAttempts = 0;

  constructor(private readonly options: WebPeerSessionOptions) {
    this.peer = new BrowserPeerManager({
      sessionId: options.sessionId,
      clientId: options.clientId,
      hostId: options.hostId,
      sendSignal: options.sendSignal,
      iceConfig: options.iceConfig,
      refreshIceConfig: options.refreshIceConfig,
      onPathChange: (path) => {
        options.onPathChange?.(path);
        this.reportDiagnostics();
      },
      onStateChange: (state) => {
        if (state === 'connected') {
          this.regionSwitchAttempts = 0;
          this.reportDiagnostics();
        } else if (state === 'failed' && !this.isChannelOpen()) {
          this.reportStats({
            path: 'failed',
            fallbackReason: 'peer connection failed',
          });
          void this.tryRegionFailover();
        }
      },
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

  getSessionId(): string {
    return this.options.sessionId;
  }

  /**
   * PeerConnection 失败后切换到下一个 TURN 区域重试。
   *
   * 只在服务端配置了多个区域时才有意义，且每个会话最多切换一次：
   * 两个区域都不可用时继续重连只会放大负载，此时应回退 Legacy WSS。
   */
  private async tryRegionFailover(): Promise<void> {
    if (this.closed) return;
    if (!this.options.requestRegionFailover) return;
    if (this.regionSwitchAttempts >= MAX_REGION_SWITCH_ATTEMPTS) return;
    this.regionSwitchAttempts += 1;
    try {
      const next = await this.options.requestRegionFailover();
      if (!next || this.closed) return;
      await this.peer.switchRegion(next);
    } catch (err) {
      this.options.onError?.(err);
    }
  }

  /** 发起 offer；不等待通道 open（由使用方按需检查） */
  start(): void {
    void this.peer.connect()
      .then(() => this.watchChannelOpen())
      .catch((err) => this.options.onError?.(err));
  }

  private watchChannelOpen(): void {
    const channel = this.peer.getDataChannel();
    if (!channel) return;
    if (channel.readyState === 'open') {
      this.reportDiagnostics();
      return;
    }
    channel.addEventListener('open', () => this.reportDiagnostics(), { once: true });
  }

  private reportDiagnostics(): void {
    if (this.closed || !this.options.reportStats) return;
    void this.peer.getDiagnostics().then((diag) => {
      if (this.closed) return;
      const path = diag.path === 'turn' ? 'turn' : diag.path === 'direct' ? 'direct' : 'failed';
      // 建连耗时来自生命周期状态机：Direct 与 TURN 的协商开销要能比较，
      // 也是灰度判断「是否退化」的依据。
      const negotiationMs = this.peer.getPeerState().negotiationMs;
      this.reportStats({
        path,
        selectedLocalType: diag.selectedLocalType,
        selectedRemoteType: diag.selectedRemoteType,
        transportType: diag.transportType,
        ...(diag.rttMs !== undefined ? { rttMs: diag.rttMs } : {}),
        ...(diag.bytesSent !== undefined ? { bytesSent: diag.bytesSent } : {}),
        ...(diag.bytesReceived !== undefined ? { bytesReceived: diag.bytesReceived } : {}),
        ...(negotiationMs !== undefined ? { handshakeMs: negotiationMs } : {}),
      });
    }).catch(() => {});
  }

  private reportStats(payload: Omit<RtcStatsPayload, 'version' | 'role'>): void {
    if (this.closed || !this.options.reportStats) return;
    const key = [
      payload.path,
      payload.selectedLocalType ?? '',
      payload.selectedRemoteType ?? '',
      payload.handshakeMs ?? '',
    ].join(':');
    if (key === this.lastReportKey) return;
    this.lastReportKey = key;
    this.options.reportStats(payload);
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
let controlGraceTimer: ReturnType<typeof setTimeout> | null = null;
/** 控制面断开后保留 DataChannel 的宽限期 */
const DEFAULT_CONTROL_GRACE_MS = 15_000;

export function startWebPeerSession(options: WebPeerSessionOptions): WebPeerSession {
  if (current && !current.isClosed()) {
    current.close('session replaced');
  }
  cancelControlGrace();
  const session = new WebPeerSession(options);
  current = session;
  session.start();
  return session;
}

export function getWebPeerSession(): WebPeerSession | null {
  return current && !current.isClosed() ? current : null;
}

export function closeWebPeerSession(reason = 'closed'): void {
  cancelControlGrace();
  current?.close(reason);
  current = null;
}

function cancelControlGrace(): void {
  if (controlGraceTimer !== null) {
    clearTimeout(controlGraceTimer);
    controlGraceTimer = null;
  }
}

/**
 * 控制面断开：先保留已建立的 DataChannel。
 *
 * Relay WS 与 DataChannel 是两条独立链路，控制面抖动时数据面往往仍然可用；
 * 立即关闭会把正在传输的文件打断。宽限期到期仍未恢复才真正关闭。
 */
export function degradeWebPeerSession(
  reason = 'control closed',
  graceMs = DEFAULT_CONTROL_GRACE_MS,
): void {
  if (!current || current.isClosed() || controlGraceTimer !== null) return;
  controlGraceTimer = setTimeout(() => {
    controlGraceTimer = null;
    closeWebPeerSession(reason);
  }, graceMs);
  // Node/测试环境没有 unref 以外的差别；浏览器直接忽略返回值
  (controlGraceTimer as unknown as { unref?: () => void }).unref?.();
}

/** 控制面恢复：取消宽限期，保留现有 PeerConnection 与 DataChannel */
export function resumeWebPeerSession(): void {
  cancelControlGrace();
}

/** Test-only: clear the singleton between tests. */
export function resetWebPeerSessionForTests(): void {
  cancelControlGrace();
  current?.close('test reset');
  current = null;
}
