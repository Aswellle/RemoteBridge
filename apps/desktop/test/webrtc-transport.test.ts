import { describe, expect, it } from 'vitest';
import { TransferTransportError } from '@remotebridge/shared';
import type { NativeDataChannel } from '../src/main/peer/peer-manager';
import { WebRtcDataChannelTransport } from '../src/main/peer/webrtc-transport';

class FakeDataChannel implements NativeDataChannel {
  open = true;
  buffered = 0;
  sent: Uint8Array[] = [];
  closeCalls = 0;
  maxSize = 65536;
  sendResult = true;

  private messageCb?: (msg: string | ArrayBuffer | Uint8Array) => void;
  private closedCb?: () => void;
  private errorCb?: (err: string) => void;
  private lowCb?: () => void;
  lowThreshold = 0;

  getLabel(): string { return 'rb-file-v1'; }
  isOpen(): boolean { return this.open; }
  bufferedAmount(): number { return this.buffered; }
  maxMessageSize(): number { return this.maxSize; }
  close(): void { this.closeCalls++; this.open = false; }
  sendMessageBinary(data: Uint8Array): boolean {
    if (!this.sendResult) return false;
    this.sent.push(data);
    return true;
  }
  onClosed(cb: () => void): void { this.closedCb = cb; }
  onError(cb: (err: string) => void): void { this.errorCb = cb; }
  onMessage(cb: (msg: string | ArrayBuffer | Uint8Array) => void): void { this.messageCb = cb; }
  onBufferedAmountLow(cb: () => void): void { this.lowCb = cb; }
  setBufferedAmountLowThreshold(value: number): void { this.lowThreshold = value; }

  emitMessage(msg: Uint8Array): void { this.messageCb?.(msg); }
  emitClosed(): void { this.closedCb?.(); }
  emitError(err: string): void { this.errorCb?.(err); }
}

function createTransport(channel: FakeDataChannel, overrides: Partial<ConstructorParameters<typeof WebRtcDataChannelTransport>[1]> = {}) {
  return new WebRtcDataChannelTransport(channel, { sessionId: 's1', ...overrides });
}

describe('WebRtcDataChannelTransport (desktop)', () => {
  it('describes the data channel and sends frames', async () => {
    const channel = new FakeDataChannel();
    const transport = createTransport(channel);
    expect(transport.info).toMatchObject({ kind: 'webrtc-direct', sessionId: 's1', ordered: true });
    expect(channel.lowThreshold).toBe(2 * 1024 * 1024);

    const frame = new Uint8Array([1, 2, 3]);
    await transport.sendFrame(frame);
    expect(channel.sent).toEqual([frame]);
  });

  it('rejects oversized frames and failed sends', async () => {
    const smallChannel = new FakeDataChannel();
    smallChannel.maxSize = 1024;
    const smallTransport = createTransport(smallChannel);
    await expect(smallTransport.sendFrame(new Uint8Array(1025))).rejects.toMatchObject({ code: 'frame-too-large' });

    const channel = new FakeDataChannel();
    const transport = createTransport(channel);
    channel.sendResult = false;
    await expect(transport.sendFrame(new Uint8Array([1]))).rejects.toMatchObject({ code: 'closed' });
  });

  it('waits for buffered amount to drain and honors abort', async () => {
    const channel = new FakeDataChannel();
    channel.buffered = 8 * 1024 * 1024;
    let sleeps = 0;
    const transport = createTransport(channel, {
      highWater: 4 * 1024 * 1024,
      sleep: async () => {
        sleeps++;
        channel.buffered = 0;
      },
    });
    await transport.sendFrame(new Uint8Array([1]));
    expect(sleeps).toBe(1);

    channel.buffered = 8 * 1024 * 1024;
    const controller = new AbortController();
    const aborted = createTransport(channel, {
      highWater: 4 * 1024 * 1024,
      sleep: async () => controller.abort(),
    });
    await expect(aborted.sendFrame(new Uint8Array([1]), controller.signal)).rejects.toMatchObject({
      code: 'aborted',
    });
  });

  it('times out when the buffer never drains', async () => {
    const channel = new FakeDataChannel();
    channel.buffered = 8 * 1024 * 1024;
    let now = 0;
    const transport = createTransport(channel, {
      highWater: 4 * 1024 * 1024,
      timeoutMs: 100,
      pollMs: 50,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    await expect(transport.sendFrame(new Uint8Array([1]))).rejects.toMatchObject({
      code: 'capacity-timeout',
    });
  });

  it('delivers incoming binary frames and ignores strings', () => {
    const channel = new FakeDataChannel();
    const transport = createTransport(channel);
    const frames: Uint8Array[] = [];
    transport.onFrame((frame) => frames.push(frame));

    channel.emitMessage(new Uint8Array([9, 8]));
    channel.emitMessage('text' as unknown as Uint8Array);
    expect(frames).toHaveLength(1);
    expect(Array.from(frames[0])).toEqual([9, 8]);
  });

  it('notifies close listeners on channel close/error', () => {
    const channel = new FakeDataChannel();
    const transport = createTransport(channel);
    const reasons: Array<Error | undefined> = [];
    transport.onClose((reason) => reasons.push(reason));

    channel.emitClosed();
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(TransferTransportError);
    expect(transport.isOpen()).toBe(false);
  });

  it('close is idempotent and leaves the shared channel open by default', async () => {
    const channel = new FakeDataChannel();
    const transport = createTransport(channel);
    await transport.close('done');
    await transport.close('again');

    expect(channel.closeCalls).toBe(0);
    expect(transport.isOpen()).toBe(false);

    const owned = createTransport(new FakeDataChannel(), { closeChannel: true });
    await owned.close('done');
  });

  it('tracks the maximum observed buffered amount', async () => {
    const channel = new FakeDataChannel();
    const transport = createTransport(channel);
    expect(transport.getBufferedAmountMaxObserved()).toBe(0);

    channel.buffered = 1024;
    await transport.sendFrame(new Uint8Array([1, 2, 3]));
    expect(transport.getBufferedAmountMaxObserved()).toBe(1024);

    channel.buffered = 0;
    await transport.sendFrame(new Uint8Array([4]));
    expect(transport.getBufferedAmountMaxObserved()).toBe(1024);
  });
});
