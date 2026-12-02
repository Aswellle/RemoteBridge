import { describe, it, expect } from 'vitest';
import {
  BaseTransferTransport,
  TransferTransportError,
  type TransferTransportInfo,
} from '../src/transfer/transport';

class MemoryTransport extends BaseTransferTransport {
  readonly info: TransferTransportInfo = {
    kind: 'websocket-relay',
    sessionId: 'session-1',
    maxMessageSize: 1024,
    ordered: true,
    reliable: true,
  };

  open = true;
  buffered = 0;
  sent: Uint8Array[] = [];
  closeCalls = 0;

  isOpen(): boolean {
    return this.open;
  }

  getBufferedAmount(): number {
    return this.buffered;
  }

  async waitForCapacity(_requiredBytes: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new TransferTransportError('aborted', '等待发送容量已中止');
    }
    if (!this.open) {
      throw new TransferTransportError('closed', '连接已关闭');
    }
  }

  async sendFrame(frame: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (frame.byteLength > this.info.maxMessageSize) {
      throw new TransferTransportError('frame-too-large', '帧超过最大值');
    }
    await this.waitForCapacity(frame.byteLength, signal);
    this.sent.push(frame);
  }

  protected onCloseTransport(): void {
    this.closeCalls++;
  }

  receive(frame: Uint8Array): void {
    this.emitFrame(frame);
  }

  drop(reason?: Error): void {
    this.emitClose(reason);
  }
}

describe('TransferTransport contract', () => {
  it('exposes immutable transport capabilities', () => {
    const transport = new MemoryTransport();
    expect(transport.info.kind).toBe('websocket-relay');
    expect(transport.info.ordered).toBe(true);
    expect(transport.info.reliable).toBe(true);
  });

  it('rejects frames above maxMessageSize', async () => {
    const transport = new MemoryTransport();
    await expect(transport.sendFrame(new Uint8Array(1025))).rejects.toMatchObject({
      code: 'frame-too-large',
    });
    expect(transport.sent).toHaveLength(0);
  });

  it('aborts send waits through AbortSignal', async () => {
    const transport = new MemoryTransport();
    const controller = new AbortController();
    controller.abort();
    await expect(
      transport.sendFrame(new Uint8Array(4), controller.signal),
    ).rejects.toMatchObject({ code: 'aborted' });
  });

  it('delivers frames only to active subscribers', () => {
    const transport = new MemoryTransport();
    const seen: Uint8Array[] = [];
    const unsubscribe = transport.onFrame((frame) => seen.push(frame));
    transport.receive(new Uint8Array([1, 2, 3]));
    unsubscribe();
    transport.receive(new Uint8Array([4]));
    expect(seen).toHaveLength(1);
    expect(Array.from(seen[0])).toEqual([1, 2, 3]);
  });

  it('closes idempotently and notifies close listeners once', async () => {
    const transport = new MemoryTransport();
    const reasons: Array<Error | undefined> = [];
    transport.onClose((reason) => reasons.push(reason));

    await transport.close('user closed');
    await transport.close('second close');

    expect(transport.closeCalls).toBe(1);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(TransferTransportError);
    expect((reasons[0] as TransferTransportError).code).toBe('closed');
  });

  it('ignores events after the underlying transport closes', () => {
    const transport = new MemoryTransport();
    const frames: Uint8Array[] = [];
    transport.onFrame((frame) => frames.push(frame));

    transport.drop(new Error('socket closed'));
    transport.receive(new Uint8Array([9]));

    expect(frames).toHaveLength(0);
  });

  it('notifies late close subscribers asynchronously', async () => {
    const transport = new MemoryTransport();
    transport.drop(new Error('socket closed'));

    const reasons: Array<Error | undefined> = [];
    transport.onClose((reason) => reasons.push(reason));
    expect(reasons).toHaveLength(0);
    await Promise.resolve();
    expect(reasons).toHaveLength(1);
  });
});
