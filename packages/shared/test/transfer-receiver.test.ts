import { describe, expect, it } from 'vitest';
import type { TransferIdentityV2 } from '../src/transfer/identity';
import type { TransferDataFrameV2 } from '../src/transfer/frame-v2';
import { TransferReceiverV2 } from '../src/transfer/receiver';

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
    peerGeneration: 3,
    ...overrides,
  };
}

function frame(overrides: Partial<TransferDataFrameV2> = {}): TransferDataFrameV2 {
  return {
    kind: 'data',
    transferId: 't-1',
    attemptId: 'a-1',
    peerGeneration: 3,
    attemptSeq: 0,
    chunkSeq: 0,
    offset: 0,
    eof: false,
    payload: new Uint8Array([1, 2, 3, 4]),
    ...overrides,
  };
}

function receiver(totalSize = 8, extra: Partial<ConstructorParameters<typeof TransferReceiverV2>[0]> = {}) {
  return new TransferReceiverV2({ identity: identity(), totalSize, now: () => 100, ...extra });
}

describe('TransferReceiverV2', () => {
  it('accepts sequential chunks and tracks offsets', () => {
    const r = receiver();
    expect(r.accept(frame({ chunkSeq: 0, offset: 0 }))).toMatchObject({ accepted: true, duplicate: false });
    expect(r.accept(frame({ chunkSeq: 1, offset: 4, eof: true }))).toMatchObject({ accepted: true });
    expect(r.state).toMatchObject({ receivedOffset: 8, expectedSeq: 2, eofSeen: true });
    expect(r.isFullyWritten()).toBe(false);
    r.markWritten(8);
    expect(r.isFullyWritten()).toBe(true);
  });

  it('rejects frames from another attempt, transfer or peer generation', () => {
    const r = receiver();
    expect(r.accept(frame({ attemptId: 'a-2' }))).toMatchObject({ accepted: false, code: 'ATTEMPT_MISMATCH' });
    expect(r.accept(frame({ transferId: 't-2' }))).toMatchObject({ accepted: false, code: 'TRANSFER_ID_MISMATCH' });
    expect(r.accept(frame({ peerGeneration: 4 }))).toMatchObject({ accepted: false, code: 'GENERATION_MISMATCH' });
    expect(r.state.receivedOffset).toBe(0);
  });

  it('rejects out-of-order, overlapping and over-long frames', () => {
    const r = receiver();
    r.accept(frame({ chunkSeq: 0, offset: 0 }));
    expect(r.accept(frame({ chunkSeq: 2, offset: 4 }))).toMatchObject({
      accepted: false, code: 'FRAME_OUT_OF_ORDER',
    });
    expect(r.accept(frame({ chunkSeq: 1, offset: 2 }))).toMatchObject({
      accepted: false, code: 'FRAME_OVERLAP',
    });
    expect(r.accept(frame({ chunkSeq: 1, offset: 4, payload: new Uint8Array(6) }))).toMatchObject({
      accepted: false, code: 'OFFSET_OUT_OF_RANGE',
    });
  });

  it('acks duplicates idempotently without advancing offsets', () => {
    const r = receiver();
    r.accept(frame({ chunkSeq: 0, offset: 0 }));
    const duplicate = r.accept(frame({ chunkSeq: 0, offset: 0 }));
    expect(duplicate).toMatchObject({ accepted: true, duplicate: true });
    expect(r.state).toMatchObject({ receivedOffset: 4, expectedSeq: 1 });

    // 重复帧声称的范围超出已接收范围 → 拒绝
    const bad = r.accept(frame({ chunkSeq: 0, offset: 0, payload: new Uint8Array(6) }));
    expect(bad).toMatchObject({ accepted: false, code: 'FRAME_OVERLAP' });
  });

  it('rejects data after eof and mismatched eof byte count', () => {
    const r = receiver(4);
    expect(r.accept(frame({ payload: new Uint8Array(2), eof: true }))).toMatchObject({
      accepted: false, code: 'OFFSET_OUT_OF_RANGE',
    });
    // 被拒绝的 eof 不能推进序号/偏移或设置 eofSeen，否则后续正确帧也会被拒
    expect(r.state).toMatchObject({ expectedSeq: 0, receivedOffset: 0, eofSeen: false });
    const ok = receiver(4);
    ok.accept(frame({ payload: new Uint8Array(4), eof: true }));
    expect(ok.accept(frame({ chunkSeq: 1, offset: 4, payload: new Uint8Array(0), eof: true })))
      .toMatchObject({ accepted: false, code: 'FRAME_OUT_OF_ORDER' });
  });

  it('separates received, written and durable offsets in ACKs', () => {
    const r = receiver(8);
    r.accept(frame({ chunkSeq: 0, offset: 0 }));
    const received = r.nextAck('received');
    expect(received).toMatchObject({ ackKind: 'received', receivedOffset: 4, durableOffset: 0 });

    r.markWritten(4);
    const written = r.nextAck('written');
    expect(written).toMatchObject({ receivedOffset: 4, durableOffset: 0 });

    r.markCheckpointed(4);
    const checkpointed = r.nextAck('checkpointed');
    expect(checkpointed).toMatchObject({ ackKind: 'checkpointed', durableOffset: 4, nextExpectedSeq: 1 });
  });

  it('refuses inconsistent write/checkpoint bookkeeping', () => {
    const r = receiver(8);
    r.accept(frame({ chunkSeq: 0, offset: 0 }));
    expect(() => r.markWritten(8)).toThrow();
    r.markWritten(4);
    expect(() => r.markCheckpointed(8)).toThrow();
    r.markCheckpointed(4);
    expect(() => r.markCheckpointed(2)).toThrow();
  });

  it('resumes from a durable checkpoint', () => {
    const r = receiver(8, { durableOffset: 4, nextExpectedSeq: 1 });
    expect(r.state).toMatchObject({ receivedOffset: 4, expectedSeq: 1, durableOffset: 4 });
    expect(r.accept(frame({ chunkSeq: 0, offset: 0 }))).toMatchObject({ accepted: true, duplicate: true });
    expect(r.accept(frame({ chunkSeq: 1, offset: 4, eof: true }))).toMatchObject({ accepted: true });
    expect(r.state.receivedOffset).toBe(8);
  });
});
