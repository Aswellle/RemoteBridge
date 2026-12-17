/**
 * Host PeerManager（M3 Spike 实现）
 *
 * 每个 session 懒创建一个 node-datachannel PeerConnection；浏览器发起 offer，
 * Host 设置远端描述后由 libdatachannel 自动生成 answer，并通过现有
 * RTC_SIGNAL 控制通道回传。文件数据不经过本模块之外的业务路径。
 *
 * - 只接受 rb-file-v1 标签的 DataChannel；
 * - 远端描述生效前到达的 candidate 先排队；
 * - 记录 selected candidate pair，relay 类型标记为 turn，其余标记为 direct；
 * - failed/closed 立即清理；disconnected 等待宽限期后清理；
 * - session revoke / 控制连接断开时关闭对应 peer；
 * - restart 语义：关闭旧 peer，等待对端新的 offer（libdatachannel 不支持 ICE restart）。
 */
import { randomUUID } from 'node:crypto';
import { PeerLifecycle, type PeerFailureCode, type PeerSessionSnapshot } from '@remotebridge/shared';
import type { RtcSignalPayload } from '@remotebridge/shared';
import type { NativeIceServer, RtcIceConfig } from './ice-config';
import { extractSdpFingerprint, type HostIdentitySigner } from './host-identity';

export interface NativeDataChannel {
  getLabel(): string;
  isOpen(): boolean;
  bufferedAmount(): number;
  maxMessageSize(): number;
  close(): void;
  sendMessageBinary(data: Uint8Array): boolean;
  onClosed(cb: () => void): void;
  onError(cb: (err: string) => void): void;
  onMessage(cb: (msg: string | ArrayBuffer | Uint8Array) => void): void;
  onBufferedAmountLow(cb: () => void): void;
  setBufferedAmountLowThreshold(value: number): void;
}

export interface NativeSelectedCandidate {
  type: string;
  transportType?: string;
}

export interface NativeSelectedPair {
  local: NativeSelectedCandidate;
  remote: NativeSelectedCandidate;
}

export interface NativePeerConnection {
  close(): void;
  setRemoteDescription(sdp: string, type: 'offer' | 'answer'): void;
  addRemoteCandidate(candidate: string, mid: string): void;
  createDataChannel(label: string, config?: { ordered?: boolean; protocol?: string }): NativeDataChannel;
  localDescription(): { sdp: string; type: string } | null;
  state(): string;
  iceState(): string;
  gatheringState(): string;
  onLocalDescription(cb: (sdp: string, type: string) => void): void;
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  onIceStateChange(cb: (state: string) => void): void;
  onDataChannel(cb: (dc: NativeDataChannel) => void): void;
  getSelectedCandidatePair(): NativeSelectedPair | null;
  rtt?(): number;
  bytesSent?(): number;
  bytesReceived?(): number;
}

export interface NativePeerConfig {
  iceServers: NativeIceServer[];
  iceTransportPolicy: 'all' | 'relay';
}

export type NativePeerFactory = (name: string, config: NativePeerConfig) => NativePeerConnection;

export type PeerPath = 'direct' | 'turn';

export type RtcCandidateKind = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';
export type RtcTransportKind = 'udp' | 'tcp' | 'tls' | 'unknown';

export interface PeerDiagnostics {
  sessionId: string;
  path: PeerPath | null;
  selectedLocalType: RtcCandidateKind;
  selectedRemoteType: RtcCandidateKind;
  transportType: RtcTransportKind;
  rttMs?: number;
  bytesSent?: number;
  bytesReceived?: number;
  state: string;
}

function normalizeCandidateType(raw: string | undefined): RtcCandidateKind {
  const value = (raw ?? '').toLowerCase();
  if (value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay') {
    return value;
  }
  return 'unknown';
}

function normalizeTransportType(raw: string | undefined): RtcTransportKind {
  const value = (raw ?? '').toLowerCase();
  if (value === 'udp') return 'udp';
  if (value === 'tcp') return 'tcp';
  if (value === 'tls') return 'tls';
  return 'unknown';
}

