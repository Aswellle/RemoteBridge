import { describe, expect, it } from 'vitest';
import type { TransferIdentityV2 } from '../src/transfer/identity';
import { buildTransferAckV2 } from '../src/transfer/identity';
import { TransferSenderV2 } from '../src/transfer/sender';

function identity(overrides: Partial<TransferIdentityV2> = {}): TransferIdentityV2 {
  return {
    protocol: 'rb-transfer',
    protocolVersion: 2,
    transferId: 't-1',
    attemptId: 'a-1',
    sessionId: 'session-1',
    direction: 'client-to-host',
    senderDeviceId: 'client-device',
    receiverDeviceId: 'host-device',
    peerGeneration: 2,
    ...overrides,
  };
}

function ack(overrides: Partial<Parameters<typeof buildTransferAckV2>[0]> = {}, receivedOffset = 4) {
  return buildTransferAckV2({
    identity: identity(),
    ackKind: 'written',
    nextExpectedSeq: 1,
    receivedOffset,
    durableOffset: 0,
    updatedAt: 10,
    ...overrides,
  });
}

function sender(totalSize = 8, extra: Partial<ConstructorParameters<typeof TransferSenderV2>[0]> = {}) {
  return new TransferSenderV2({
    identity: identity(),
    totalSize,
    chunkSize: 4,
    maxInFlightBytes: 8,
    ...extra,
  });
}

describe('TransferSenderV2', () => {
  it('emits sequential frames with matching offset and chunkSeq', () => {
    const s = sender();
    const first = s.nextFrame(new Uint8Array(4));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.frame).toMatchObject({ chunkSeq: 0, offset: 0, eof: false });
    expect(first.eof).toBe(false);

    s.applyAck(ack());
    const second = s.nextFrame(new Uint8Array(4));
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.frame).toMatchObject({ chunkSeq: 1, offset: 4, eof: true });
    expect(second.eof).toBe(true);
  });

  it('blocks when the in-flight window is full and reopens after ACK', () => {
    const chunk = 128 * 1024;
    const s = new TransferSenderV2({
      identity: identity(),
      totalSize: chunk * 3,
      chunkSize: chunk,
      // 低于下限时会被钳制到 256 KiB，正好容纳两个块
      maxInFlightBytes: 1,
    });
    expect(s.state.creditBytes).toBe(256 * 1024);
    expect(s.nextFrame(new Uint8Array(chunk)).ok).toBe(true);
    expect(s.nextFrame(new Uint8Array(chunk)).ok).toBe(true);
    expect(s.nextFrame(new Uint8Array(chunk))).toMatchObject({
      ok: false, code: 'SEND_WINDOW_FULL',
    });

    s.applyAck(ack({}, chunk));
    expect(s.nextFrame(new Uint8Array(chunk))).toMatchObject({ ok: true, eof: true });
  });

  it('rejects oversize chunks and writes past the total size', () => {
    const s = sender(8);
    expect(s.nextFrame(new Uint8Array(5))).toMatchObject({ ok: false, code: 'FRAME_TOO_LARGE' });
    expect(s.nextFrame(new Uint8Array(4)).ok).toBe(true);
    expect(s.nextFrame(new Uint8Array(8))).toMatchObject({ ok: false, code: 'FRAME_TOO_LARGE' });
    const s2 = sender(6, { chunkSize: 4 });
    expect(s2.nextFrame(new Uint8Array(4)).ok).toBe(true);
    expect(s2.nextFrame(new Uint8Array(4))).toMatchObject({ ok: false, code: 'OFFSET_OUT_OF_RANGE' });
  });

  it('ignores stale ACKs from other attempts or generations', () => {
    const s = sender();
    s.nextFrame(new Uint8Array(4));
    expect(s.applyAck(ack({ identity: identity({ attemptId: 'a-2' }) })))
      .toMatchObject({ accepted: false, ackedBytes: 0 });
    expect(s.applyAck(ack({ identity: identity({ peerGeneration: 3 }) })))
      .toMatchObject({ accepted: false, ackedBytes: 0 });
    expect(s.state.inFlightBytes).toBe(4);
    expect(s.applyAck(ack({}, 4))).toMatchObject({ accepted: true, ackedBytes: 4 });
  });

  it('rejects ACKs that confirm more than was sent', () => {
    const s = sender(16);
    s.nextFrame(new Uint8Array(4));
    expect(() => s.applyAck(ack({}, 8))).toThrow();
  });

  it('does not move backwards on a duplicate ACK', () => {
    const s = sender(16);
    s.nextFrame(new Uint8Array(4));
    s.nextFrame(new Uint8Array(4));
    s.applyAck(ack({}, 8));
    expect(s.applyAck(ack({}, 4))).toMatchObject({ accepted: false, ackedBytes: 0 });
    expect(s.state.ackedOffset).toBe(8);
  });

  it('reports full acknowledgement only after eof is acked', () => {
    const s = sender(4);
    const frame = s.nextFrame(new Uint8Array(4));
    expect(frame).toMatchObject({ ok: true, eof: true });
    expect(s.isFullyAcked()).toBe(false);
    s.applyAck(ack({}, 4));
    expect(s.isFullyAcked()).toBe(true);
  });

  it('resumes from a receiver checkpoint', () => {
    const s = sender(8, { startOffset: 4, startChunkSeq: 1 });
    expect(s.state).toMatchObject({ offset: 4, ackedOffset: 4, chunkSeq: 1 });
    const frame = s.nextFrame(new Uint8Array(4));
    expect(frame.ok).toBe(true);
    if (!frame.ok) return;
    expect(frame.frame).toMatchObject({ chunkSeq: 1, offset: 4, eof: true });
  });

  it('clamps receiver-announced credit to the configured window', () => {
    const s = sender(16, { maxInFlightBytes: 4 * 1024 * 1024 });
    s.setCredit(1024 * 1024);
    expect(s.state.creditBytes).toBe(1024 * 1024);
    s.setCredit(1024 * 1024 * 1024);
    expect(s.state.creditBytes).toBe(4 * 1024 * 1024);
  });

  it('sends a single empty eof frame for an empty file', () => {
    const s = sender(0);
    // 零字节文件仍需发送末尾空 eof 帧，因此 hasPendingBytes 必须为 true
    expect(s.hasPendingBytes).toBe(true);
    const frame = s.nextFrame(new Uint8Array(0));
    expect(frame).toMatchObject({ ok: true, eof: true });
    expect(s.hasPendingBytes).toBe(false);
    expect(s.nextFrame(new Uint8Array(0))).toMatchObject({ ok: false, code: 'FRAME_OUT_OF_ORDER' });
  });
});
