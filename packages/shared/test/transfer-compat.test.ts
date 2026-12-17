import { describe, expect, it } from 'vitest';
import { encodeP2pFrame } from '../src/transfer/p2p-frame-codec';
import {
  TRANSFER_VERSION_MATRIX,
  UnsupportedTransferFrameError,
  decodeTransferFrameByVersion,
  detectTransferFrameKind,
  negotiateTransferVersion,
} from '../src/transfer/compat';
import { encodeTransferFrameV2 } from '../src/transfer/frame-v2';

const v1Frame = encodeP2pFrame({
  kind: 'upload',
  transferId: 'u-1',
  seq: 0,
  eof: true,
  data: new Uint8Array(0),
});

const v2Frame = encodeTransferFrameV2({
  kind: 'data',
  transferId: 'u-1',
  attemptId: 'a-1',
  peerGeneration: 1,
  attemptSeq: 0,
  chunkSeq: 0,
  offset: 0,
  eof: true,
  payload: new Uint8Array([1, 2]),
});

describe('transfer version compat', () => {
  it('detects v1 and v2 frames by their header', () => {
    expect(detectTransferFrameKind(v2Frame)).toEqual({ family: 'v2', version: 2 });
    expect(detectTransferFrameKind(v1Frame)).toEqual({ family: 'p2p-v1', version: 1 });
    expect(detectTransferFrameKind(new Uint8Array([9, 9, 9]))).toEqual({ family: 'unknown' });
    expect(detectTransferFrameKind(new Uint8Array(0))).toEqual({ family: 'unknown' });
  });

  it('negotiates the highest common version', () => {
    expect(negotiateTransferVersion([1, 2], [1, 2])).toBe(2);
    expect(negotiateTransferVersion([1, 2], [1])).toBe(1);
    expect(negotiateTransferVersion([2], [1, 2])).toBe(2);
    // 旧客户端不报版本 → 按 v1
    expect(negotiateTransferVersion([1, 2], null)).toBe(1);
    expect(negotiateTransferVersion([1, 2], undefined)).toBe(1);
    // 无交集时回落到 v1
    expect(negotiateTransferVersion([2], [3])).toBe(1);
    // 忽略未知版本
    expect(negotiateTransferVersion([1, 2, 9], [2, 9])).toBe(2);
  });

  it('decodes either version by dispatch', () => {
    const decodedV2 = decodeTransferFrameByVersion(v2Frame);
    expect(decodedV2.version).toBe(2);
    expect(decodedV2.frame).toMatchObject({ kind: 'data' });

    const decodedV1 = decodeTransferFrameByVersion(v1Frame);
    expect(decodedV1.version).toBe(1);
    expect(decodedV1.frame).toMatchObject({ kind: 'upload' });
  });

  it('rejects unknown frames with a stable error code', () => {
    const err = (() => {
      try {
        decodeTransferFrameByVersion(new Uint8Array([9, 9, 9]));
      } catch (e) {
        return e as UnsupportedTransferFrameError;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(UnsupportedTransferFrameError);
    expect(err?.code).toBe('UNKNOWN_FRAME_VERSION');
  });

  it('documents the compatibility matrix', () => {
    expect(TRANSFER_VERSION_MATRIX[1].acks).toBe('none');
    expect(TRANSFER_VERSION_MATRIX[2].acks).toContain('checkpointed');
    expect(TRANSFER_VERSION_MATRIX[2].checkpoint).toBe('journal');
  });
});