function safeState(pc: NativePeerConnection): string {
  try {
    return pc.state();
  } catch {
    return 'unknown';
  }
}

/**
 * 判断一条信令是否属于当前 Peer 实例。
 *
 * 规则与浏览器端一致：generation 小于当前值的是旧 Peer 的迟到信令，直接丢弃；
 * 同 generation 内序号不大于已接受值的视为重复/乱序。缺少字段的旧客户端按
 * generation 0 / seq 0 处理，保持与不重启的旧行为等价。
 */
function acceptSignal(entry: PeerEntry, payload: RtcSignalPayload): boolean {
  const generation = payload.peerGeneration ?? 0;
  if (generation < entry.peerGeneration) return false;
  const seq = payload.signalSeq ?? 0;
  if (generation === entry.peerGeneration) {
    // 对端已开始编号后，缺省序号的信令只能视为迟到：序号窗口已经推进，
    // 再接受会把旧 candidate/answer 混进当前协商。
    if (seq === 0) return entry.lastSignalSeq === 0;
    if (seq <= entry.lastSignalSeq) return false;
    entry.lastSignalSeq = seq;
  }
  return true;
}

function nextSignalSeq(entry: PeerEntry): number {
  entry.outSignalSeq += 1;
  return entry.outSignalSeq;
}

export interface PeerManagerOptions {
  createPeerConnection: NativePeerFactory;
  /** 通过 ControlChannel 发送 RTC_SIGNAL；返回 false 表示控制连接不可用 */
  sendSignal: (payload: RtcSignalPayload) => boolean;
  iceConfig: RtcIceConfig;
  maxPeers?: number;
  dataChannelLabel?: string;
  disconnectedGraceMs?: number;
  /**
   * 控制面断开后保留已建立 Peer 的宽限期。控制通道短暂抖动时 DataChannel
   * 往往仍然可用，立即关闭会把正在传输的文件打断。
   */
  controlGraceMs?: number;
  /** Host 设备身份签名器：在 answer 中附带 DTLS 指纹签名（M8 TOFU） */
  hostIdentity?: HostIdentitySigner;
  onDataChannel?: (sessionId: string, dc: NativeDataChannel) => void;
  onPathChange?: (sessionId: string, path: PeerPath) => void;
  logger?: {
    debug?: (...args: unknown[]) => void;
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}

interface PeerEntry {
  sessionId: string;
  clientId?: string;
  pc: NativePeerConnection;
  dc: NativeDataChannel | null;
  remoteSet: boolean;
  pendingCandidates: Array<{ candidate: string; mid: string }>;
  /** offer 中 Browser 发来的随机挑战，用于签名 answer 指纹 */
  challenge?: string;
  /** 当前 Peer 实例的代数，与 offer 对齐；迟到的旧代 signaling 一律丢弃 */
  peerGeneration: number;
  /** 已接受的对端信令序号；小于等于它的信令视为重复/乱序 */
  lastSignalSeq: number;
  /** 本端发出的信令序号，同一 generation 内单调递增 */
  outSignalSeq: number;
  /** 与浏览器一致的 Peer 生命周期（状态、失败码、重启次数） */
  lifecycle: PeerLifecycle;
  path: PeerPath | null;
  disconnectTimer: NodeJS.Timeout | null;
}

const DEFAULT_MAX_PEERS = 16;
const DEFAULT_DISCONNECT_GRACE_MS = 10_000;
const DEFAULT_CONTROL_GRACE_MS = 15_000;
const DATA_CHANNEL_LABEL = 'rb-file-v1';

let cachedNativeModule: any = null;

/** 懒加载原生模块：RTC 关闭时完全不加载，避免默认路径引入 native 依赖风险 */
export function loadNodeDatachannel(): any {
  if (!cachedNativeModule) {
    // electron-vite 将 main 输出为 CJS，node-datachannel 在外部依赖列表中
    cachedNativeModule = require('node-datachannel');
  }
  return cachedNativeModule;
}

export function createNativePeerConnection(name: string, config: NativePeerConfig): NativePeerConnection {
  const ndc = loadNodeDatachannel();
  return new ndc.PeerConnection(name, config);
}

export class PeerManager {
  private readonly peers = new Map<string, PeerEntry>();
  private readonly options: PeerManagerOptions;
  private readonly maxPeers: number;
  private readonly dataChannelLabel: string;
  private readonly disconnectedGraceMs: number;
  private readonly controlGraceMs: number;
  /** 控制面断开后关闭剩余 Peer 的定时器；重连成功会取消 */
  private controlGraceTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(options: PeerManagerOptions) {
    this.options = options;
    this.maxPeers = options.maxPeers ?? DEFAULT_MAX_PEERS;
    this.dataChannelLabel = options.dataChannelLabel ?? DATA_CHANNEL_LABEL;
    this.disconnectedGraceMs = options.disconnectedGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;
    this.controlGraceMs = options.controlGraceMs ?? DEFAULT_CONTROL_GRACE_MS;
  }

