/**
 * Browser PeerManager（M3 Spike 实现）
 *
 * 使用原生 RTCPeerConnection 与 Host 建立 rb-file-v1 reliable ordered
 * DataChannel。信令经现有 RTC_SIGNAL 控制通道收发；本模块不承载文件业务。
 *
 * - 浏览器默认作为 offerer；也接受 Host 发起的 offer；
 * - remote description 生效前到达的 candidate 排队，按序应用；
 * - 所有信令处理串行化，避免 answer 与 candidate 竞态；
 * - selected candidate pair 为 relay 时报告 turn，否则 direct；
 * - restart 使用 RTCPeerConnection.restartIce() + 新 offer。
 */
import { PeerLifecycle, type PeerSessionSnapshot } from '@remotebridge/shared';
import type { RtcSignalPayload } from '@remotebridge/shared';
import {
  generateIdentityChallenge,
  verifyAndPinHostIdentity,
} from './host-identity';

export type PeerPath = 'direct' | 'turn';

export type BrowserCandidateType = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';
export type BrowserTransportType = 'udp' | 'tcp' | 'tls' | 'unknown';

export interface BrowserPeerDiagnostics {
  path: PeerPath | null;
  selectedLocalType: BrowserCandidateType;
  selectedRemoteType: BrowserCandidateType;
  transportType: BrowserTransportType;
  rttMs?: number;
  bytesSent?: number;
  bytesReceived?: number;
  state: string;
}

function normalizeCandidateType(raw: unknown): BrowserCandidateType {
  const value = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay') {
    return value;
  }
  return 'unknown';
}

function normalizeTransportType(raw: unknown): BrowserTransportType {
  const value = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (value === 'udp') return 'udp';
  if (value === 'tcp') return 'tcp';
  if (value === 'tls') return 'tls';
  return 'unknown';
}

export type PeerConnectionFactory = (config: RTCConfiguration) => RTCPeerConnection;

export interface BrowserIceConfig {
  iceServers?: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
}

export interface BrowserPeerManagerOptions {
  sessionId: string;
  clientId?: string;
  /** Host 标识；设置后启用 Host 指纹签名校验与 TOFU 固定（M8） */
  hostId?: string;
  /** 测试注入的存储（默认 localStorage） */
  storage?: Storage;
  sendSignal: (payload: RtcSignalPayload) => void;
  iceConfig?: BrowserIceConfig;
  /**
   * 重新拉取 ICE 配置（TURN 凭证到期、切换区域时使用）。
   * 未提供时凭证过期只能等下次会话，调用方应尽量注入。
   */
  refreshIceConfig?: () => Promise<BrowserIceConfig | null>;
  createPeerConnection?: PeerConnectionFactory;
  dataChannelLabel?: string;
  onDataChannel?: (dc: RTCDataChannel) => void;
  onPathChange?: (path: PeerPath) => void;
  onStateChange?: (state: RTCPeerConnectionState) => void;
  onError?: (err: unknown) => void;
}

const DEFAULT_LABEL = 'rb-file-v1';

function defaultFactory(config: RTCConfiguration): RTCPeerConnection {
  return new RTCPeerConnection(config);
}

