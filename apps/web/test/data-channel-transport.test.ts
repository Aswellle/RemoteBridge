import { describe, expect, it } from 'vitest';
import { TransferTransportError } from '@remotebridge/shared';
import { DataChannelTransport } from '../src/lib/peer/data-channel-transport';

class FakeRTCDataChannel {
  readyState: RTCDataChannelState = 'open';
  binaryType = 'blob';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sent: Array<Uint8Array | ArrayBuffer | string> = [];
  closeCalls = 0;

  private listeners = new Map<string, Set<(event: any) => void>>();

  addEventListener(type: string, handler: (event: any) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(handler);
  }
  removeEventListener(type: string, handler: (event: any) => void): void {
    this.listeners.get(type)?.delete(handler);
  }
  listenerCount(type: string): number { return this.listeners.get(type)?.size ?? 0; }
  send(data: Uint8Array | ArrayBuffer | string): void { this.sent.push(data); }
  close(): void { this.closeCalls++; this.readyState = 'closed'; }

  emit(type: string, event: any): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(event);
  }
}

function asChannel(channel: FakeRTCDataChannel): RTCDataChannel {
  return channel as unknown as RTCDataChannel;
}

describe('DataChannelTransport (web)', () => {
  it('configures the channel and sends frames', async () => {
    const channel = new FakeRTCDataChannel();
    const transport = new DataChannelTransport(asChannel(channel), { sessionId: 's1' });
    expect(channel.binaryType).toBe('arraybuffer');
    expect(channel.bufferedAmountLowThreshold).toBe(2 * 1024 * 1024);
    expect(transport.info.kind).toBe('webrtc-direct');

    const frame = new Uint8Array([1, 2]);
    await transport.sendFrame(frame);
    expect(channel.sent).toEqual([frame]);
  });

  it('receives ArrayBuffer frames and ignores strings', () => {
    const channel = new FakeRTCDataChannel();
    const transport = new DataChannelTransport(asChannel(channel), { sessionId: 's1' });
    const frames: Uint8Array[] = [];
    transport.onFrame((frame) => frames.push(frame));

    channel.emit('message', { data: new Uint8Array([4, 5]).buffer });
    channel.emit('message', { data: 'text' });
    expect(frames).toHaveLength(1);
    expect(Array.from(frames[0])).toEqual([4, 5]);
  });

  it('honors bufferedAmount backpressure, timeout and abort', async () => {
    const channel = new FakeRTCDataChannel();
    channel.bufferedAmount = 8 * 1024 * 1024;
    let sleeps = 0;
    const transport = new DataChannelTransport(asChannel(channel), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      sleep: async () => { sleeps++; channel.bufferedAmount = 0; },
    });
    await transport.sendFrame(new Uint8Array([1]));
    expect(sleeps).toBe(1);

    channel.bufferedAmount = 8 * 1024 * 1024;
    let now = 0;
    const timeout = new DataChannelTransport(asChannel(channel), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      timeoutMs: 100,
      pollMs: 50,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    await expect(timeout.sendFrame(new Uint8Array([1]))).rejects.toMatchObject({ code: 'capacity-timeout' });

    const controller = new AbortController();
    const aborted = new DataChannelTransport(asChannel(channel), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      sleep: async () => controller.abort(),
    });
    await expect(aborted.sendFrame(new Uint8Array([1]), controller.signal)).rejects.toMatchObject({
      code: 'aborted',
    });
  });

  it('rejects oversized frames and failed channels', async () => {
    const channel = new FakeRTCDataChannel();
    const transport = new DataChannelTransport(asChannel(channel), {
      sessionId: 's1',
      maxMessageSize: 1024,
    });
    await expect(transport.sendFrame(new Uint8Array(1025))).rejects.toMatchObject({
      code: 'frame-too-large',
    });

    channel.readyState = 'closed';
    await expect(transport.sendFrame(new Uint8Array([1]))).rejects.toMatchObject({ code: 'closed' });
  });

  it('notifies close and detaches without closing the shared channel', async () => {
    const channel = new FakeRTCDataChannel();
    const transport = new DataChannelTransport(asChannel(channel), { sessionId: 's1' });
    const reasons: Array<Error | undefined> = [];
    transport.onClose((reason) => reasons.push(reason));

    channel.readyState = 'closed';
    channel.emit('close', {});
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(TransferTransportError);

    const other = new DataChannelTransport(asChannel(channel), { sessionId: 's1' });
    await other.close('done');
    expect(channel.closeCalls).toBe(0);
    expect(channel.listenerCount('message')).toBe(0);
  });

  it('tracks the maximum observed buffered amount', async () => {
    const channel = new FakeRTCDataChannel();
    const transport = new DataChannelTransport(asChannel(channel), { sessionId: 's1' });
    expect(transport.getBufferedAmountMaxObserved()).toBe(0);

    channel.bufferedAmount = 2048;
    await transport.sendFrame(new Uint8Array([1, 2]));
    expect(transport.getBufferedAmountMaxObserved()).toBe(2048);

    channel.bufferedAmount = 0;
    await transport.sendFrame(new Uint8Array([3]));
    expect(transport.getBufferedAmountMaxObserved()).toBe(2048);
  });
});
