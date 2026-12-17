/**
 * Peer 生命周期与失败原因（两端共用）
 *
 * 浏览器与 Host 对同一次连接必须给出同样的状态与失败码，否则一侧说「还在
 * 协商」、另一侧已经「失败」，运维和 UI 都无法判断该重试还是该回退。
 *
 * 状态机只描述 Peer 通道本身；文件传输的状态在 `transfer/session.ts`。
 * 所有失败码都是封闭枚举，禁止把 SDP/candidate/地址等原始内容塞进状态。
 */

export type PeerLifecycleState =
  | 'idle'
  | 'negotiating'
  | 'checking'
  | 'connected'
  | 'degraded'
  | 'restarting'
  | 'failed'
  | 'closed';

export type PeerDataChannelState = 'none' | 'connecting' | 'open' | 'closing' | 'closed';

export type PeerSelectedPath = 'direct' | 'turn';

/**
 * Peer 失败码。
 *
 * TURN 相关四项对应部署侧最常见的配置错误：没有 TURN、凭证过期、
 * 指定区域不可用、策略强制 relay 但缺少 TURN。它们都必须让 P2P 明确
 * 失效并回退 WSS，而不是静默直连。
 */
export type PeerFailureCode =
  | 'TURN_UNAVAILABLE'
  | 'TURN_CREDENTIAL_EXPIRED'
  | 'TURN_REGION_UNAVAILABLE'
  | 'RELAY_POLICY_NO_TURN'
  | 'ICE_FAILED'
  | 'DATACHANNEL_CLOSED'
  | 'SIGNAL_TIMEOUT'
  | 'CONTROL_DEGRADED'
  | 'RESTART_FAILED';

export interface PeerSessionSnapshot {
  sessionId: string;
  peerGeneration: number;
  state: PeerLifecycleState;
  selectedPath: PeerSelectedPath | null;
  dataChannelState: PeerDataChannelState;
  lastStateAt: number;
  lastFailureCode?: PeerFailureCode;
  restartAttempts: number;
  /**
   * 从开始协商到 connected 的耗时（毫秒）。
   *
   * 验收要求「连接建立时间」可测：两端都按这个字段上报，才能比较 Direct 与
   * TURN 的建立开销，也才能在灰度中判断是否退化。未连接过时为 undefined。
   */
  negotiationMs?: number;
}

const ALLOWED_TRANSITIONS: Record<PeerLifecycleState, readonly PeerLifecycleState[]> = {
  idle: ['negotiating', 'closed', 'failed'],
  negotiating: ['checking', 'connected', 'failed', 'closed', 'restarting'],
  checking: ['connected', 'failed', 'closed', 'restarting'],
  connected: ['degraded', 'failed', 'restarting', 'closed'],
  degraded: ['connected', 'failed', 'restarting', 'closed'],
  restarting: ['negotiating', 'failed', 'closed'],
  failed: ['negotiating', 'closed'],
  closed: [],
};

export function canTransitionPeerState(
  from: PeerLifecycleState,
  to: PeerLifecycleState,
): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export interface PeerLifecycleInit {
  sessionId: string;
  peerGeneration?: number;
  now?: number;
}

/**
 * 单个 session 的 Peer 生命周期。
 *
 * 幂等：重复进入同一状态不产生变化；非法转移返回 false 且不改变状态，
 * 调用方据此记录告警而不是让状态悄悄漂移。
 */
export class PeerLifecycle {
  private readonly sessionId: string;
  private generation: number;
  private state: PeerLifecycleState = 'idle';
  private selectedPath: PeerSelectedPath | null = null;
  private dataChannelState: PeerDataChannelState = 'none';
  private lastStateAt: number;
  private lastFailureCode: PeerFailureCode | undefined;
  private restartAttempts = 0;
  /** 本轮协商的起点（进入 negotiating/restarting 时重置） */
  private negotiationStartedAt: number | null = null;
  private negotiationMs: number | undefined;
  private readonly clock: () => number;

  constructor(init: PeerLifecycleInit, clock?: () => number) {
    this.sessionId = init.sessionId;
    this.generation = init.peerGeneration ?? 0;
    this.clock = clock ?? (() => init.now ?? Date.now());
    this.lastStateAt = this.clock();
  }

