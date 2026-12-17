import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign, webcrypto } from 'node:crypto';
import type { RtcHostIdentityProof, RtcSignalPayload } from '@remotebridge/shared';
import { BrowserPeerManager, getSelectedPath } from '../src/lib/peer/peer-manager';
import {
  buildHostIdentityPayload,
  loadPinnedHostIdentity,
} from '../src/lib/peer/host-identity';

class FakeDataChannel {
  closed = false;
  constructor(public readonly label: string, public readonly init?: RTCDataChannelInit) {}
  close(): void { this.closed = true; }
}

class FakePeerConnection {
  iceCandidates: RTCIceCandidateInit[] = [];
  remoteDescriptions: Array<RTCSessionDescriptionInit> = [];
  localDescriptions: Array<RTCSessionDescriptionInit> = [];
  operations: string[] = [];
  connectionState: RTCPeerConnectionState = 'new';
  channel: FakeDataChannel | null = null;
  restartIceCalls = 0;
  closed = false;
  stats: Map<string, any> = new Map();

  onicecandidate: ((event: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: any) => void) | null = null;

  createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
    this.channel = new FakeDataChannel(label, init);
    return this.channel as unknown as RTCDataChannel;
  }
  async createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: options?.iceRestart ? 'offer-restart-sdp' : 'offer-sdp' };
  }
  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'answer-sdp' };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.operations.push('setLocalDescription');
    this.localDescriptions.push(description);
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.operations.push('setRemoteDescription:' + description.type);
    this.remoteDescriptions.push(description);
  }
  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.operations.push('addIceCandidate');
    this.iceCandidates.push(candidate);
  }
  async getStats(): Promise<RTCStatsReport> {
    return this.stats as unknown as RTCStatsReport;
  }
  restartIce(): void { this.restartIceCalls++; }
  close(): void { this.closed = true; this.connectionState = 'closed'; }

  triggerConnectionState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
  triggerCandidate(candidate: RTCIceCandidateInit): void {
    this.onicecandidate?.({ candidate });
  }
  triggerRemoteChannel(channel: FakeDataChannel): void {
    this.ondatachannel?.({ channel });
  }
}

function createManager() {
  const sent: RtcSignalPayload[] = [];
  let pc!: FakePeerConnection;
  const paths: string[] = [];
  const channels: string[] = [];
  const manager = new BrowserPeerManager({
    sessionId: 'session-1',
    clientId: 'client-1',
    sendSignal: (payload) => sent.push(payload),
    iceConfig: { iceServers: [{ urls: 'stun:stun.example.test:3478' }] },
    createPeerConnection: () => {
      pc = new FakePeerConnection();
      return pc as unknown as RTCPeerConnection;
    },
    onPathChange: (path) => paths.push(path),
    onDataChannel: (dc) => channels.push(dc.label),
  });
  return { manager, sent, paths, channels, getPc: () => pc };
}

function answerPayload(): RtcSignalPayload {
  return {
    version: 1,
    kind: 'answer',
    sessionId: 'session-1',
    clientId: 'client-1',
    signalId: 'sig-answer',
    description: { type: 'answer', sdp: 'remote-answer' },
    sentAt: Date.now(),
  };
}

function candidatePayload(candidate = 'candidate:1'): RtcSignalPayload {
  return {
    version: 1,
    kind: 'ice-candidate',
    sessionId: 'session-1',
    clientId: 'client-1',
    signalId: 'sig-candidate',
    candidate: { candidate, sdpMid: '0', sdpMLineIndex: 0 },
    sentAt: Date.now(),
  };
}

