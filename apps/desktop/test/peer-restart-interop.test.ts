/**
 * Host ↔ Browser Peer 重启互操作测试
 *
 * 两端各自有单元测试，但重启是双方协作的协议：浏览器发 restart，Host 回
 * restart-accepted 并给出新代数，浏览器用新代数重新 offer，Host 按代际
 * 丢弃旧 Peer 并重建。这里把两个 PeerManager 直接对接，验证这条链路。
 */
import { describe, expect, it } from 'vitest';
import type { RtcSignalPayload } from '@remotebridge/shared';
import {
  PeerManager,
  type NativeDataChannel,
  type NativePeerConfig,
  type NativePeerConnection,
  type NativeSelectedPair,
} from '../src/main/peer/peer-manager';
import { BrowserPeerManager } from '../../web/src/lib/peer/peer-manager';

class FakeNativeDataChannel implements NativeDataChannel {
  closed = false;
  constructor(private readonly label = 'rb-file-v1') {}
  getLabel(): string { return this.label; }
  isOpen(): boolean { return !this.closed; }
  bufferedAmount(): number { return 0; }
  maxMessageSize(): number { return 65536; }
  close(): void { this.closed = true; }
  sendMessageBinary(): boolean { return true; }
  onClosed(): void {}
  onError(): void {}
  onMessage(): void {}
  onBufferedAmountLow(): void {}
  setBufferedAmountLowThreshold(): void {}
}

class FakeNativePeer implements NativePeerConnection {
  closed = false;
  stateValue = 'new';
  readonly candidates: Array<{ candidate: string; mid: string }> = [];
  readonly remoteDescriptions: string[] = [];
  private localDescriptionCb?: (sdp: string, type: string) => void;
  private stateCb?: (state: string) => void;
  private dataChannelCb?: (dc: NativeDataChannel) => void;

  constructor(readonly config: NativePeerConfig) {}
  close(): void { this.closed = true; this.stateValue = 'closed'; }
  setRemoteDescription(sdp: string): void { this.remoteDescriptions.push(sdp); }
  addRemoteCandidate(candidate: string, mid: string): void { this.candidates.push({ candidate, mid }); }
  createDataChannel(label: string): NativeDataChannel { return new FakeNativeDataChannel(label); }
  localDescription(): { sdp: string; type: string } | null { return null; }
  state(): string { return this.stateValue; }
  iceState(): string { return 'new'; }
  gatheringState(): string { return 'complete'; }
  onLocalDescription(cb: (sdp: string, type: string) => void): void { this.localDescriptionCb = cb; }
  onLocalCandidate(): void {}
  onStateChange(cb: (state: string) => void): void { this.stateCb = cb; }
  onIceStateChange(): void {}
  onDataChannel(cb: (dc: NativeDataChannel) => void): void { this.dataChannelCb = cb; }
  getSelectedCandidatePair(): NativeSelectedPair | null { return null; }
  rtt(): number { return 20; }
  bytesSent(): number { return 0; }
  bytesReceived(): number { return 0; }

  answer(sdp: string): void { this.localDescriptionCb?.(sdp, 'answer'); }
  connect(): void { this.stateValue = 'connected'; this.stateCb?.('connected'); }
  openChannel(): void { this.dataChannelCb?.(new FakeNativeDataChannel()); }
}

class FakeBrowserDataChannel {
  readyState: RTCDataChannelState = 'connecting';
  readonly label = 'rb-file-v1';
  close(): void { this.readyState = 'closed'; }
  addEventListener(): void {}
}

class FakeBrowserPeer {
  closed = false;
  connectionState: RTCPeerConnectionState = 'new';
  iceGatheringState: RTCIceGatheringState = 'complete';
  localDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((event: { candidate: RTCIceCandidate | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: { channel: RTCDataChannel }) => void) | null = null;

  createDataChannel(): RTCDataChannel {
    return new FakeBrowserDataChannel() as unknown as RTCDataChannel;
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'browser-offer' };
  }
  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'browser-answer' };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
  }
  async setRemoteDescription(): Promise<void> {}
  async addIceCandidate(): Promise<void> {}
  async getStats(): Promise<RTCStatsReport> { return new Map() as unknown as RTCStatsReport; }
  close(): void { this.closed = true; this.connectionState = 'closed'; }
  connect(): void { this.connectionState = 'connected'; this.onconnectionstatechange?.(); }
}