  handleSignal(payload: RtcSignalPayload): void {
    if (this.disposed) return;
    switch (payload.kind) {
      case 'offer':
        this.handleOffer(payload);
        break;
      case 'answer':
        this.handleAnswer(payload);
        break;
      case 'ice-candidate':
        this.handleCandidate(payload);
        break;
      case 'close':
        this.closePeer(payload.sessionId, 'remote close');
        break;
      case 'restart':
        this.handleRestartRequest(payload);
        break;
      case 'restart-accepted':
      case 'restart-complete':
      case 'restart-failed':
        // Host 是应答方：浏览器发起重启并负责收尾，这里只记录结果
        this.options.logger?.debug?.('收到重启协商消息', {
          sessionId: payload.sessionId,
          kind: payload.kind,
          restart: payload.restart,
        });
        break;
      case 'ice-complete':
        break;
    }
  }

  /**
   * 处理浏览器的重启请求。
   *
   * libdatachannel 不支持 ICE restart，只能重建 PeerConnection。为了不让
   * 浏览器靠推断猜本端是否已重建，这里显式回应 restart-accepted 并给出
   * 新代数：浏览器随后用该代数发新 offer，旧代的迟到信令按代际被丢弃。
   */
  private handleRestartRequest(payload: RtcSignalPayload): void {
    const sessionId = payload.sessionId;
    const entry = this.peers.get(sessionId);
    if (!entry) {
      // 没有现存 Peer：请求本端重建也无从谈起，让对端直接重新 offer
      this.sendSignal({
        version: 1,
        kind: 'restart-failed',
        sessionId,
        clientId: payload.clientId,
        signalId: randomUUID(),
        peerGeneration: payload.peerGeneration ?? 0,
        signalSeq: 0,
        restart: { code: 'RESTART_FAILED', retryAfterMs: 1000, fallbackAllowed: true },
        sentAt: Date.now(),
      });
      return;
    }

    // 应答仍用当前代数（对端才能接受），新代数放在 restart.nextGeneration
    const currentGeneration = entry.peerGeneration;
    const nextGeneration = entry.lifecycle.beginRestart();
    this.sendSignal({
      version: 1,
      kind: 'restart-accepted',
      sessionId,
      clientId: payload.clientId,
      signalId: randomUUID(),
      peerGeneration: currentGeneration,
      signalSeq: nextSignalSeq(entry),
      restart: { nextGeneration },
      sentAt: Date.now(),
    });
    // 关闭旧 Peer，等待浏览器用 nextGeneration 重新 offer
    this.closePeer(sessionId, 'restart accepted');
  }

  get size(): number {
    return this.peers.size;
  }

  hasPeer(sessionId: string): boolean {
    return this.peers.has(sessionId);
  }

  getPath(sessionId: string): PeerPath | null {
    return this.peers.get(sessionId)?.path ?? null;
  }