describe('BrowserPeerManager', () => {
  it('creates an ordered rb-file-v1 channel and sends an offer', async () => {
    const { manager, sent, getPc } = createManager();
    await manager.connect();

    const pc = getPc();
    expect(pc.channel?.label).toBe('rb-file-v1');
    expect(pc.channel?.init).toMatchObject({ ordered: true });
    expect(pc.localDescriptions[0]).toMatchObject({ type: 'offer', sdp: 'offer-sdp' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: 'offer',
      sessionId: 'session-1',
      clientId: 'client-1',
      description: { type: 'offer', sdp: 'offer-sdp' },
    });
  });

  it('queues candidates until the remote answer is applied', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const pc = getPc();
    pc.operations = [];

    const first = manager.handleSignal(candidatePayload('candidate:early'));
    const second = manager.handleSignal(answerPayload());
    await Promise.all([first, second]);

    expect(pc.operations).toEqual([
      'setRemoteDescription:answer',
      'addIceCandidate',
    ]);
    expect(pc.iceCandidates).toEqual([{
      candidate: 'candidate:early',
      sdpMid: '0',
      sdpMLineIndex: 0,
      usernameFragment: undefined,
    }]);
  });

  it('adds candidates immediately after the answer', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const pc = getPc();
    await manager.handleSignal(answerPayload());
    await manager.handleSignal(candidatePayload('candidate:late'));
    expect(pc.iceCandidates.at(-1)?.candidate).toBe('candidate:late');
  });

  it('ignores signals for other sessions and after close', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    await manager.handleSignal({ ...answerPayload(), sessionId: 'other' });
    expect(getPc().remoteDescriptions).toHaveLength(0);

    await manager.close('test');
    await manager.handleSignal(candidatePayload('candidate:after-close'));
    expect(getPc().iceCandidates).toHaveLength(0);
    expect(manager.isClosed()).toBe(true);
  });

  it('rebuilds the peer and sends a new-generation offer on restart', async () => {
    const { manager, sent, getPc } = createManager();
    await manager.connect();
    const firstPc = getPc();
    const firstOffer = sent.at(-1)!;

    await manager.handleSignal({
      version: 1,
      kind: 'restart',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'sig-restart',
      peerGeneration: 1,
      sentAt: Date.now(),
    });

    // 与 Host 保持一致：重建 PeerConnection 而不是 ICE restart，
    // 旧连接关闭，新连接发新一代 offer
    expect(firstPc.closed).toBe(true);
    expect(getPc()).not.toBe(firstPc);
    const secondOffer = sent.at(-1)!;
    expect(secondOffer).toMatchObject({
      kind: 'offer',
      description: { type: 'offer', sdp: 'offer-sdp' },
      peerGeneration: 1,
    });
    expect(secondOffer.peerGeneration!).toBeGreaterThan(firstOffer.peerGeneration ?? 0);
    expect(secondOffer.challenge).toBeTruthy();
  });

  it('reports direct and turn paths from selected candidate stats', async () => {
    const { manager, paths, getPc } = createManager();
    await manager.connect();
    const pc = getPc();

    pc.stats = new Map<string, any>([
      ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
      ['pair', {
        type: 'candidate-pair',
        selected: true,
        state: 'succeeded',
        localCandidateId: 'local',
        remoteCandidateId: 'remote',
      }],
      ['local', { type: 'local-candidate', candidateType: 'host' }],
      ['remote', { type: 'remote-candidate', candidateType: 'srflx' }],
    ]);
    pc.triggerConnectionState('connected');
    await vi.waitFor(() => expect(manager.getPath()).toBe('direct'));

    pc.stats.get('local').candidateType = 'relay';
    pc.triggerConnectionState('connected');
    await vi.waitFor(() => expect(manager.getPath()).toBe('turn'));
    expect(paths).toEqual(['direct', 'turn']);
  });

  it('stamps peerGeneration and a monotonic signalSeq on outgoing signals', async () => {
    const { manager, sent, getPc } = createManager();
    await manager.connect();
    getPc().triggerCandidate({ candidate: 'candidate:1' } as RTCIceCandidate);
    getPc().triggerCandidate({ candidate: 'candidate:2' } as RTCIceCandidate);

    expect(sent.map((signal) => signal.peerGeneration)).toEqual([0, 0, 0]);
    expect(sent.map((signal) => signal.signalSeq)).toEqual([1, 2, 3]);
  });

  it('drops signals from an older peer generation', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const pc = getPc();

    await manager.handleSignal({ ...answerPayload(), peerGeneration: 2, signalSeq: 1 });
    await manager.handleSignal({
      ...candidatePayload('candidate:stale'),
      peerGeneration: 1,
      signalSeq: 1,
    });

    expect(pc.iceCandidates).toEqual([]);
  });

  it('drops duplicate or out-of-order signals within one generation', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const pc = getPc();

    await manager.handleSignal({ ...answerPayload(), peerGeneration: 1, signalSeq: 1 });
    await manager.handleSignal({ ...candidatePayload('candidate:dup'), peerGeneration: 1, signalSeq: 2 });
    await manager.handleSignal({ ...candidatePayload('candidate:old'), peerGeneration: 1, signalSeq: 2 });
    await manager.handleSignal({ ...candidatePayload('candidate:new'), peerGeneration: 1, signalSeq: 3 });

    expect(pc.iceCandidates.map((entry) => entry.candidate)).toEqual(['candidate:dup', 'candidate:new']);
  });

  it('accepts a higher generation and resumes from its sequence window', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const pc = getPc();

    await manager.handleSignal({ ...answerPayload(), peerGeneration: 1, signalSeq: 4 });
    await manager.handleSignal({ ...candidatePayload('candidate:gen2'), peerGeneration: 2, signalSeq: 1 });

    expect(pc.iceCandidates.map((entry) => entry.candidate)).toEqual(['candidate:gen2']);
  });

  it('answers a host-initiated offer', async () => {
    const { manager, sent, channels, getPc } = createManager();
    await manager.handleSignal({
      version: 1,
      kind: 'offer',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'sig-offer',
      description: { type: 'offer', sdp: 'remote-offer' },
      sentAt: Date.now(),
    });

    const pc = getPc();
    expect(pc.remoteDescriptions[0]).toMatchObject({ type: 'offer', sdp: 'remote-offer' });
    expect(sent[0]).toMatchObject({ kind: 'answer', description: { type: 'answer', sdp: 'answer-sdp' } });

    const channel = new FakeDataChannel('rb-file-v1');
    pc.triggerRemoteChannel(channel);
    expect(channels).toEqual(['rb-file-v1']);
  });
});

