import { describe, expect, it } from 'vitest';
import { InvalidBinaryFrameError } from '../src/protocol/errors';
import { crc32c } from '../src/transfer/crc32c';
import {
  buildTransferAckV2,
  validateTransferAckV2,
  validateTransferIdentityV2,
  validateTransferManifestV2,
  type TransferIdentityV2,
  type TransferManifestV2,
} from '../src/transfer/identity';
import {
  TRANSFER_FRAME_V2_MAGIC,
  TRANSFER_FRAME_V2_MAX_BYTES,
  checkFrameV2Identity,
  decodeTransferFrameV2,
  encodeTransferFrameV2,
  isTransferFrameV2,
  type TransferDataFrameV2,
  type TransferFrameV2,
} from '../src/transfer/frame-v2';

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

function manifest(overrides: Partial<TransferManifestV2> = {}): TransferManifestV2 {
  return {
    identity: identity(),
    fileName: 'report.txt',
    mimeType: 'text/plain',
    totalSize: 12,
    sourceFingerprint: 'size=12;mtime=1700000000000',
    chunkSizeHint: 256 * 1024,
    resumable: true,
    expiresAt: 1_700_000_600_000,
    ...overrides,
  };
}

function dataFrame(overrides: Partial<TransferDataFrameV2> = {}): TransferDataFrameV2 {
  return {
    kind: 'data',
    transferId: 't-1',
    attemptId: 'a-1',
    peerGeneration: 3,
    attemptSeq: 0,
    chunkSeq: 0,
    offset: 0,
    eof: false,
    payload: new Uint8Array([1, 2, 3]),
    ...overrides,
  };
}

describe('crc32c', () => {
  it('matches the Castagnoli reference vector', () => {
    // "123456789" -> 0xE3069283（RFC 3720 附录 B）
    expect(crc32c(new TextEncoder().encode('123456789'))).toBe(0xe3069283);
    expect(crc32c(new Uint8Array(0))).toBe(0);
  });
});

describe('TransferIdentityV2 / ManifestV2 / AckV2 validation', () => {
  it('accepts a well-formed identity and rejects wrong protocol/version', () => {
    expect(validateTransferIdentityV2(identity())).toMatchObject({
      protocol: 'rb-transfer',
      protocolVersion: 2,
      transferId: 't-1',
    });
    expect(() => validateTransferIdentityV2({ ...identity(), protocol: 'other' })).toThrow();
    expect(() => validateTransferIdentityV2({ ...identity(), protocolVersion: 1 })).toThrow();
    expect(() => validateTransferIdentityV2({ ...identity(), transferId: 'bad id!' })).toThrow();
    expect(() => validateTransferIdentityV2({ ...identity(), direction: 'sideways' })).toThrow();
  });

  it('rejects path-like file names and out-of-range chunk hints', () => {
    expect(() => validateTransferManifestV2(manifest({ fileName: '../escape.txt' }))).toThrow();
    expect(() => validateTransferManifestV2(manifest({ fileName: 'a\\b.txt' }))).toThrow();
    expect(() => validateTransferManifestV2(manifest({ chunkSizeHint: 1024 }))).toThrow();
    expect(() => validateTransferManifestV2(manifest({ chunkSizeHint: 2 * 1024 * 1024 }))).toThrow();
    expect(validateTransferManifestV2(manifest({ contentSha256: 'AB'.repeat(32) })).contentSha256)
      .toBe('ab'.repeat(32));
  });

  it('requires durableOffset <= receivedOffset in ACKs', () => {
    const ack = buildTransferAckV2({
      identity: identity(),
      ackKind: 'checkpointed',
      nextExpectedSeq: 4,
      receivedOffset: 1024,
      durableOffset: 1024,
      updatedAt: 1,
    });
    expect(ack).toMatchObject({ ackKind: 'checkpointed', durableOffset: 1024 });
    expect(() => validateTransferAckV2({ ...ack, durableOffset: 2048 })).toThrow();
    expect(() => validateTransferAckV2({ ...ack, ackKind: 'finished' })).toThrow();
  });
});