  getSelectedPair(sessionId: string): NativeSelectedPair | null {
    const entry = this.peers.get(sessionId);
    if (!entry) return null;
    try {
      return entry.pc.getSelectedCandidatePair();
    } catch {
      return null;
    }
  }

  /** 运行中刷新 ICE 配置（Server 下发的短时 TURN 凭证到期前更新）。 */
  setIceConfig(config: RtcIceConfig): void {
    this.options.iceConfig = config;
  }

  /**
   * 连接路径诊断：selected candidate 类型、传输协议、RTT 与字节数。
   * 不返回 address/port/candidate 文本，避免把 IP 写入运营指标。
   */
  getDiagnostics(sessionId: string): PeerDiagnostics | null {
    const entry = this.peers.get(sessionId);
    if (!entry) return null;
    const pair = this.getSelectedPair(sessionId);
    let rttMs: number | undefined;
    let bytesSent: number | undefined;
    let bytesReceived: number | undefined;
    try {
      rttMs = entry.pc.rtt?.();
      bytesSent = entry.pc.bytesSent?.();
      bytesReceived = entry.pc.bytesReceived?.();
    } catch {
      // 原生统计不可用时保持 undefined
    }
    return {
      sessionId,
      path: entry.path,
      selectedLocalType: normalizeCandidateType(pair?.local.type),
      selectedRemoteType: normalizeCandidateType(pair?.remote.type),
      transportType: normalizeTransportType(pair?.local.transportType),
      ...(rttMs !== undefined && Number.isFinite(rttMs) ? { rttMs: Math.max(0, Math.round(rttMs)) } : {}),
      ...(bytesSent !== undefined && Number.isFinite(bytesSent) ? { bytesSent: Math.max(0, Math.round(bytesSent)) } : {}),
      ...(bytesReceived !== undefined && Number.isFinite(bytesReceived) ? { bytesReceived: Math.max(0, Math.round(bytesReceived)) } : {}),
      state: safeState(entry.pc),
    };
  }

  getDataChannel(sessionId: string): NativeDataChannel | null {
    return this.peers.get(sessionId)?.dc ?? null;
  }

  /** 与浏览器同构的 Peer 生命周期快照；Peer 不存在时返回 null */
  getPeerState(sessionId: string): PeerSessionSnapshot | null {
    return this.peers.get(sessionId)?.lifecycle.snapshot() ?? null;
  }

  /** 记录一次失败（不改变已建立的状态），用于诊断与 UI 提示 */
  noteFailure(sessionId: string, code: PeerFailureCode): void {
    this.peers.get(sessionId)?.lifecycle.noteFailure(code);
  }

  closePeer(sessionId: string, reason = 'closed'): boolean {
    const entry = this.peers.get(sessionId);
    if (!entry) return false;
    entry.lifecycle.transition('closed');
    this.peers.delete(sessionId);
    if (entry.disconnectTimer) {
      clearTimeout(entry.disconnectTimer);
      entry.disconnectTimer = null;
    }
    try {
      entry.dc?.close();
    } catch {
      // ignore
    }
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
    this.options.logger?.info('RTC peer closed', { sessionId, reason });
    return true;
  }

  closeAll(reason = 'closed'): void {
    for (const sessionId of [...this.peers.keys()]) {
      this.closePeer(sessionId, reason);
    }
  }

  /**
   * 要求所有已建立 Peer 重建（ICE 凭证轮换后使用）。
   *
   * Host 只能等浏览器重新 offer，因此这里向每个 session 发 restart：
   * 浏览器收到后用新代数重新协商，新 Peer 会带上刷新后的凭证。
   */
  restartAll(reason = 'restart requested'): void {
    for (const entry of [...this.peers.values()]) {
      this.sendSignal({
        version: 1,
        kind: 'restart',
        sessionId: entry.sessionId,
        clientId: entry.clientId,
        signalId: randomUUID(),
        peerGeneration: entry.peerGeneration,
        signalSeq: nextSignalSeq(entry),
        restart: { reason },
        sentAt: Date.now(),
      });
    }
  }

