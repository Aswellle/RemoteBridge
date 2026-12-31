import { describe, expect, it, vi } from 'vitest';
import type { RtcSignalPayload } from '@remotebridge/shared';
import {
  PeerManager,
  type NativeDataChannel,
  type NativePeerConfig,
  type NativePeerConnection,
  type NativeSelectedPair,
} from '../src/main/peer/peer-manager';
import {
  buildHostIdentityPayload,
  createHostIdentitySigner,
  generateHostIdentityKey,
  verifyHostIdentitySignature,
} from '../src/main/peer/host-identity';

class FakeDataChannel implements NativeDataChannel {
  closed = false;
  private closedCb?: () => void;

  constructor(private readonly label: string) {}

  getLabel(): string { return this.label; }
  isOpen(): boolean { return !this.closed; }
  bufferedAmount(): number { return 0; }
  maxMessageSize(): number { return 65536; }
  close(): void { this.closed = true; this.closedCb?.(); }
  sendMessageBinary(): boolean { return true; }
  onClosed(cb: () => void): void { this.closedCb = cb; }
  onError(): void {}
  onMessage(): void {}
  onBufferedAmountLow(): void {}
  setBufferedAmountLowThreshold(): void {}
}

class FakePeerConnection implements NativePeerConnection {
  readonly config: NativePeerConfig;
  closed = false;
  stateValue = 'new';
  pair: NativeSelectedPair | null = null;
  rttValue = 42;
  sentBytes = 100;
  receivedBytes = 200;
  remoteDescriptions: Array<{ sdp: string; type: 'offer' | 'answer' }> = [];
  candidates: Array<{ candidate: string; mid: string }> = [];

  private localDescriptionCb?: (sdp: string, type: string) => void;
  private localCandidateCb?: (candidate: string, mid: string) => void;
  private stateCb?: (state: string) => void;
  private dataChannelCb?: (dc: NativeDataChannel) => void;

  constructor(config: NativePeerConfig) {
    this.config = config;
  }

  close(): void { this.closed = true; this.stateValue = 'closed'; }
  setRemoteDescription(sdp: string, type: 'offer' | 'answer'): void {
    this.remoteDescriptions.push({ sdp, type });
  }
  addRemoteCandidate(candidate: string, mid: string): void {
    this.candidates.push({ candidate, mid });
  }
  createDataChannel(label: string): NativeDataChannel { return new FakeDataChannel(label); }
  localDescription(): { sdp: string; type: string } | null { return null; }
  state(): string { return this.stateValue; }
  iceState(): string { return 'new'; }
  gatheringState(): string { return 'complete'; }
  onLocalDescription(cb: (sdp: string, type: string) => void): void { this.localDescriptionCb = cb; }
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void { this.localCandidateCb = cb; }
  onStateChange(cb: (state: string) => void): void { this.stateCb = cb; }
  onIceStateChange(): void {}
  onDataChannel(cb: (dc: NativeDataChannel) => void): void { this.dataChannelCb = cb; }
  getSelectedCandidatePair(): NativeSelectedPair | null { return this.pair; }
  rtt(): number { return this.rttValue; }
  bytesSent(): number { return this.sentBytes; }
  bytesReceived(): number { return this.receivedBytes; }

  triggerAnswer(sdp: string): void { this.localDescriptionCb?.(sdp, 'answer'); }
  triggerCandidate(candidate: string, mid: string): void { this.localCandidateCb?.(candidate, mid); }
  triggerState(state: string): void { this.stateValue = state; this.stateCb?.(state); }
  triggerDataChannel(dc: NativeDataChannel): void { this.dataChannelCb?.(dc); }
}

function offerPayload(overrides: Partial<RtcSignalPayload> = {}): RtcSignalPayload {
  return {
    version: 1,
    kind: 'offer',
    sessionId: 'session-1',
    clientId: 'client-1',
    signalId: 'sig-offer',
    description: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
    sentAt: Date.now(),
    ...overrides,
  };
}