describe('Transfer frame v2 codec', () => {
  it('roundtrips a data frame and detects corruption via CRC32C', () => {
    const frame = dataFrame({ chunkSeq: 7, offset: 1024, payload: new Uint8Array([9, 8, 7]) });
    const encoded = encodeTransferFrameV2(frame);
    expect(isTransferFrameV2(encoded)).toBe(true);
    const decoded = decodeTransferFrameV2(encoded);
    expect(decoded).toMatchObject({
      kind: 'data',
      transferId: 't-1',
      attemptId: 'a-1',
      peerGeneration: 3,
      chunkSeq: 7,
      offset: 1024,
      eof: false,
    });
    expect(Array.from((decoded as TransferDataFrameV2).payload)).toEqual([9, 8, 7]);

    const corrupted = encoded.slice();
    corrupted[corrupted.length - 1] ^= 0xff;
    expect(() => decodeTransferFrameV2(corrupted)).toThrow(InvalidBinaryFrameError);
  });

  it('roundtrips manifest and ack frames', () => {
    const manifestFrame: TransferFrameV2 = {
      kind: 'manifest',
      transferId: 't-1',
      attemptId: 'a-1',
      peerGeneration: 3,
      attemptSeq: 0,
      manifest: manifest(),
    };
    const decodedManifest = decodeTransferFrameV2(encodeTransferFrameV2(manifestFrame));
    expect(decodedManifest.kind).toBe('manifest');
    if (decodedManifest.kind === 'manifest') {
      expect(decodedManifest.manifest).toEqual(manifest());
    }

    const ackFrame: TransferFrameV2 = {
      kind: 'ack',
      transferId: 't-1',
      attemptId: 'a-1',
      peerGeneration: 3,
      attemptSeq: 0,
      ack: buildTransferAckV2({
        identity: identity(),
        ackKind: 'written',
        nextExpectedSeq: 3,
        receivedOffset: 768,
        durableOffset: 0,
        updatedAt: 5,
      }),
    };
    const decodedAck = decodeTransferFrameV2(encodeTransferFrameV2(ackFrame));
    expect(decodedAck.kind).toBe('ack');
    if (decodedAck.kind === 'ack') {
      expect(decodedAck.ack).toMatchObject({ ackKind: 'written', receivedOffset: 768 });
    }
  });

  it('roundtrips an empty eof data frame', () => {
    const decoded = decodeTransferFrameV2(encodeTransferFrameV2(dataFrame({
      payload: new Uint8Array(0),
      eof: true,
    })));
    expect(decoded.kind).toBe('data');
    if (decoded.kind === 'data') {
      expect(decoded.eof).toBe(true);
      expect(decoded.payload).toHaveLength(0);
    }
  });

  it('rejects bad magic, version, kind and flags', () => {
    const encoded = encodeTransferFrameV2(dataFrame());
    const badMagic = encoded.slice();
    badMagic[0] = 0;
    expect(() => decodeTransferFrameV2(badMagic)).toThrow(InvalidBinaryFrameError);
    expect(isTransferFrameV2(badMagic)).toBe(false);

    const badVersion = encoded.slice();
    badVersion[2] = 3;
    expect(() => decodeTransferFrameV2(badVersion)).toThrow(InvalidBinaryFrameError);

    const badKind = encoded.slice();
    badKind[3] = 9;
    expect(() => decodeTransferFrameV2(badKind)).toThrow(InvalidBinaryFrameError);

    const badFlags = encoded.slice();
    badFlags[4] = 0b10;
    expect(() => decodeTransferFrameV2(badFlags)).toThrow(InvalidBinaryFrameError);
  });

  it('rejects truncated frames, trailing bytes and length overruns', () => {
    const encoded = encodeTransferFrameV2(dataFrame());
    expect(() => decodeTransferFrameV2(encoded.slice(0, encoded.length - 1)))
      .toThrow(InvalidBinaryFrameError);
    const trailing = new Uint8Array(encoded.length + 1);
    trailing.set(encoded);
    expect(() => decodeTransferFrameV2(trailing)).toThrow(InvalidBinaryFrameError);

    // payloadLength 被改大：长度校验必须先于内存分配失败
    const overrun = encoded.slice();
    const view = new DataView(overrun.buffer);
    // 头部长度 = 2+1+1+1+1+1 + 3(transferId) + 3(attemptId) + 4+4+4+8 = 33
    view.setUint32(33, 0xffff);
    expect(() => decodeTransferFrameV2(overrun)).toThrow(InvalidBinaryFrameError);

    // 超过硬上限
    expect(() => decodeTransferFrameV2(new Uint8Array(TRANSFER_FRAME_V2_MAX_BYTES + 1)))
      .toThrow(InvalidBinaryFrameError);
  });

  it('rejects identity mismatch between frame header and embedded manifest/ack', () => {
    expect(() => encodeTransferFrameV2({
      kind: 'manifest',
      transferId: 't-1',
      attemptId: 'other',
      peerGeneration: 3,
      attemptSeq: 0,
      manifest: manifest(),
    })).toThrow(InvalidBinaryFrameError);

    expect(() => encodeTransferFrameV2({
      kind: 'ack',
      transferId: 'other',
      attemptId: 'a-1',
      peerGeneration: 3,
      attemptSeq: 0,
      ack: buildTransferAckV2({
        identity: identity(),
        ackKind: 'received',
        nextExpectedSeq: 0,
        receivedOffset: 0,
        durableOffset: 0,
      }),
    })).toThrow(InvalidBinaryFrameError);
  });

  it('rejects eof on non-data frames and empty non-eof payloads', () => {
    expect(() => encodeTransferFrameV2(dataFrame({ payload: new Uint8Array(0), eof: false })))
      .toThrow(InvalidBinaryFrameError);
    const encodedManifest = encodeTransferFrameV2({
      kind: 'manifest',
      transferId: 't-1',
      attemptId: 'a-1',
      peerGeneration: 3,
      attemptSeq: 0,
      manifest: manifest(),
    });
    const eofManifest = encodedManifest.slice();
    eofManifest[4] |= 0b01;
    expect(() => decodeTransferFrameV2(eofManifest)).toThrow(InvalidBinaryFrameError);
  });

  it('checks frame identity against the active attempt', () => {
    const frame = dataFrame();
    expect(checkFrameV2Identity(frame, {
      transferId: 't-1', attemptId: 'a-1', peerGeneration: 3,
    })).toBeNull();
    expect(checkFrameV2Identity(frame, {
      transferId: 't-2', attemptId: 'a-1', peerGeneration: 3,
    })).toBe('TRANSFER_ID_MISMATCH');
    expect(checkFrameV2Identity(frame, {
      transferId: 't-1', attemptId: 'a-2', peerGeneration: 3,
    })).toBe('ATTEMPT_MISMATCH');
    expect(checkFrameV2Identity(frame, {
      transferId: 't-1', attemptId: 'a-1', peerGeneration: 4,
    })).toBe('GENERATION_MISMATCH');
  });

  it('keeps v1 and v2 distinguishable by magic', () => {
    const v2 = encodeTransferFrameV2(dataFrame());
    expect(v2[0]).toBe(TRANSFER_FRAME_V2_MAGIC >> 8);
    expect(v2[1]).toBe(TRANSFER_FRAME_V2_MAGIC & 0xff);
    expect(isTransferFrameV2(new Uint8Array([1, 2, 0, 0]))).toBe(false);
  });
});
