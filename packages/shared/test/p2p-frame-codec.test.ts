import { describe, expect, it } from 'vitest';
import { InvalidBinaryFrameError } from '../src/protocol/errors';
import {
  P2P_FRAME_VERSION,
  decodeP2pFrame,
  encodeP2pFrame,
  type P2pFrame,
} from '../src/transfer/p2p-frame-codec';

function downloadFrame(overrides: Partial<P2pFrame> = {}): P2pFrame {
  return {
    kind: 'download',
    transferId: 'transfer_1',
    seq: 0,
    eof: false,
    data: new Uint8Array([1, 2, 3]),
    meta: {
      totalSize: 12,
      rangeStart: 0,
      rangeEnd: 11,
      contentType: 'application/octet-stream',
      fileName: '报告 2026.txt',
    },
    ...overrides,
  };
}

describe('P2P frame codec', () => {
  it('roundtrips the first download frame with metadata', () => {
    const frame = downloadFrame();
    const decoded = decodeP2pFrame(encodeP2pFrame(frame));
    expect(decoded).toMatchObject({
      kind: 'download',
      transferId: 'transfer_1',
      seq: 0,
      eof: false,
    });
    expect(Array.from(decoded.data)).toEqual([1, 2, 3]);
    expect(decoded.meta).toEqual(frame.meta);
  });

  it('roundtrips an optional etag in download metadata', () => {
    const frame = downloadFrame({
      meta: {
        totalSize: 12,
        rangeStart: 0,
        rangeEnd: 11,
        contentType: 'text/plain',
        fileName: 'a.txt',
        etag: '"12-1700000000000"',
      },
    });
    const decoded = decodeP2pFrame(encodeP2pFrame(frame));
    expect(decoded.meta?.etag).toBe('"12-1700000000000"');
    // 无 etag 的旧帧仍可解码
    const plain = decodeP2pFrame(encodeP2pFrame(downloadFrame()));
    expect(plain.meta?.etag).toBeUndefined();
  });

  it('rejects an etag flag without metadata', () => {
    const encoded = encodeP2pFrame({
      kind: 'upload',
      transferId: 'u-1',
      seq: 1,
      eof: false,
      data: new Uint8Array([1]),
    });
    const bad = encoded.slice();
    bad[2] |= 0b100;
    expect(() => decodeP2pFrame(bad)).toThrow(InvalidBinaryFrameError);
  });

  it('roundtrips upload frames and an empty eof frame', () => {
    const upload: P2pFrame = {
      kind: 'upload',
      transferId: 'u-1',
      seq: 42,
      eof: true,
      data: new Uint8Array(0),
    };
    const decoded = decodeP2pFrame(encodeP2pFrame(upload));
    expect(decoded).toMatchObject({ kind: 'upload', seq: 42, eof: true });
    expect(decoded.data).toHaveLength(0);
    expect(decoded.meta).toBeUndefined();
  });

  it('rejects unsupported versions, kinds and flags', () => {
    const encoded = encodeP2pFrame(downloadFrame());
    const badVersion = encoded.slice();
    badVersion[0] = P2P_FRAME_VERSION + 1;
    expect(() => decodeP2pFrame(badVersion)).toThrow(InvalidBinaryFrameError);

    const badKind = encoded.slice();
    badKind[1] = 9;
    expect(() => decodeP2pFrame(badKind)).toThrow(InvalidBinaryFrameError);

    const badFlags = encoded.slice();
    badFlags[2] = 0b1000;
    expect(() => decodeP2pFrame(badFlags)).toThrow(InvalidBinaryFrameError);
  });

  it('rejects truncated frames and trailing bytes', () => {
    const encoded = encodeP2pFrame(downloadFrame());
    expect(() => decodeP2pFrame(encoded.slice(0, encoded.length - 2))).toThrow(InvalidBinaryFrameError);
    const trailing = new Uint8Array(encoded.length + 1);
    trailing.set(encoded);
    expect(() => decodeP2pFrame(trailing)).toThrow(InvalidBinaryFrameError);
  });

  it('rejects meta on upload or non-first frames', () => {
    expect(() =>
      decodeP2pFrame(encodeP2pFrame({
        kind: 'download',
        transferId: 't1',
        seq: 1,
        eof: false,
        data: new Uint8Array([1]),
        meta: downloadFrame().meta,
      })),
    ).toThrow(InvalidBinaryFrameError);
  });

  it('requires meta on the first download frame', () => {
    const encoded = encodeP2pFrame(downloadFrame());
    // 手工清掉 hasMeta 位并删除 meta 字节不可行；改为构造 upload 帧后把 kind 改为 download
    const upload = encodeP2pFrame({
      kind: 'upload',
      transferId: 't1',
      seq: 0,
      eof: false,
      data: new Uint8Array([1]),
    });
    const forged = upload.slice();
    forged[1] = 1; // download
    expect(() => decodeP2pFrame(forged)).toThrow(InvalidBinaryFrameError);
  });

  it('rejects empty non-eof frames and invalid ids', () => {
    expect(() => encodeP2pFrame({
      kind: 'upload',
      transferId: 't1',
      seq: 0,
      eof: false,
      data: new Uint8Array(0),
    })).toThrow(InvalidBinaryFrameError);

    expect(() => encodeP2pFrame({
      kind: 'upload',
      transferId: 'bad id!',
      seq: 0,
      eof: true,
      data: new Uint8Array(0),
    })).toThrow(InvalidBinaryFrameError);
  });

  it('rejects mismatched Range metadata', () => {
    expect(() => encodeP2pFrame(downloadFrame({
      meta: { ...downloadFrame().meta!, rangeStart: 5, rangeEnd: 2, totalSize: 10 },
    }))).toThrow(InvalidBinaryFrameError);
  });
});
