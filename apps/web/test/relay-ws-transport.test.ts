import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TransferTransportError } from '@remotebridge/shared';
import { RelayWsTransferTransport } from '../src/lib/transfer/relay-ws-transport';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeWebSocket.OPEN;
  bufferedAmount = 0;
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

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  send(data: Uint8Array | ArrayBuffer | string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls++;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatch('close', {});
  }

  dispatch(type: string, event: any): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) {
      handler(event);
    }
  }
}

function asSocket(socket: FakeWebSocket): WebSocket {
  return socket as unknown as WebSocket;
}

beforeAll(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('RelayWsTransferTransport (web)', () => {
  it('describes the legacy relay transport', () => {
    const transport = new RelayWsTransferTransport(asSocket(new FakeWebSocket()), { sessionId: 's1' });
    expect(transport.info).toMatchObject({
      kind: 'websocket-relay',
      sessionId: 's1',
      ordered: true,
      reliable: true,
    });
  });

  it('sends binary frames through the underlying socket', async () => {
    const socket = new FakeWebSocket();
    const transport = new RelayWsTransferTransport(asSocket(socket), { sessionId: 's1' });
    const frame = new Uint8Array([1, 2, 3]);
    await transport.sendFrame(frame);
    expect(socket.sent).toEqual([frame]);
  });

  it('rejects frames above maxMessageSize', async () => {
    const socket = new FakeWebSocket();
    const transport = new RelayWsTransferTransport(asSocket(socket), {
      sessionId: 's1',
      maxMessageSize: 4,
    });
    await expect(transport.sendFrame(new Uint8Array(5))).rejects.toMatchObject({
      code: 'frame-too-large',
    });
    expect(socket.sent).toHaveLength(0);
  });

  it('waits for bufferedAmount to drain before sending', async () => {
    const socket = new FakeWebSocket();
    socket.bufferedAmount = 8 * 1024 * 1024;
    let sleeps = 0;
    const transport = new RelayWsTransferTransport(asSocket(socket), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      sleep: async () => {
        sleeps++;
        socket.bufferedAmount = 0;
      },
    });
    await transport.sendFrame(new Uint8Array([7]));
    expect(sleeps).toBe(1);
    expect(socket.sent).toHaveLength(1);
  });

  it('throws capacity-timeout instead of buffering forever', async () => {
    const socket = new FakeWebSocket();
    socket.bufferedAmount = 8 * 1024 * 1024;
    let now = 0;
    const transport = new RelayWsTransferTransport(asSocket(socket), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      timeoutMs: 100,
      pollMs: 50,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    await expect(transport.sendFrame(new Uint8Array([7]))).rejects.toMatchObject({
      code: 'capacity-timeout',
    });
  });

  it('honors AbortSignal while waiting for capacity', async () => {
    const socket = new FakeWebSocket();
    socket.bufferedAmount = 8 * 1024 * 1024;
    const controller = new AbortController();
    const transport = new RelayWsTransferTransport(asSocket(socket), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      sleep: async () => {
        controller.abort();
      },
    });
    await expect(
      transport.sendFrame(new Uint8Array([7]), controller.signal),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(socket.sent).toHaveLength(0);
  });

  it('notifies close listeners when the control socket closes', async () => {
    const socket = new FakeWebSocket();
    const transport = new RelayWsTransferTransport(asSocket(socket), { sessionId: 's1' });
    const reasons: Array<Error | undefined> = [];
    transport.onClose((reason) => reasons.push(reason));

    socket.close();

    expect(transport.isOpen()).toBe(false);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(TransferTransportError);
    // 底层关闭后应解除自身监听，避免共享控制 socket 上残留订阅
    expect(socket.listenerCount('message')).toBe(0);
    expect(socket.listenerCount('close')).toBe(0);
    await expect(transport.sendFrame(new Uint8Array([1]))).rejects.toMatchObject({
      code: 'closed',
    });
  });

  it('delivers binary frames and ignores control strings', async () => {
    const socket = new FakeWebSocket();
    const transport = new RelayWsTransferTransport(asSocket(socket), { sessionId: 's1' });
    const frames: Uint8Array[] = [];
    const unsubscribe = transport.onFrame((frame) => frames.push(frame));

    socket.dispatch('message', { data: new Uint8Array([5, 6]).buffer });
    socket.dispatch('message', { data: JSON.stringify({ type: 'PING' }) });
    unsubscribe();
    socket.dispatch('message', { data: new Uint8Array([7]).buffer });

    expect(frames).toHaveLength(1);
    expect(Array.from(frames[0])).toEqual([5, 6]);
  });

  it('close is idempotent and does not close the shared control socket', async () => {
    const socket = new FakeWebSocket();
    const transport = new RelayWsTransferTransport(asSocket(socket), { sessionId: 's1' });
    const frames: Uint8Array[] = [];
    transport.onFrame((frame) => frames.push(frame));

    await transport.close('done');
    await transport.close('again');

    expect(socket.closeCalls).toBe(0);
    socket.dispatch('message', { data: new Uint8Array([1]).buffer });
    expect(frames).toHaveLength(0);
  });
});