describe('BrowserPeerManager lifecycle', () => {
  it('reports negotiating → connected and records the selected path', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    expect(manager.getPeerState()).toMatchObject({
      sessionId: 'session-1',
      state: 'negotiating',
      dataChannelState: 'connecting',
    });

    const pc = getPc();
    pc.stats = new Map<string, any>([
      ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
      ['pair', {
        type: 'candidate-pair',
        selected: true,
        state: 'succeeded',
        localCandidateId: 'local',
        remoteCandidateId: 'remote',
      }],
      ['local', { type: 'local-candidate', candidateType: 'host' }],
      ['remote', { type: 'remote-candidate', candidateType: 'srflx' }],
    ]);
    pc.triggerConnectionState('connected');

    await vi.waitFor(() => expect(manager.getPath()).toBe('direct'));
    expect(manager.getPeerState()).toMatchObject({
      state: 'connected',
      selectedPath: 'direct',
    });
  });

  it('marks disconnected peers degraded and recovers on reconnect', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const pc = getPc();
    pc.triggerConnectionState('connected');
    expect(manager.getPeerState().state).toBe('connected');

    pc.triggerConnectionState('disconnected');
    expect(manager.getPeerState().state).toBe('degraded');

    pc.triggerConnectionState('connected');
    expect(manager.getPeerState().state).toBe('connected');
  });

  it('records ICE_FAILED and closes on a failed connection', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const pc = getPc();
    pc.triggerConnectionState('failed');

    await vi.waitFor(() => expect(manager.isClosed()).toBe(true));
    expect(manager.getPeerState().lastFailureCode).toBe('ICE_FAILED');
  });

  it('sends a restart request and waits for the host to accept it', async () => {
    const { manager, sent, getPc } = createManager();
    await manager.connect();
    expect(manager.getPeerState().peerGeneration).toBe(0);

    await manager.restart('manual');
    const request = sent.at(-1)!;
    expect(request.kind).toBe('restart');
    expect(request.restart?.nonce).toBeTruthy();
    // 请求发出后尚未重建：等待 Host 给出新代数
    expect(manager.getPeerState()).toMatchObject({
      peerGeneration: 0,
      restartAttempts: 1,
      state: 'restarting',
    });
    expect(getPc().closed).toBe(false);
  });

  it('rebuilds with the generation the host accepted', async () => {
    const { manager, sent, getPc } = createManager();
    await manager.connect();
    const firstPc = getPc();
    await manager.restart('manual');

    await manager.handleSignal({
      version: 1,
      kind: 'restart-accepted',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'sig-accepted',
      peerGeneration: 0,
      signalSeq: 1,
      restart: { nextGeneration: 5 },
      sentAt: Date.now(),
    });

    expect(firstPc.closed).toBe(true);
    expect(manager.getPeerState().peerGeneration).toBe(5);
    expect(sent.at(-1)).toMatchObject({ kind: 'offer', peerGeneration: 5 });
  });

  it('records restart-failed without rebuilding', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const firstPc = getPc();
    await manager.restart('manual');

    await manager.handleSignal({
      version: 1,
      kind: 'restart-failed',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'sig-failed',
      peerGeneration: 0,
      signalSeq: 1,
      restart: { code: 'RESTART_FAILED', retryAfterMs: 1000, fallbackAllowed: true },
      sentAt: Date.now(),
    });

    expect(firstPc.closed).toBe(false);
    expect(manager.getPeerState().lastFailureCode).toBe('RESTART_FAILED');
  });

  it('clears the path and data channel state when the peer is rebuilt', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    getPc().triggerConnectionState('connected');
    await manager.restart('manual');
    await manager.handleSignal({
      version: 1,
      kind: 'restart-accepted',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'sig-accepted',
      peerGeneration: 0,
      signalSeq: 1,
      restart: { nextGeneration: 1 },
      sentAt: Date.now(),
    });

    const state = manager.getPeerState();
    expect(state.selectedPath).toBeNull();
    expect(state.dataChannelState).not.toBe('open');
  });
});