  get current(): PeerLifecycleState {
    return this.state;
  }

  get peerGeneration(): number {
    return this.generation;
  }

  transition(next: PeerLifecycleState): boolean {
    if (next === this.state) return true;
    if (!canTransitionPeerState(this.state, next)) return false;
    const now = this.clock();
    if (next === 'negotiating' || next === 'restarting') {
      // 新一轮协商开始：重置计时，避免沿用上一轮的耗时
      this.negotiationStartedAt = now;
      this.negotiationMs = undefined;
    }
    if (next === 'connected') {
      this.lastFailureCode = undefined;
      if (this.negotiationStartedAt !== null) {
        this.negotiationMs = Math.max(0, now - this.negotiationStartedAt);
        this.negotiationStartedAt = null;
      }
    }
    this.state = next;
    this.lastStateAt = now;
    return true;
  }

  fail(code: PeerFailureCode): boolean {
    this.lastFailureCode = code;
    if (this.state === 'failed' || this.state === 'closed') return true;
    return this.transition('failed');
  }

  /** 记录失败原因但不改变状态（例如控制面降级，数据面仍在传输） */
  noteFailure(code: PeerFailureCode): void {
    this.lastFailureCode = code;
  }

  clearFailure(): void {
    this.lastFailureCode = undefined;
  }

  setPath(path: PeerSelectedPath | null): void {
    this.selectedPath = path;
  }

  setDataChannelState(next: PeerDataChannelState): void {
    if (this.dataChannelState === next) return;
    this.dataChannelState = next;
    this.lastStateAt = this.clock();
  }

  /** 开始新一次重启：代数递增、累计重启次数、进入 restarting */
  beginRestart(): number {
    this.generation += 1;
    this.restartAttempts += 1;
    this.selectedPath = null;
    this.dataChannelState = 'none';
    this.enterRestarting();
    return this.generation;
  }

  /**
   * 已发出重启请求、等待对端确认：只进入 restarting 并清空路径/通道，
   * 代数由对端在 restart-accepted 中给出（见 adoptGeneration）。
   */
  markRestarting(): void {
    this.restartAttempts += 1;
    this.selectedPath = null;
    this.dataChannelState = 'none';
    this.enterRestarting();
  }

  private enterRestarting(): void {
    const now = this.clock();
    this.state = 'restarting';
    this.lastStateAt = now;
    // 重启也是一轮协商：连接耗时从这里重新计时
    this.negotiationStartedAt = now;
    this.negotiationMs = undefined;
  }

  /** 对端已建立新一代：同步代数但不计为本端重启 */
  adoptGeneration(generation: number): void {
    if (generation <= this.generation) return;
    this.generation = generation;
    this.restartAttempts += 1;
    this.selectedPath = null;
    this.dataChannelState = 'none';
    this.lastStateAt = this.clock();
  }

  snapshot(): PeerSessionSnapshot {
    return {
      sessionId: this.sessionId,
      peerGeneration: this.generation,
      state: this.state,
      selectedPath: this.selectedPath,
      dataChannelState: this.dataChannelState,
      lastStateAt: this.lastStateAt,
      ...(this.lastFailureCode ? { lastFailureCode: this.lastFailureCode } : {}),
      restartAttempts: this.restartAttempts,
      ...(this.negotiationMs !== undefined ? { negotiationMs: this.negotiationMs } : {}),
    };
  }
}

/**
 * 把 TURN/ICE 配置问题映射为失败码。
 *
 * 顺序有意义：先判断「强制 relay 但没有 TURN」，再判断凭证过期，
 * 最后才是区域不可用——同一次故障只报一个最具体的原因。
 */
export function classifyIceFailure(input: {
  relayPolicy: boolean;
  hasTurn: boolean;
  credentialExpired?: boolean;
  regionUnavailable?: boolean;
}): PeerFailureCode | null {
  if (input.relayPolicy && !input.hasTurn) return 'RELAY_POLICY_NO_TURN';
  if (input.credentialExpired) return 'TURN_CREDENTIAL_EXPIRED';
  if (input.regionUnavailable) return 'TURN_REGION_UNAVAILABLE';
  if (!input.hasTurn) return 'TURN_UNAVAILABLE';
  return null;
}