/** 等待 ICE gathering 完成（relay-only 用），超时后使用当前 SDP 继续。 */
async function waitForGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    }, timeoutMs);
    const onChange = () => {
      if (pc.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

export class BrowserPeerManager {
  private readonly options: BrowserPeerManagerOptions;
  private readonly label: string;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private remoteDescriptionSet = false;
  private pendingCandidates: Array<RTCIceCandidateInit> = [];
  private queue: Promise<void> = Promise.resolve();
  private path: PeerPath | null = null;
  private closed = false;
  /** 当前 offer 的随机挑战；Host 在 answer 的 hostIdentity 中签名它 */
  private challenge: string | null = null;
  /** 当前 Peer 实例的代数，每次重建递增；旧代 signaling 一律丢弃 */
  private peerGeneration = 0;
  /** 同代内已接受的对端信令序号 */
  private lastSignalSeq = 0;
  /** 本端发出的信令序号，同代内单调递增 */
  private outSignalSeq = 0;
  /** 与 Host 同构的生命周期：状态、失败码、重启次数 */
  private readonly lifecycle: PeerLifecycle;

  constructor(options: BrowserPeerManagerOptions) {
    this.options = options;
    this.label = options.dataChannelLabel ?? DEFAULT_LABEL;
    this.lifecycle = new PeerLifecycle({ sessionId: options.sessionId });
  }

  getDataChannel(): RTCDataChannel | null {
    return this.dc;
  }

  getPath(): PeerPath | null {
    return this.path;
  }

  /** 与 Host 同构的 Peer 生命周期快照 */
  getPeerState(): PeerSessionSnapshot {
    return this.lifecycle.snapshot();
  }

  /**
   * selected candidate pair 诊断：类型、协议、RTT、字节数。
   * 不返回 IP/地址，供运营聚合与 TransferCenter 展示路径。
   */
  async getDiagnostics(): Promise<BrowserPeerDiagnostics> {
    const state = this.pc?.connectionState ?? 'closed';
    if (!this.pc) {
      return {
        path: this.path,
        selectedLocalType: 'unknown',
        selectedRemoteType: 'unknown',
        transportType: 'unknown',
        state,
      };
    }
    try {
      const stats = await this.pc.getStats();
      let pairId: string | undefined;
      const selectedPairs: any[] = [];
      stats.forEach((report: any) => {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          pairId = report.selectedCandidatePairId;
        }
        if (report.type === 'candidate-pair' && report.selected && report.state === 'succeeded') {
          selectedPairs.push(report);
        }
      });
      const pair = pairId ? (stats as any).get(pairId) : selectedPairs[0];
      if (!pair) {
        return {
          path: this.path,
          selectedLocalType: 'unknown',
          selectedRemoteType: 'unknown',
          transportType: 'unknown',
          state,
        };
      }
      const local = pair.localCandidateId ? (stats as any).get(pair.localCandidateId) : undefined;
      const remote = pair.remoteCandidateId ? (stats as any).get(pair.remoteCandidateId) : undefined;
      const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
      const currentRoundTripTime = Number(pair.currentRoundTripTime);
      return {
        path: relay ? 'turn' : 'direct',
        selectedLocalType: normalizeCandidateType(local?.candidateType),
        selectedRemoteType: normalizeCandidateType(remote?.candidateType),
        transportType: normalizeTransportType(local?.protocol ?? pair.protocol),
        ...(Number.isFinite(currentRoundTripTime) && currentRoundTripTime >= 0
          ? { rttMs: Math.round(currentRoundTripTime * 1000) }
          : {}),
        ...(Number.isFinite(pair.bytesSent) ? { bytesSent: Math.max(0, Math.round(pair.bytesSent)) } : {}),
        ...(Number.isFinite(pair.bytesReceived) ? { bytesReceived: Math.max(0, Math.round(pair.bytesReceived)) } : {}),
        state,
      };
    } catch {
      return {
        path: this.path,
        selectedLocalType: 'unknown',
        selectedRemoteType: 'unknown',
        transportType: 'unknown',
        state,
      };
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** 创建 PeerConnection 与 DataChannel，并发送初始 offer。 */
  async connect(): Promise<void> {
    if (this.closed || this.pc) return;
    const pc = (this.options.createPeerConnection ?? defaultFactory)({
      iceServers: this.options.iceConfig?.iceServers ?? [],
      ...(this.options.iceConfig?.iceTransportPolicy
        ? { iceTransportPolicy: this.options.iceConfig.iceTransportPolicy }
        : {}),
    });
    this.pc = pc;
    this.attachPeer(pc);
    this.lifecycle.transition('negotiating');

    // 浏览器创建 DataChannel → 触发 negotiationneeded；显式 createOffer 保证时序可控
    const dc = pc.createDataChannel(this.label, { ordered: true });
    this.lifecycle.setDataChannelState('connecting');
    this.attachChannel(dc);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    // relay-only：先收集完 TURN 候选再发 offer，避免 trickle 阶段泄漏
    // host/prflx 候选导致选中非 relay 路径。all 模式保持 trickle 低延迟。
    if (this.options.iceConfig?.iceTransportPolicy === 'relay') {
      await waitForGathering(pc, 5000);
    }
    this.challenge = generateIdentityChallenge();
    this.sendSignal('offer', {
      description: { type: 'offer', sdp: pc.localDescription?.sdp ?? offer.sdp ?? '' },
      challenge: this.challenge,
    });
  }

  /**
   * 处理一条 RTC_SIGNAL。内部串行执行；返回的 Promise 用于测试/诊断。
   * sessionId 不匹配的信号直接忽略。
   */
  handleSignal(payload: RtcSignalPayload): Promise<void> {
    if (this.closed || payload.sessionId !== this.options.sessionId) {
      return Promise.resolve();
    }
    if (!this.acceptSignal(payload)) return Promise.resolve();
    const run = this.queue.then(() => this.applySignal(payload));
    this.queue = run.catch((err) => {
      this.options.onError?.(err);
    });
    return run;
  }

  /**
   * 丢弃属于旧 Peer 实例或已处理过的信令。
   *
   * generation 高于当前值说明对端已重建 Peer：接受新代并重置序号窗口，
   * 否则旧 candidate 会继续灌进已作废的 PeerConnection。
   */
  private acceptSignal(payload: RtcSignalPayload): boolean {
    const generation = payload.peerGeneration ?? 0;
    if (generation < this.peerGeneration) return false;
    if (generation > this.peerGeneration) {
      this.peerGeneration = generation;
      this.lastSignalSeq = 0;
    }
    const seq = payload.signalSeq ?? 0;
    // 对端已开始编号后，缺省序号的信令只能视为迟到
    if (seq === 0) return this.lastSignalSeq === 0;
    if (seq <= this.lastSignalSeq) return false;
    this.lastSignalSeq = seq;
    return true;
  }

  private nextSignalSeq(): number {
    this.outSignalSeq += 1;
    return this.outSignalSeq;
  }

  async close(reason = 'closed'): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifecycle.transition('closed');
    this.lifecycle.setDataChannelState('closed');
    this.pendingCandidates = [];
    this.remoteDescriptionSet = false;
    try {
      this.dc?.close();
    } catch {
      // ignore
    }
    this.dc = null;
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.pc = null;
    void reason;
  }

  private async applySignal(payload: RtcSignalPayload): Promise<void> {
    if (this.closed) return;
    switch (payload.kind) {
      case 'offer':
        await this.handleOffer(payload);
        break;
      case 'answer':
        await this.handleAnswer(payload);
        break;
      case 'ice-candidate':
        await this.handleCandidate(payload);
        break;
      case 'restart':
        await this.handleRestart(payload);
        break;
      case 'restart-accepted':
        await this.handleRestartAccepted(payload);
        break;
      case 'restart-complete':
      case 'restart-failed':
        this.handleRestartResult(payload);
        break;
      case 'close':
        await this.close('remote close');
        break;
      case 'ice-complete':
        break;
    }
  }

  /**
   * 对端接受重启：用对端给出的代数重新协商。
   *
   * 代数由接受方决定，避免双方各自加 1 导致代际过滤误判；对端未给出
   * nextGeneration 时退回自增。
   */
  private async handleRestartAccepted(payload: RtcSignalPayload): Promise<void> {
    const next = payload.restart?.nextGeneration;
    const generation = next === undefined
      ? this.peerGeneration + 1
      : Math.max(this.peerGeneration + 1, next);
    await this.rebuildPeer(generation);
  }

  private handleRestartResult(payload: RtcSignalPayload): void {
    if (payload.kind === 'restart-complete') {
      const path = payload.restart?.selectedPath;
      if (path) {
        this.path = path;
        this.lifecycle.setPath(path);
      }
      this.lifecycle.transition('connected');
      return;
    }
    const code = payload.restart?.code;
    this.lifecycle.noteFailure(code === 'TURN_UNAVAILABLE' ? 'TURN_UNAVAILABLE' : 'RESTART_FAILED');
    if (payload.restart?.fallbackAllowed !== false) {
      this.options.onError?.(new Error(`重启失败: ${code ?? 'unknown'}`));
    }
  }

  private async handleOffer(payload: RtcSignalPayload): Promise<void> {
    const sdp = payload.description?.sdp;
    if (!sdp) return;

    if (!this.pc) {
      const pc = (this.options.createPeerConnection ?? defaultFactory)({
        iceServers: this.options.iceConfig?.iceServers ?? [],
        ...(this.options.iceConfig?.iceTransportPolicy
          ? { iceTransportPolicy: this.options.iceConfig.iceTransportPolicy }
          : {}),
      });
      this.pc = pc;
      this.attachPeer(pc);
    }

    const pc = this.pc!;
    await pc.setRemoteDescription({ type: 'offer', sdp });
    this.remoteDescriptionSet = true;
    this.lifecycle.transition('checking');
    await this.flushCandidates();

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.sendSignal('answer', {
      description: { type: 'answer', sdp: answer.sdp ?? '' },
    });
  }

  private async handleAnswer(payload: RtcSignalPayload): Promise<void> {
    const sdp = payload.description?.sdp;
    if (!sdp || !this.pc) return;
    // M8：校验 Host 指纹签名并 TOFU 固定；失败则拒绝 answer（P2P 不可用，
    // 文件传输继续留在 Legacy WSS，不影响既有功能）。
    if (this.options.hostId && this.challenge) {
      const check = await verifyAndPinHostIdentity({
        hostId: this.options.hostId,
        sessionId: this.options.sessionId,
        clientId: this.options.clientId,
        challenge: this.challenge,
        sdp,
        proof: payload.hostIdentity,
        storage: this.options.storage,
      });
      if (!check.ok) {
        this.options.onError?.(new Error(`Host 身份校验失败: ${check.reason}`));
        await this.close(`host identity ${check.reason}`);
        return;
      }
    }
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
    this.remoteDescriptionSet = true;
    // 双方描述齐备，进入 ICE 检查阶段（与 Host 侧一致）
    this.lifecycle.transition('checking');
    await this.flushCandidates();
  }

  private async handleCandidate(payload: RtcSignalPayload): Promise<void> {
    const candidate = payload.candidate;
    if (!candidate) return;
    const init: RTCIceCandidateInit = {
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid ?? undefined,
      sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
      usernameFragment: candidate.usernameFragment,
    };
    if (!this.remoteDescriptionSet) {
      this.pendingCandidates.push(init);
      return;
    }
    await this.addCandidate(init);
  }

  private async flushCandidates(): Promise<void> {
    for (const candidate of this.pendingCandidates.splice(0)) {
      await this.addCandidate(candidate);
    }
  }

  private async addCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (!this.pc) return;
    try {
      await this.pc.addIceCandidate(candidate);
    } catch (err) {
      this.options.onError?.(err);
    }
  }

  /**
   * 主动发起重启：先发 restart 请求，等 Host 回 restart-accepted 拿到新代数
   * 后再重建。Host 的 libdatachannel 只能重建 PeerConnection，因此不能像
   * 原生浏览器那样在本端 restartIce() 后自行继续。
   */
  async restart(reason = 'restart requested'): Promise<void> {
    if (this.closed) return;
    this.lifecycle.markRestarting();
    this.sendSignal('restart', {
      restart: { reason, nonce: generateIdentityChallenge() },
    });
  }

  /**
   * 对端请求重启：沿用对端代数，只有对端未携带代数时才自增。
   *
   * 对端（Host）重建 Peer 后会用新一代发 offer，本端若再加 1，双方对同一次
   * 重启的代数值就不一致，后续信令会被对方的代际过滤误判。
   */
  private async handleRestart(payload?: RtcSignalPayload): Promise<void> {
    if (this.closed) return;
    const remote = payload?.peerGeneration;
    const generation = remote === undefined
      ? this.peerGeneration + 1
      : Math.max(this.peerGeneration, remote);
    await this.rebuildPeer(generation);
  }

  private async rebuildPeer(generation: number): Promise<void> {
    this.peerGeneration = generation;
    this.lastSignalSeq = 0;
    this.outSignalSeq = 0;
    this.pendingCandidates = [];
    this.remoteDescriptionSet = false;
    this.path = null;
    this.challenge = null;
    this.lifecycle.adoptGeneration(generation);
    this.lifecycle.setPath(null);
    this.lifecycle.setDataChannelState('none');
    // TURN 凭证是短时的：重建时重新拉一次，避免用过期凭证重新协商
    await this.refreshIceConfigIfNeeded();
    try {
      this.dc?.close();
    } catch {
      // ignore
    }
    this.dc = null;
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.pc = null;
    await this.connect();
  }

  /**
   * 重新拉取 ICE 配置；失败时保留原配置。
   *
   * 凭证过期是预期事件（TTL 默认 10 分钟），重建时若不刷新，新 Peer 会带着
   * 失效凭证去连 TURN，表现为「重启后依然连不上」。
   */
  private async refreshIceConfigIfNeeded(): Promise<void> {
    if (!this.options.refreshIceConfig) return;
    try {
      const next = await this.options.refreshIceConfig();
      if (next) this.options.iceConfig = next;
    } catch (err) {
      this.options.onError?.(err);
    }
  }

  /**
   * 当前区域连不通时切换到下一个区域重试。
   *
   * 只在服务端配置了多个区域时才有意义；切换次数有上限，避免在两个
   * 都不可用的区域之间来回重连。调用方（WebPeerSession）负责决定时机。
   */
  async switchRegion(nextConfig: BrowserIceConfig): Promise<void> {
    this.options.iceConfig = nextConfig;
    this.lifecycle.noteFailure('TURN_REGION_UNAVAILABLE');
    await this.rebuildPeer(this.peerGeneration + 1);
  }

  private attachPeer(pc: RTCPeerConnection): void {
    pc.onicecandidate = (event) => {
      const candidate = event.candidate;
      if (!candidate) return;
      // 已重建 Peer 后旧连接的回调仍可能触发：丢弃其 candidate，
      // 否则会把旧代的地址灌进新一代协商。
      if (this.pc !== pc) return;
      this.sendSignal('ice-candidate', {
        candidate: {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
          usernameFragment: candidate.usernameFragment ?? undefined,
        },
      });
    };

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const state = pc.connectionState;
      this.options.onStateChange?.(state);
      if (state === 'connected') {
        this.lifecycle.transition('connected');
        void this.refreshPath();
      } else if (state === 'disconnected') {
        this.lifecycle.transition('degraded');
      } else if (state === 'failed' || state === 'closed') {
        this.lifecycle.fail('ICE_FAILED');
        void this.close(`peer state ${state}`);
      }
    };


    pc.ondatachannel = (event) => {
      if (this.pc !== pc) return;
      const dc = event.channel;
      if (dc.label !== this.label) {
        try {
          dc.close();
        } catch {
          // ignore
        }
        return;
      }
      this.attachChannel(dc);
    };
  }

  private attachChannel(dc: RTCDataChannel): void {
    this.dc = dc;
    this.lifecycle.setDataChannelState(dc.readyState === 'open' ? 'open' : 'connecting');
    dc.addEventListener?.('open', () => this.lifecycle.setDataChannelState('open'));
    dc.addEventListener?.('close', () => this.lifecycle.setDataChannelState('closed'));
    this.options.onDataChannel?.(dc);
  }

  private async refreshPath(): Promise<void> {
    if (!this.pc || this.closed) return;
    try {
      const path = await getSelectedPath(this.pc);
      if (path && path !== this.path) {
        this.path = path;
        this.lifecycle.setPath(path);
        this.options.onPathChange?.(path);
      }
    } catch (err) {
      this.options.onError?.(err);
    }
  }

  private sendSignal(
    kind: RtcSignalPayload['kind'],
    extra: Partial<RtcSignalPayload> = {},
  ): void {
    if (this.closed) return;
    const payload: RtcSignalPayload = {
      version: 1,
      kind,
      sessionId: this.options.sessionId,
      ...(this.options.clientId ? { clientId: this.options.clientId } : {}),
      signalId: crypto.randomUUID(),
      peerGeneration: this.peerGeneration,
      signalSeq: this.nextSignalSeq(),
      sentAt: Date.now(),
      ...extra,
    };
    try {
      this.options.sendSignal(payload);
    } catch (err) {
      this.options.onError?.(err);
    }
  }
}

/**
 * 从 getStats() 的 selected candidate pair 判断 direct / TURN。
 * 只有 candidateType === 'relay' 才标记 turn；host/srflx/prflx 都属于直连路径。
 */
export async function getSelectedPath(pc: RTCPeerConnection): Promise<PeerPath | null> {
  const stats = await pc.getStats();
  let pairId: string | undefined;
  const selectedPairs: any[] = [];

  stats.forEach((report: any) => {
    if (report.type === 'transport' && report.selectedCandidatePairId) {
      pairId = report.selectedCandidatePairId;
    }
    if (report.type === 'candidate-pair' && report.selected && report.state === 'succeeded') {
      selectedPairs.push(report);
    }
  });

  const pair = pairId
    ? (stats as any).get(pairId)
    : selectedPairs[0];
  if (!pair) return null;

  const local = pair.localCandidateId ? (stats as any).get(pair.localCandidateId) : undefined;
  const remote = pair.remoteCandidateId ? (stats as any).get(pair.remoteCandidateId) : undefined;
  const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
  return relay ? 'turn' : 'direct';
}