  /**
   * 控制面断开：先保留已建立的 Peer，给控制通道留出重连窗口。
   *
   * DataChannel 与 Relay WS 是两条独立链路，控制面抖动不代表数据面失效；
   * 立即关闭会把正在传输的文件打断。宽限期到期仍未恢复才真正清理。
   */
  handleControlClosed(reason = 'control connection closed'): void {
    if (this.disposed || this.controlGraceTimer || this.peers.size === 0) return;
    for (const entry of this.peers.values()) {
      entry.lifecycle.noteFailure('CONTROL_DEGRADED');
      entry.lifecycle.transition('degraded');
    }
    this.options.logger?.warn('控制面断开，保留 P2P 通道等待重连', {
      graceMs: this.controlGraceMs,
      peers: this.peers.size,
    });
    this.controlGraceTimer = setTimeout(() => {
      this.controlGraceTimer = null;
      if (this.disposed) return;
      this.closeAll(reason);
    }, this.controlGraceMs);
    this.controlGraceTimer.unref?.();
  }

  /** 控制面恢复：取消宽限期，已建立的 Peer 继续使用 */
  handleControlOpened(): void {
    if (!this.controlGraceTimer) return;
    clearTimeout(this.controlGraceTimer);
    this.controlGraceTimer = null;
    for (const entry of this.peers.values()) {
      entry.lifecycle.clearFailure();
      if (entry.lifecycle.current === 'degraded') entry.lifecycle.transition('connected');
    }
    this.options.logger?.info('控制面已恢复，保留现有 P2P 通道', { peers: this.peers.size });
  }

  dispose(reason = 'manager disposed'): void {
    this.disposed = true;
    if (this.controlGraceTimer) {
      clearTimeout(this.controlGraceTimer);
      this.controlGraceTimer = null;
    }
    this.closeAll(reason);
  }

