import { describe, expect, it } from 'vitest';
import { encodeUploadChunkFrame } from '../src/file-tunnel-codec';
import { decodeP2pFrame, encodeP2pFrame } from '../src/transfer/p2p-frame-codec';
import { decodeTransferFrameV2, encodeTransferFrameV2 } from '../src/transfer/frame-v2';

/**
 * 金标准帧（golden fixtures）。
 *
 * 这些字节序列是各版本协议的既有线上格式快照。它们保证：
 * - 已发布的 v1 解码器不会因为后续重构而改变对旧帧的解释；
 * - v2 编码输出一旦变化就会立刻暴露（同版本内不得静默改布局）。
 *
 * 修改任何一项都必须同时提升对应版本号，而不是改快照。
 */
const GOLDEN = {
  /** P2P v1：download seq=0 带 meta（totalSize=12, range 0-11, text/plain, a.txt），payload 01 02 03 */
  p2pV1Download:
    '0101020003742d310000000000000003000000000000000c0000000000000000000000000000000b000a0005746578742f706c61696e612e747874010203',
  /** v2：data 帧，transferId=t-1 attemptId=a-1 gen=1 seq=0 offset=0 payload 01 02 03 */
  v2Data:
    '52420201000303742d31612d31000000010000000000000000000000000000000000000003f130f21e010203',
  /** WS 上传隧道 v1：transferId=u-1 seq=2 eof=false payload 09 08 */
  wsUploadV1: '01000003752d3100000002000000020908',
} as const;

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

describe('golden transfer fixtures', () => {
  it('decodes the v1 P2P download frame byte-for-byte', () => {
    const decoded = decodeP2pFrame(fromHex(GOLDEN.p2pV1Download));
    expect(decoded).toMatchObject({
      kind: 'download',
      transferId: 't-1',
      seq: 0,
      eof: false,
    });
    expect(Array.from(decoded.data)).toEqual([1, 2, 3]);
    expect(decoded.meta).toEqual({
      totalSize: 12,
      rangeStart: 0,
      rangeEnd: 11,
      contentType: 'text/plain',
      fileName: 'a.txt',
    });
    // 编码仍产生同一字节序列（v1 布局未变）
    expect(Buffer.from(encodeP2pFrame(decoded)).toString('hex')).toBe(GOLDEN.p2pV1Download);
  });

  it('decodes the v2 data frame byte-for-byte', () => {
    const decoded = decodeTransferFrameV2(fromHex(GOLDEN.v2Data));
    expect(decoded).toMatchObject({
      kind: 'data',
      transferId: 't-1',
      attemptId: 'a-1',
      peerGeneration: 1,
      chunkSeq: 0,
      offset: 0,
      eof: false,
    });
    if (decoded.kind !== 'data') throw new Error('expected data frame');
    expect(Array.from(decoded.payload)).toEqual([1, 2, 3]);
    expect(Buffer.from(encodeTransferFrameV2(decoded)).toString('hex')).toBe(GOLDEN.v2Data);
  });

  it('decodes the v1 WS upload frame byte-for-byte', () => {
    const frame = fromHex(GOLDEN.wsUploadV1);
    // 与 encodeUploadChunkFrame 的输出逐字节一致
    expect(
      encodeUploadChunkFrame(
        { transferId: 'u-1', seq: 2, eof: false },
        Buffer.from([9, 8]),
      ).toString('hex'),
    ).toBe(GOLDEN.wsUploadV1);
    expect(frame[0]).toBe(1);
  });
});