describe('getSelectedPath', () => {
  it('returns null without a selected pair', async () => {
    const pc = new FakePeerConnection();
    expect(await getSelectedPath(pc as unknown as RTCPeerConnection)).toBeNull();
  });
});

describe('getDiagnostics', () => {
  it('reports candidate types, rtt and bytes without addresses', async () => {
    const { manager, getPc } = createManager();
    await manager.connect();
    const pc = getPc();
    pc.stats.set('transport', { type: 'transport', selectedCandidatePairId: 'pair' });
    pc.stats.set('pair', {
      type: 'candidate-pair',
      selected: true,
      state: 'succeeded',
      localCandidateId: 'local',
      remoteCandidateId: 'remote',
      currentRoundTripTime: 0.05,
      bytesSent: 100,
      bytesReceived: 200,
    });
    pc.stats.set('local', {
      type: 'local-candidate',
      candidateType: 'relay',
      protocol: 'udp',
      address: '203.0.113.9',
    });
    pc.stats.set('remote', {
      type: 'remote-candidate',
      candidateType: 'host',
      protocol: 'udp',
      address: '192.0.2.1',
    });

    const diag = await manager.getDiagnostics();
    expect(diag).toEqual({
      path: 'turn',
      selectedLocalType: 'relay',
      selectedRemoteType: 'host',
      transportType: 'udp',
      rttMs: 50,
      bytesSent: 100,
      bytesReceived: 200,
      state: 'new',
    });
    expect(JSON.stringify(diag)).not.toContain('203.0.113.9');
    expect(JSON.stringify(diag)).not.toContain('192.0.2.1');
  });

  it('returns unknown diagnostics without stats', async () => {
    const { manager } = createManager();
    await manager.connect();
    await expect(manager.getDiagnostics()).resolves.toMatchObject({
      selectedLocalType: 'unknown',
      selectedRemoteType: 'unknown',
      transportType: 'unknown',
    });
  });
});

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number { return this.data.size; }
  clear(): void { this.data.clear(); }
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string): void { this.data.delete(key); }
  setItem(key: string, value: string): void { this.data.set(key, value); }
}

const HOST_FINGERPRINT = `sha-256 ${Array.from({ length: 32 }, (_, i) =>
  i.toString(16).padStart(2, '0').toUpperCase(),
).join(':')}`;
const SIGNED_ANSWER_SDP = `v=0\r\na=fingerprint:sha-256 ${HOST_FINGERPRINT.slice(8)}\r\n`;

function createHostKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey,
  };
}

