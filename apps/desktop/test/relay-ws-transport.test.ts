import { describe, expect, it } from 'vitest';
import { TransferTransportError } from '@remotebridge/shared';
import type { RelayClient } from '../src/main/ws-client/client';
import { RelayWsTransferTransport } from '../src/main/ws-client/relay-ws-transport';

class FakeRelayClient {
  connected = true;
  buffered = 0;
  sent: Buffer[] = [];
  binaryHandlers: Array<(data: Buffer) => void> = [];
  closeHandlers: Array<(error?: Error) => void> = [];

  isConnected(): boolean {
    return this.connected;
  }

  getBufferedAmount(): number {
    return this.buffered;
  }

  sendRaw(buffer: Buffer): boolean {
    if (!this.connected) return false;
    this.sent.push(buffer);
    return true;
  }

  onBinary(handler: (data: Buffer) => void): void {
    this.binaryHandlers.push(handler);
  }

  offBinary(handler: (data: Buffer) => void): void {
    const idx = this.binaryHandlers.indexOf(handler);
    if (idx >= 0) this.binaryHandlers.splice(idx, 1);
  }

  onConnectionClose(handler: (error?: Error) => void): () => void {
    this.closeHandlers.push(handler);
    return () => {
      const idx = this.closeHandlers.indexOf(handler);
      if (idx >= 0) this.closeHandlers.splice(idx, 1);
    };
  }

  emitBinary(data: Buffer): void {
    for (const handler of [...this.binaryHandlers]) handler(data);
  }

  emitClose(error?: Error): void {
    for (const handler of [...this.closeHandlers]) handler(error);
  }
}

function asClient(client: FakeRelayClient): RelayClient {
  return client as unknown as RelayClient;
}

describe('RelayWsTransferTransport (desktop)', () => {
  it('describes the legacy relay transport', () => {
    const transport = new RelayWsTransferTransport(asClient(new FakeRelayClient()), {
      sessionId: '',
    });
    expect(transport.info).toMatchObject({
      kind: 'websocket-relay',
      sessionId: '',
      ordered: true,
      reliable: true,
    });
  });

  it('sends frames through RelayClient.sendRaw', async () => {
    const client = new FakeRelayClient();
    const transport = new RelayWsTransferTransport(asClient(client), { sessionId: 's1' });
    await transport.sendFrame(new Uint8Array([1, 2, 3]));
    expect(client.sent).toHaveLength(1);
    expect(Array.from(client.sent[0])).toEqual([1, 2, 3]);
  });

  it('rejects frames above maxMessageSize', async () => {
    const client = new FakeRelayClient();
    const transport = new RelayWsTransferTransport(asClient(client), {
      sessionId: 's1',
      maxMessageSize: 2,
    });
    await expect(transport.sendFrame(new Uint8Array(3))).rejects.toMatchObject({
      code: 'frame-too-large',
    });
    expect(client.sent).toHaveLength(0);
  });

  it('waits for bufferedAmount to drain', async () => {
    const client = new FakeRelayClient();
    client.buffered = 8 * 1024 * 1024;
    let sleeps = 0;
    const transport = new RelayWsTransferTransport(asClient(client), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      sleep: async () => {
        sleeps++;
        client.buffered = 0;
      },
    });
    await transport.sendFrame(new Uint8Array([9]));
    expect(sleeps).toBe(1);
    expect(client.sent).toHaveLength(1);
  });

  it('throws capacity-timeout when the buffer never drains', async () => {
    const client = new FakeRelayClient();
    client.buffered = 8 * 1024 * 1024;
    let now = 0;
    const transport = new RelayWsTransferTransport(asClient(client), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      timeoutMs: 100,
      pollMs: 50,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    await expect(transport.sendFrame(new Uint8Array([9]))).rejects.toMatchObject({
      code: 'capacity-timeout',
    });
    expect(client.sent).toHaveLength(0);
  });

  it('honors AbortSignal while waiting for capacity', async () => {
    const client = new FakeRelayClient();
    client.buffered = 8 * 1024 * 1024;
    const controller = new AbortController();
    const transport = new RelayWsTransferTransport(asClient(client), {
      sessionId: 's1',
      highWater: 4 * 1024 * 1024,
      sleep: async () => {
        controller.abort();
      },
    });
    await expect(
      transport.sendFrame(new Uint8Array([9]), controller.signal),
    ).rejects.toMatchObject({ code: 'aborted' });
  });

  it('fails closed when the underlying connection drops', async () => {
    const client = new FakeRelayClient();
    client.connected = false;
    const transport = new RelayWsTransferTransport(asClient(client), { sessionId: 's1' });
    const reasons: Array<Error | undefined> = [];
    transport.onClose((reason) => reasons.push(reason));

    await expect(transport.sendFrame(new Uint8Array([1]))).rejects.toMatchObject({
      code: 'closed',
    });

    client.emitClose(new Error('socket closed'));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(TransferTransportError);
    // 底层断开后适配器应自行解除 onBinary/关闭订阅
    expect(client.binaryHandlers).toHaveLength(0);
    expect(client.closeHandlers).toHaveLength(0);
  });

  it('delivers incoming binary frames and supports unsubscribe', () => {
    const client = new FakeRelayClient();
    const transport = new RelayWsTransferTransport(asClient(client), { sessionId: 's1' });
    const frames: Uint8Array[] = [];
    const unsubscribe = transport.onFrame((frame) => frames.push(frame));

    client.emitBinary(Buffer.from([4, 5]));
    unsubscribe();
    client.emitBinary(Buffer.from([6]));

    expect(frames).toHaveLength(1);
    expect(Array.from(frames[0])).toEqual([4, 5]);
  });

  it('close detaches subscriptions without disconnecting the control client', async () => {
    const client = new FakeRelayClient();
    const transport = new RelayWsTransferTransport(asClient(client), { sessionId: 's1' });
    const frames: Uint8Array[] = [];
    transport.onFrame((frame) => frames.push(frame));
    expect(client.binaryHandlers).toHaveLength(1);
    expect(client.closeHandlers).toHaveLength(1);

    await transport.close('done');
    await transport.close('again');

    expect(client.binaryHandlers).toHaveLength(0);
    expect(client.closeHandlers).toHaveLength(0);
    expect(client.connected).toBe(true);
    client.emitBinary(Buffer.from([1]));
    expect(frames).toHaveLength(0);
  });
});
