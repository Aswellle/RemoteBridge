import { describe, expect, it, vi } from 'vitest';
import type { RtcSignalPayload } from '@remotebridge/shared';
import { BrowserPeerManager, getSelectedPath } from '../src/lib/peer/peer-manager';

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

  it('restarts ICE with a fresh offer', async () => {
    const { manager, sent, getPc } = createManager();
    await manager.connect();
    await manager.handleSignal({
      version: 1,
      kind: 'restart',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'sig-restart',
      sentAt: Date.now(),
    });

    expect(getPc().restartIceCalls).toBe(1);
    expect(getPc().localDescriptions.at(-1)).toMatchObject({ type: 'offer', sdp: 'offer-restart-sdp' });
    expect(sent.at(-1)).toMatchObject({
      kind: 'offer',
      description: { type: 'offer', sdp: 'offer-restart-sdp' },
    });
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