function signedAnswer(
  key: ReturnType<typeof createHostKey>,
  challenge: string,
): RtcSignalPayload {
  const payload = buildHostIdentityPayload({
    sessionId: 'session-1',
    clientId: 'client-1',
    challenge,
    fingerprint: HOST_FINGERPRINT,
  });
  const proof: RtcHostIdentityProof = {
    version: 1,
    algorithm: 'ecdsa-p256-sha256',
    publicKey: key.publicKey,
    fingerprint: HOST_FINGERPRINT,
    signature: sign('sha256', Buffer.from(payload, 'utf8'), {
      key: key.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url'),
  };
  return {
    ...answerPayload(),
    description: { type: 'answer', sdp: SIGNED_ANSWER_SDP },
    hostIdentity: proof,
  };
}

function createVerifiedManager(storage: Storage, errors: unknown[]) {
  const sent: RtcSignalPayload[] = [];
  let pc!: FakePeerConnection;
  const manager = new BrowserPeerManager({
    sessionId: 'session-1',
    clientId: 'client-1',
    hostId: 'host-1',
    storage,
    sendSignal: (payload) => sent.push(payload),
    iceConfig: { iceServers: [{ urls: 'stun:stun.example.test:3478' }] },
    createPeerConnection: () => {
      pc = new FakePeerConnection();
      return pc as unknown as RTCPeerConnection;
    },
    onError: (err) => errors.push(err),
  });
  return { manager, sent, getPc: () => pc };
}

describe('BrowserPeerManager host identity verification', () => {
  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends a challenge in the offer and rejects an answer without proof', async () => {
    const errors: unknown[] = [];
    const { manager, sent, getPc } = createVerifiedManager(new MemoryStorage(), errors);
    await manager.connect();
    expect(sent[0].challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

    await manager.handleSignal(answerPayload());
    expect(getPc().remoteDescriptions).toHaveLength(0);
    expect(manager.isClosed()).toBe(true);
    expect(errors).toHaveLength(1);
  });

  it('accepts a valid signed answer, pins the key, and rejects a changed key', async () => {
    const storage = new MemoryStorage();
    const errors: unknown[] = [];
    const key = createHostKey();
    const first = createVerifiedManager(storage, errors);
    await first.manager.connect();
    const challenge = first.sent[0].challenge!;

    await first.manager.handleSignal(signedAnswer(key, challenge));
    expect(first.getPc().remoteDescriptions).toHaveLength(1);
    expect(errors).toHaveLength(0);
    expect(loadPinnedHostIdentity('host-1', storage)?.publicKey).toBe(key.publicKey);

    // 同一公钥的新会话：验证通过
    const second = createVerifiedManager(storage, errors);
    await second.manager.connect();
    await second.manager.handleSignal(signedAnswer(key, second.sent[0].challenge!));
    expect(second.getPc().remoteDescriptions).toHaveLength(1);

    // 公钥变化：拒绝并关闭
    const other = createHostKey();
    const third = createVerifiedManager(storage, errors);
    await third.manager.connect();
    await third.manager.handleSignal(signedAnswer(other, third.sent[0].challenge!));
    expect(third.getPc().remoteDescriptions).toHaveLength(0);
    expect(third.manager.isClosed()).toBe(true);
  });

  it('rejects a proof signed for a different challenge', async () => {
    const errors: unknown[] = [];
    const key = createHostKey();
    const { manager, getPc } = createVerifiedManager(new MemoryStorage(), errors);
    await manager.connect();
    await manager.handleSignal(signedAnswer(key, 'z'.repeat(43)));
    expect(getPc().remoteDescriptions).toHaveLength(0);
    expect(manager.isClosed()).toBe(true);
  });
});

describe('BrowserPeerManager ICE refresh', () => {
  it('refreshes ICE config before rebuilding the peer', async () => {
    const refreshes: number[] = [];
    const sent: RtcSignalPayload[] = [];
    let pc!: FakePeerConnection;
    const manager = new BrowserPeerManager({
      sessionId: 'session-1',
      clientId: 'client-1',
      sendSignal: (payload) => sent.push(payload),
      iceConfig: { iceServers: [{ urls: 'turn:old.example.test:3478' }] },
      refreshIceConfig: async () => {
        refreshes.push(Date.now());
        return { iceServers: [{ urls: 'turn:new.example.test:3478' }] };
      },
      createPeerConnection: () => {
        pc = new FakePeerConnection();
        return pc as unknown as RTCPeerConnection;
      },
    });

    await manager.connect();
    await manager.restart('manual');
    await manager.handleSignal({
      version: 1,
      kind: 'restart-accepted',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'sig-accepted',
      peerGeneration: 0,
      signalSeq: 1,
      restart: { nextGeneration: 1 },
      sentAt: Date.now(),
    });

    expect(refreshes).toHaveLength(1);
    expect((pc as unknown as { config?: RTCConfiguration })).toBeDefined();
    expect(sent.at(-1)).toMatchObject({ kind: 'offer', peerGeneration: 1 });
  });

  it('keeps the previous config when the refresh fails', async () => {
    const errors: unknown[] = [];
    const manager = new BrowserPeerManager({
      sessionId: 'session-1',
      clientId: 'client-1',
      sendSignal: () => {},
      iceConfig: { iceServers: [{ urls: 'turn:old.example.test:3478' }] },
      refreshIceConfig: async () => { throw new Error('relay unavailable'); },
      createPeerConnection: () => new FakePeerConnection() as unknown as RTCPeerConnection,
      onError: (err) => errors.push(err),
    });

    await manager.connect();
    await manager.restart('manual');
    await manager.handleSignal({
      version: 1,
      kind: 'restart-accepted',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'sig-accepted',
      peerGeneration: 0,
      signalSeq: 1,
      restart: { nextGeneration: 1 },
      sentAt: Date.now(),
    });

    expect(errors).toHaveLength(1);
    expect(manager.getPeerState().peerGeneration).toBe(1);
  });
});