  private handleOffer(payload: RtcSignalPayload): void {
    if (!payload.sessionId || !payload.description) return;
    const sessionId = payload.sessionId;

    // 旧 generation 的 offer 说明对端已重建 Peer，本端旧实例必须保持原样：
    // 直接接受会把当前正在传输的通道拆掉。
    const existing = this.peers.get(sessionId);
    const generation = payload.peerGeneration ?? 0;
    if (existing && generation < existing.peerGeneration) {
      this.options.logger?.debug?.('丢弃过期 offer', {
        sessionId,
        peerGeneration: generation,
        currentGeneration: existing.peerGeneration,
      });
      return;
    }

    // 重复 offer（如 restart 后的重新协商）先清理旧 peer
    if (existing) {
      this.closePeer(sessionId, 'new offer');
    }
    if (this.peers.size >= this.maxPeers) {
      this.options.logger?.warn('RTC peer 数量达到上限，拒绝新连接', {
        sessionId,
        maxPeers: this.maxPeers,
      });
      this.sendControl(sessionId, payload.clientId, 'close', 'peer limit');
      return;
    }

    let pc: NativePeerConnection;
    try {
      pc = this.options.createPeerConnection(`rb-${sessionId.slice(0, 16)}`, {
        iceServers: this.options.iceConfig.iceServers,
        iceTransportPolicy: this.options.iceConfig.iceTransportPolicy,
      });
    } catch (err) {
      this.options.logger?.error('创建 PeerConnection 失败', err);
      this.sendControl(sessionId, payload.clientId, 'close', 'peer creation failed');
      return;
    }

    const entry: PeerEntry = {
      sessionId,
      clientId: payload.clientId,
      pc,
      dc: null,
      remoteSet: false,
      pendingCandidates: [],
      challenge: payload.challenge,
      peerGeneration: payload.peerGeneration ?? 0,
      lastSignalSeq: payload.signalSeq ?? 0,
      outSignalSeq: 0,
      lifecycle: new PeerLifecycle({
        sessionId,
        peerGeneration: payload.peerGeneration ?? 0,
      }),
      path: null,
      disconnectTimer: null,
    };
    entry.lifecycle.transition('negotiating');
    this.peers.set(sessionId, entry);

    pc.onLocalDescription((sdp, type) => {
      // Host 只负责 answer（浏览器 offer 策略）
      if (type !== 'answer') return;
      // 对 answer SDP 中的 DTLS 指纹签名；Browser 校验并 TOFU 固定公钥。
      let hostIdentity: RtcSignalPayload['hostIdentity'];
      if (this.options.hostIdentity && entry.challenge) {
        const fingerprint = extractSdpFingerprint(sdp);
        if (fingerprint) {
          try {
            hostIdentity = this.options.hostIdentity.signAnswer({
              sessionId,
              clientId: payload.clientId,
              challenge: entry.challenge,
              fingerprint,
            });
          } catch (err) {
            this.options.logger?.warn('签名 Host 身份失败', { sessionId, err });
          }
        }
      }
      this.sendSignal({
        version: 1,
        kind: 'answer',
        sessionId,
        clientId: payload.clientId,
        signalId: randomUUID(),
        peerGeneration: entry.peerGeneration,
        signalSeq: nextSignalSeq(entry),
        description: { type: 'answer', sdp },
        ...(hostIdentity ? { hostIdentity } : {}),
        sentAt: Date.now(),
      });
    });

    pc.onLocalCandidate((candidate, mid) => {
      const candidateType = /\btyp\s+(\S+)/.exec(candidate)?.[1] ?? 'unknown';
      this.options.logger?.debug?.('RTC local candidate', { sessionId, candidateType });
      this.sendSignal({
        version: 1,
        kind: 'ice-candidate',
        sessionId,
        clientId: payload.clientId,
        signalId: randomUUID(),
        peerGeneration: entry.peerGeneration,
        signalSeq: nextSignalSeq(entry),
        candidate: { candidate, sdpMid: mid || '0', sdpMLineIndex: Number(mid) || 0 },
        sentAt: Date.now(),
      });
    });

    pc.onStateChange((state) => {
      this.options.logger?.debug?.('RTC peer state', { sessionId, state });
      this.handleStateChange(entry, state);
    });
    pc.onIceStateChange((state) => {
      this.options.logger?.debug?.('RTC ice state', { sessionId, state });
    });

    pc.onDataChannel((dc) => {
      if (dc.getLabel() !== this.dataChannelLabel) {
        this.options.logger?.warn('忽略未知 DataChannel', { sessionId, label: dc.getLabel() });
        try {
          dc.close();
        } catch {
          // ignore
        }
        return;
      }
      entry.dc = dc;
      entry.lifecycle.setDataChannelState('open');
      this.options.logger?.info('RTC DataChannel 已建立', { sessionId, label: dc.getLabel() });
      this.options.onDataChannel?.(sessionId, dc);
    });

    try {
      pc.setRemoteDescription(payload.description.sdp, 'offer');
      entry.remoteSet = true;
      entry.lifecycle.transition('checking');
      this.flushCandidates(entry);
    } catch (err) {
      this.options.logger?.error('设置远端 offer 失败', err);
      entry.lifecycle.fail('ICE_FAILED');
      this.closePeer(sessionId, 'setRemoteDescription failed');
    }
  }

  private handleAnswer(payload: RtcSignalPayload): void {
    const entry = this.peers.get(payload.sessionId);
    if (!entry || !payload.description) return;
    if (!acceptSignal(entry, payload)) {
      this.options.logger?.debug?.('丢弃过期 answer', {
        sessionId: entry.sessionId,
        peerGeneration: payload.peerGeneration,
        currentGeneration: entry.peerGeneration,
      });
      return;
    }
    try {
      entry.pc.setRemoteDescription(payload.description.sdp, 'answer');
      entry.remoteSet = true;
      this.flushCandidates(entry);
    } catch (err) {
      this.options.logger?.error('设置远端 answer 失败', err);
      this.closePeer(payload.sessionId, 'setRemoteDescription failed');
    }
  }