function createManager(overrides: Partial<ConstructorParameters<typeof PeerManager>[0]> = {}) {
  const sent: RtcSignalPayload[] = [];
  const pcs: FakePeerConnection[] = [];
  const paths: Array<[string, string]> = [];
  const channels: Array<[string, NativeDataChannel]> = [];
  const manager = new PeerManager({
    createPeerConnection: (_name, config) => {
      const pc = new FakePeerConnection(config);
      pcs.push(pc);
      return pc;
    },
    sendSignal: (payload) => {
      sent.push(payload);
      return true;
    },
    iceConfig: { iceServers: ['stun:stun.example.test:3478'], iceTransportPolicy: 'all' },
    onPathChange: (sessionId, path) => paths.push([sessionId, path]),
    onDataChannel: (sessionId, dc) => channels.push([sessionId, dc]),
    ...overrides,
  });
  return { manager, sent, pcs, paths, channels };
}

describe('PeerManager', () => {
  it('creates a peer for a browser offer and answers with session routing', () => {
    const { manager, sent, pcs } = createManager();
    manager.handleSignal(offerPayload());

    expect(manager.hasPeer('session-1')).toBe(true);
    expect(pcs).toHaveLength(1);
    expect(pcs[0].config).toEqual({
      iceServers: ['stun:stun.example.test:3478'],
      iceTransportPolicy: 'all',
    });
    expect(pcs[0].remoteDescriptions).toEqual([
      { sdp: offerPayload().description!.sdp, type: 'offer' },
    ]);

    pcs[0].triggerAnswer('v=0\r\na=answer\r\n');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      version: 1,
      kind: 'answer',
      sessionId: 'session-1',
      clientId: 'client-1',
      description: { type: 'answer', sdp: 'v=0\r\na=answer\r\n' },
    });
  });

  it('forwards local candidates through the control channel', () => {
    const { manager, sent, pcs } = createManager();
    manager.handleSignal(offerPayload());
    pcs[0].triggerCandidate('candidate:1 1 UDP 1 127.0.0.1 5000 typ host', '0');

    expect(sent[0]).toMatchObject({
      kind: 'ice-candidate',
      sessionId: 'session-1',
      candidate: { candidate: 'candidate:1 1 UDP 1 127.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    });
  });

  it('signs the answer DTLS fingerprint when the offer carries a challenge', () => {
    const keyPair = generateHostIdentityKey();
    const { manager, sent, pcs } = createManager({
      hostIdentity: createHostIdentitySigner(keyPair),
    });
    const challenge = 'c'.repeat(43);
    manager.handleSignal(offerPayload({ challenge }));

    const rawFingerprint = Array.from({ length: 32 }, (_, i) =>
      i.toString(16).padStart(2, '0'),
    ).join(':');
    const answerSdp = `v=0\r\na=fingerprint:sha-256 ${rawFingerprint}\r\n`;
    pcs[0].triggerAnswer(answerSdp);

    const answer = sent.find((signal) => signal.kind === 'answer');
    const proof = answer?.hostIdentity;
    const normalized = `sha-256 ${rawFingerprint.toUpperCase()}`;
    expect(proof).toBeDefined();
    expect(proof).toMatchObject({
      version: 1,
      algorithm: 'ecdsa-p256-sha256',
      fingerprint: normalized,
      publicKey: keyPair.publicKeySpkiBase64Url,
    });
    expect(verifyHostIdentitySignature({
      publicKeySpkiBase64Url: proof!.publicKey,
      payload: buildHostIdentityPayload({
        sessionId: 'session-1',
        clientId: 'client-1',
        challenge,
        fingerprint: normalized,
      }),
      signatureBase64Url: proof!.signature,
    })).toBe(true);
  });

  it('omits hostIdentity when there is no challenge or signer', () => {
    const keyPair = generateHostIdentityKey();
    const withSigner = createManager({ hostIdentity: createHostIdentitySigner(keyPair) });
    withSigner.manager.handleSignal(offerPayload());
    withSigner.pcs[0].triggerAnswer('v=0\r\na=fingerprint:sha-256 00:00\r\n');
    expect(withSigner.sent.find((signal) => signal.kind === 'answer')?.hostIdentity).toBeUndefined();

    const withoutSigner = createManager();
    withoutSigner.manager.handleSignal(offerPayload({ challenge: 'c'.repeat(43) }));
    withoutSigner.pcs[0].triggerAnswer('v=0\r\na=fingerprint:sha-256 00:00\r\n');
    expect(withoutSigner.sent.find((signal) => signal.kind === 'answer')?.hostIdentity).toBeUndefined();
  });

  it('stamps peerGeneration and a monotonic signalSeq on outgoing signals', () => {
    const { manager, sent, pcs } = createManager();
    manager.handleSignal(offerPayload({ peerGeneration: 3, signalSeq: 1 }));

    pcs[0].triggerAnswer('v=0\r\na=answer\r\n');
    pcs[0].triggerCandidate('candidate:1 1 UDP 1 127.0.0.1 5000 typ host', '0');
    pcs[0].triggerCandidate('candidate:2 1 UDP 1 127.0.0.1 5001 typ host', '0');

    expect(sent.map((signal) => signal.peerGeneration)).toEqual([3, 3, 3]);
    expect(sent.map((signal) => signal.signalSeq)).toEqual([1, 2, 3]);
  });

  it('drops signals from an older peer generation', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload({ peerGeneration: 2, signalSeq: 1 }));

    manager.handleSignal({
      ...offerPayload({ peerGeneration: 1 }),
      kind: 'ice-candidate',
      description: undefined,
      candidate: { candidate: 'candidate:stale', sdpMid: '0' },
    });
    manager.handleSignal({
      ...offerPayload({ peerGeneration: 2 }),
      kind: 'answer',
      description: { type: 'answer', sdp: 'stale-answer' },
    });

    expect(pcs[0].candidates).toEqual([]);
    expect(pcs[0].remoteDescriptions.map((entry) => entry.sdp)).not.toContain('stale-answer');
  });

  it('drops duplicate or out-of-order signals within one generation', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload({ peerGeneration: 1, signalSeq: 5 }));

    const candidateAt = (seq: number, name: string) => ({
      ...offerPayload({ peerGeneration: 1, signalSeq: seq }),
      kind: 'ice-candidate' as const,
      description: undefined,
      candidate: { candidate: name, sdpMid: '0' },
    });
    manager.handleSignal(candidateAt(5, 'candidate:dup'));
    manager.handleSignal(candidateAt(4, 'candidate:old'));
    manager.handleSignal(candidateAt(6, 'candidate:new'));

    expect(pcs[0].candidates).toEqual([{ candidate: 'candidate:new', mid: '0' }]);
  });

  it('keeps the current peer when a stale offer arrives', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload({ peerGeneration: 4, signalSeq: 1 }));
    manager.handleSignal(offerPayload({ peerGeneration: 3, signalSeq: 1 }));

    expect(pcs).toHaveLength(1);
    expect(manager.hasPeer('session-1')).toBe(true);
  });

  it('adds remote candidates after the offer and drops them for unknown sessions', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload());
    manager.handleSignal({
      ...offerPayload(),
      kind: 'ice-candidate',
      description: undefined,
      candidate: { candidate: 'candidate:2', sdpMid: '0' },
    });
    manager.handleSignal({
      ...offerPayload({ sessionId: 'missing' }),
      kind: 'ice-candidate',
      description: undefined,
      candidate: { candidate: 'candidate:3', sdpMid: '0' },
    });

    expect(pcs[0].candidates).toEqual([{ candidate: 'candidate:2', mid: '0' }]);
  });

  it('sets a remote answer when the host is the offerer', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload());
    manager.handleSignal({
      ...offerPayload(),
      kind: 'answer',
      description: { type: 'answer', sdp: 'answer-sdp' },
    });
    expect(pcs[0].remoteDescriptions.at(-1)).toEqual({ sdp: 'answer-sdp', type: 'answer' });
  });

  it('accepts only the rb-file-v1 data channel', () => {
    const { manager, pcs, channels } = createManager();
    manager.handleSignal(offerPayload());

    const wrong = new FakeDataChannel('other-channel');
    pcs[0].triggerDataChannel(wrong);
    expect(wrong.closed).toBe(true);
    expect(channels).toHaveLength(0);

    const expected = new FakeDataChannel('rb-file-v1');
    pcs[0].triggerDataChannel(expected);
    expect(channels).toEqual([['session-1', expected]]);
    expect(manager.getDataChannel('session-1')).toBe(expected);
  });

  it('classifies selected candidate pairs as direct or turn', () => {
    const { manager, pcs, paths } = createManager();
    manager.handleSignal(offerPayload());
    pcs[0].pair = { local: { type: 'host' }, remote: { type: 'srflx' } };
    pcs[0].triggerState('connected');
    expect(manager.getPath('session-1')).toBe('direct');

    pcs[0].pair = { local: { type: 'relay' }, remote: { type: 'host' } };
    pcs[0].triggerState('connected');
    expect(manager.getPath('session-1')).toBe('turn');
    expect(paths).toEqual([
      ['session-1', 'direct'],
      ['session-1', 'turn'],
    ]);
  });

  it('cleans up on failed state and remote close/restart', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload());
    pcs[0].triggerState('failed');
    expect(manager.hasPeer('session-1')).toBe(false);
    expect(pcs[0].closed).toBe(true);

    manager.handleSignal(offerPayload());
    manager.handleSignal({ ...offerPayload(), kind: 'close', description: undefined });
    expect(manager.hasPeer('session-1')).toBe(false);

    manager.handleSignal(offerPayload());
    manager.handleSignal({ ...offerPayload(), kind: 'restart', description: undefined });
    expect(manager.hasPeer('session-1')).toBe(false);
  });

  it('closes a disconnected peer after the grace period unless it recovers', () => {
    vi.useFakeTimers();
    try {
      const { manager, pcs } = createManager({ disconnectedGraceMs: 5000 });
      manager.handleSignal(offerPayload());
      pcs[0].triggerState('disconnected');
      vi.advanceTimersByTime(4999);
      expect(manager.hasPeer('session-1')).toBe(true);

      pcs[0].triggerState('connected');
      vi.advanceTimersByTime(10_000);
      expect(manager.hasPeer('session-1')).toBe(true);

      pcs[0].triggerState('disconnected');
      vi.advanceTimersByTime(5001);
      expect(manager.hasPeer('session-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects new peers beyond maxPeers and tells the client', () => {
    const { manager, pcs, sent } = createManager({ maxPeers: 1 });
    manager.handleSignal(offerPayload({ sessionId: 'session-1' }));
    manager.handleSignal(offerPayload({ sessionId: 'session-2', clientId: 'client-2' }));

    expect(pcs).toHaveLength(1);
    expect(manager.hasPeer('session-2')).toBe(false);
    expect(sent.some((p) => p.kind === 'close' && p.sessionId === 'session-2')).toBe(true);
  });

  it('reports selected candidate diagnostics without addresses', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload({ sessionId: 'diag' }));
    const pc = pcs[0];
    pc.pair = {
      local: { type: 'relay', transportType: 'udp' },
      remote: { type: 'host' },
    };

    const diag = manager.getDiagnostics('diag');
    expect(diag).toMatchObject({
      sessionId: 'diag',
      path: null,
      selectedLocalType: 'relay',
      selectedRemoteType: 'host',
      transportType: 'udp',
      rttMs: 42,
      bytesSent: 100,
      bytesReceived: 200,
      state: 'new',
    });
    expect(diag).not.toHaveProperty('address');
    expect(manager.getDiagnostics('missing')).toBeNull();
  });

  it('applies refreshed ICE config to new peer connections', () => {
    const { manager, pcs } = createManager();
    manager.setIceConfig({
      iceServers: [{
        hostname: 'turn.example.test',
        port: 3478,
        username: 'u',
        password: 'p',
        relayType: 'TurnUdp',
      }],
      iceTransportPolicy: 'relay',
    });
    manager.handleSignal(offerPayload({ sessionId: 'turn-peer' }));
    expect(pcs[0].config).toMatchObject({
      iceTransportPolicy: 'relay',
      iceServers: [{ hostname: 'turn.example.test', relayType: 'TurnUdp' }],
    });
  });

  it('keeps established peers during the control-plane grace period', () => {
    vi.useFakeTimers();
    try {
      const { manager, pcs } = createManager({ controlGraceMs: 5000 });
      manager.handleSignal(offerPayload({ sessionId: 's1' }));
      expect(manager.size).toBe(1);

      manager.handleControlClosed('control closed');
      expect(manager.size).toBe(1);
      expect(pcs[0].closed).toBe(false);

      // 控制面在宽限期内恢复：Peer 与通道保持原样
      vi.advanceTimersByTime(2000);
      manager.handleControlOpened();
      vi.advanceTimersByTime(10_000);
      expect(manager.size).toBe(1);
      expect(pcs[0].closed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes peers when the control plane stays down past the grace period', () => {
    vi.useFakeTimers();
    try {
      const { manager, pcs } = createManager({ controlGraceMs: 5000 });
      manager.handleSignal(offerPayload({ sessionId: 's1' }));
      manager.handleControlClosed('control closed');

      vi.advanceTimersByTime(4999);
      expect(manager.size).toBe(1);

      vi.advanceTimersByTime(1);
      expect(manager.size).toBe(0);
      expect(pcs[0].closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start a grace timer when there is no peer to keep', () => {
    vi.useFakeTimers();
    try {
      const { manager } = createManager({ controlGraceMs: 1000 });
      manager.handleControlClosed('control closed');
      vi.advanceTimersByTime(5000);
      expect(manager.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks the peer lifecycle from negotiating to connected', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload({ peerGeneration: 2, signalSeq: 1 }));
    // 收到 offer 并应用远端描述后即进入 checking（等待 ICE 连通）
    expect(manager.getPeerState('session-1')).toMatchObject({
      state: 'checking',
      peerGeneration: 2,
      dataChannelState: 'none',
    });

    pcs[0].pair = { local: { type: 'host' }, remote: { type: 'srflx' } };
    pcs[0].triggerState('connected');
    expect(manager.getPeerState('session-1')).toMatchObject({
      state: 'connected',
      selectedPath: 'direct',
    });

    const dc = new FakeDataChannel('rb-file-v1');
    pcs[0].triggerDataChannel(dc);
    expect(manager.getPeerState('session-1')?.dataChannelState).toBe('open');
  });

  it('marks the peer degraded while disconnected and recovers on reconnect', () => {
    vi.useFakeTimers();
    try {
      const { manager, pcs } = createManager({ disconnectedGraceMs: 5000 });
      manager.handleSignal(offerPayload());
      pcs[0].triggerState('connected');

      pcs[0].triggerState('disconnected');
      expect(manager.getPeerState('session-1')?.state).toBe('degraded');

      pcs[0].triggerState('connected');
      expect(manager.getPeerState('session-1')?.state).toBe('connected');

      // 宽限期内恢复后定时器已清除，不会再关闭 Peer
      vi.advanceTimersByTime(10_000);
      expect(manager.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records ICE_FAILED when the peer never recovers', () => {
    vi.useFakeTimers();
    try {
      const { manager, pcs } = createManager({ disconnectedGraceMs: 5000 });
      manager.handleSignal(offerPayload());
      pcs[0].triggerState('connected');
      pcs[0].triggerState('disconnected');
      manager.noteFailure('session-1', 'ICE_FAILED');

      vi.advanceTimersByTime(5000);
      expect(manager.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks peers degraded while the control plane is down', () => {
    const { manager, pcs } = createManager({ controlGraceMs: 5000 });
    manager.handleSignal(offerPayload());
    pcs[0].triggerState('connected');

    manager.handleControlClosed('control closed');
    expect(manager.getPeerState('session-1')).toMatchObject({
      state: 'degraded',
      lastFailureCode: 'CONTROL_DEGRADED',
    });

    manager.handleControlOpened();
    expect(manager.getPeerState('session-1')).toMatchObject({ state: 'connected' });
    expect(manager.getPeerState('session-1')?.lastFailureCode).toBeUndefined();
  });

  it('returns null lifecycle for unknown sessions', () => {
    const { manager } = createManager();
    expect(manager.getPeerState('missing')).toBeNull();
  });

  it('closeAll and dispose are idempotent', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload({ sessionId: 's1' }));
    manager.handleSignal(offerPayload({ sessionId: 's2' }));
    manager.closeAll('shutdown');
    expect(manager.size).toBe(0);
    expect(pcs.every((pc) => pc.closed)).toBe(true);

    manager.handleSignal(offerPayload({ sessionId: 's3' }));
    manager.dispose('shutdown');
    expect(manager.size).toBe(0);
    manager.handleSignal(offerPayload({ sessionId: 's4' }));
    expect(manager.size).toBe(0);
  });
});

describe('PeerManager restart negotiation', () => {
  it('accepts a restart request and advertises the next generation', () => {
    const { manager, sent, pcs } = createManager();
    manager.handleSignal(offerPayload({ peerGeneration: 2, signalSeq: 1 }));
    manager.handleSignal({
      ...offerPayload({ peerGeneration: 2, signalSeq: 2 }),
      kind: 'restart',
      description: undefined,
      restart: { reason: 'ice failed', nonce: 'nonce_12345' },
    });

    const accepted = sent.find((signal) => signal.kind === 'restart-accepted');
    expect(accepted).toBeDefined();
    expect(accepted!.restart?.nextGeneration).toBe(3);
    // 应答仍用对端能接受的当前代数
    expect(accepted!.peerGeneration).toBe(2);
    expect(pcs[0].closed).toBe(true);
    expect(manager.hasPeer('session-1')).toBe(false);
  });

  it('reports restart-failed when there is no peer to restart', () => {
    const { manager, sent } = createManager();
    manager.handleSignal({
      ...offerPayload({ sessionId: 'missing' }),
      kind: 'restart',
      description: undefined,
      restart: { reason: 'ice failed' },
    });

    const failed = sent.find((signal) => signal.kind === 'restart-failed');
    expect(failed).toBeDefined();
    expect(failed!.restart).toMatchObject({ retryAfterMs: 1000, fallbackAllowed: true });
  });

  it('ignores restart result messages from the browser', () => {
    const { manager, pcs } = createManager();
    manager.handleSignal(offerPayload({ peerGeneration: 1, signalSeq: 1 }));
    manager.handleSignal({
      ...offerPayload({ peerGeneration: 1, signalSeq: 2 }),
      kind: 'restart-complete',
      description: undefined,
      restart: { nextGeneration: 2, selectedPath: 'turn' },
    });

    expect(manager.hasPeer('session-1')).toBe(true);
    expect(pcs[0].closed).toBe(false);
  });
});

describe('PeerManager restartAll', () => {
  it('asks every session to restart with its own generation', () => {
    const { manager, sent } = createManager();
    manager.handleSignal(offerPayload({ sessionId: 's1', clientId: 'c1', peerGeneration: 1, signalSeq: 1 }));
    manager.handleSignal(offerPayload({ sessionId: 's2', clientId: 'c2', peerGeneration: 4, signalSeq: 1 }));
    sent.length = 0;

    manager.restartAll('ice config refreshed');

    const restarts = sent.filter((signal) => signal.kind === 'restart');
    expect(restarts).toHaveLength(2);
    expect(restarts.map((signal) => signal.sessionId).sort()).toEqual(['s1', 's2']);
    expect(restarts.find((signal) => signal.sessionId === 's1')?.peerGeneration).toBe(1);
    expect(restarts.find((signal) => signal.sessionId === 's2')?.peerGeneration).toBe(4);
    expect(restarts.every((signal) => signal.restart?.reason === 'ice config refreshed')).toBe(true);
  });

  it('sends nothing when there are no peers', () => {
    const { manager, sent } = createManager();
    manager.restartAll('ice config refreshed');
    expect(sent).toEqual([]);
  });
});