describe('peer restart interop', () => {
  function createHarness() {
    const hostSignals: RtcSignalPayload[] = [];
    const browserSignals: RtcSignalPayload[] = [];
    const hostPeers: FakeNativePeer[] = [];
    const browserPeers: FakeBrowserPeer[] = [];
    /** 浏览器侧信令是串行队列，必须显式等待才能观察中间状态 */
    let browserQueue: Promise<void> = Promise.resolve();

    // 先构造 host（回调闭包引用 browser），再构造 browser 并回填到闭包可见的容器
    const browserRef: { current?: BrowserPeerManager } = {};

    const host = new PeerManager({
      createPeerConnection: (_name, config) => {
        const pc = new FakeNativePeer(config);
        hostPeers.push(pc);
        return pc;
      },
      sendSignal: (payload) => {
        hostSignals.push(payload);
        // Host → Browser
        if (payload.kind === 'answer' || payload.kind === 'restart-accepted') {
          browserQueue = browserQueue.then(() => browserRef.current!.handleSignal(payload));
        }
        return true;
      },
      iceConfig: { iceServers: ['stun:stun.example.test:3478'], iceTransportPolicy: 'all' },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    browserRef.current = new BrowserPeerManager({
      sessionId: 'session-1',
      clientId: 'client-1',
      sendSignal: (payload) => {
        browserSignals.push(payload);
        // Browser → Host
        host.handleSignal(payload);
      },
      iceConfig: { iceServers: [{ urls: 'stun:stun.example.test:3478' }] },
      createPeerConnection: () => {
        const pc = new FakeBrowserPeer();
        browserPeers.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
      onError: () => {},
    });

    const settle = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
      await browserQueue;
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    return {
      host,
      browser: () => browserRef.current!,
      hostSignals,
      browserSignals,
      hostPeers,
      browserPeers,
      settle,
    };
  }

  it('rebuilds both peers on a browser-initiated restart', async () => {
    const h = createHarness();
    await h.browser().connect();
    await h.settle();

    // 初次协商：Host 收到 offer 并回 answer
    expect(h.hostPeers).toHaveLength(1);
    expect(h.host.getPeerState('session-1')?.state).toBe('checking');
    h.hostPeers[0].answer('host-answer-0');
    await h.settle();
    expect(h.browser().getPeerState().state).toBe('checking');

    // 浏览器发起重启：Host 回 restart-accepted 并给出新代数
    await h.browser().restart('ice failed');
    await h.settle();
    const accepted = h.hostSignals.find((signal) => signal.kind === 'restart-accepted');
    expect(accepted?.restart?.nextGeneration).toBe(1);

    // 浏览器用新代数重新 offer，Host 重建 Peer
    const newOffer = h.browserSignals.filter((signal) => signal.kind === 'offer').at(-1);
    expect(newOffer?.peerGeneration).toBe(1);
    expect(h.hostPeers).toHaveLength(2);
    expect(h.hostPeers[0].closed).toBe(true);
    expect(h.host.getPeerState('session-1')?.peerGeneration).toBe(1);

    h.hostPeers[1].answer('host-answer-1');
    await h.settle();
    const answer = h.hostSignals.filter((signal) => signal.kind === 'answer').at(-1);
    expect(answer?.peerGeneration).toBe(1);
    expect(h.browser().getPeerState().peerGeneration).toBe(1);
  });

  it('lets the browser ignore a late answer from the previous generation', async () => {
    const h = createHarness();
    await h.browser().connect();
    await h.settle();
    h.hostPeers[0].answer('host-answer-0');
    await h.settle();

    await h.browser().restart('ice failed');
    await h.settle();

    // 旧代 answer 迟到：代际过滤应丢弃，不改变当前代数
    await h.browser().handleSignal({
      version: 1,
      kind: 'answer',
      sessionId: 'session-1',
      clientId: 'client-1',
      signalId: 'late-answer',
      peerGeneration: 0,
      signalSeq: 9,
      description: { type: 'answer', sdp: 'stale' },
      sentAt: Date.now(),
    });
    expect(h.browser().getPeerState().peerGeneration).toBe(1);
  });
});