  private handleCandidate(payload: RtcSignalPayload): void {
    const entry = this.peers.get(payload.sessionId);
    if (!entry || !payload.candidate) {
      // peer 已关闭/从未创建：迟到 candidate 直接丢弃
      return;
    }
    if (!acceptSignal(entry, payload)) return;
    const candidate = {
      candidate: payload.candidate.candidate,
      mid: payload.candidate.sdpMid ?? '0',
    };
    if (!entry.remoteSet) {
      entry.pendingCandidates.push(candidate);
      return;
    }
    this.addCandidate(entry, candidate);
  }

  private flushCandidates(entry: PeerEntry): void {
    for (const candidate of entry.pendingCandidates.splice(0)) {
      this.addCandidate(entry, candidate);
    }
  }

  private addCandidate(entry: PeerEntry, candidate: { candidate: string; mid: string }): void {
    try {
      entry.pc.addRemoteCandidate(candidate.candidate, candidate.mid);
    } catch (err) {
      this.options.logger?.warn('添加远端 candidate 失败', { sessionId: entry.sessionId, err });
    }
  }

  private handleStateChange(entry: PeerEntry, state: string): void {
    if (!this.peers.has(entry.sessionId)) return;

    if (state === 'connected') {
      if (entry.disconnectTimer) {
        clearTimeout(entry.disconnectTimer);
        entry.disconnectTimer = null;
      }
      entry.lifecycle.transition('connected');
      this.updatePath(entry);
      return;
    }

    if (state === 'failed' || state === 'closed') {
      entry.lifecycle.fail('ICE_FAILED');
      this.closePeer(entry.sessionId, `peer state ${state}`);
      return;
    }

    if (state === 'disconnected') {
      // 数据面已不稳定：状态先降级，宽限期内恢复仍可回到 connected
      entry.lifecycle.transition('degraded');
      if (entry.disconnectTimer) return;
      entry.disconnectTimer = setTimeout(() => {
        entry.disconnectTimer = null;
        if (this.peers.has(entry.sessionId) && entry.pc.state() !== 'connected') {
          entry.lifecycle.fail('ICE_FAILED');
          this.closePeer(entry.sessionId, 'disconnected timeout');
        }
      }, this.disconnectedGraceMs);
      entry.disconnectTimer.unref?.();
    }
  }

  private updatePath(entry: PeerEntry): void {
    let pair: NativeSelectedPair | null;
    try {
      pair = entry.pc.getSelectedCandidatePair();
    } catch {
      return;
    }
    if (!pair) return;
    const path: PeerPath = pair.local.type === 'relay' || pair.remote.type === 'relay'
      ? 'turn'
      : 'direct';
    entry.lifecycle.setPath(path);
    if (entry.path === path) return;
    entry.path = path;
    this.options.logger?.info('RTC 连接路径已确定', {
      sessionId: entry.sessionId,
      path,
      localType: pair.local.type,
      remoteType: pair.remote.type,
    });
    this.options.onPathChange?.(entry.sessionId, path);
  }

  private sendSignal(payload: RtcSignalPayload): void {
    if (this.disposed) return;
    try {
      this.options.sendSignal(payload);
    } catch (err) {
      this.options.logger?.warn('发送 RTC_SIGNAL 失败', err);
    }
  }

  private sendControl(sessionId: string, clientId: string | undefined, kind: 'close', reason: string): void {
    this.options.logger?.warn('发送 RTC 控制信令', { sessionId, kind, reason });
    const entry = this.peers.get(sessionId);
    this.sendSignal({
      version: 1,
      kind,
      sessionId,
      clientId,
      signalId: randomUUID(),
      peerGeneration: entry?.peerGeneration ?? 0,
      signalSeq: entry ? nextSignalSeq(entry) : 0,
      sentAt: Date.now(),
    });
  }
}
