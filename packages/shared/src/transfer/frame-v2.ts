/**
 * Transfer Protocol v2 — 二进制帧 codec（browser-neutral）
 *
 * 与 v1 并存：v1（`p2p-frame-codec.ts` / `file-tunnel-codec.ts`）保留解码能力
 * 以支持滚动升级；v2 用独立 magic + version 区分，解码器按首字节分派。
 *
 * 帧布局（v2）：
 *   [0-1]  magic 0x52 0x42 ('RB')
 *   [2]    version = 2
 *   [3]    kind: 1 = data, 2 = manifest, 3 = ack
 *   [4]    flags: bit0 = eof
 *   [5]    transferIdLen u8（1-128）
 *   [6]    attemptIdLen u8（1-128）
 *   [...]  transferId + attemptId（[A-Za-z0-9_-]）
 *   u32BE  peerGeneration
 *   u32BE  attemptSeq
 *   u32BE  chunkSeq
 *   u64BE  offset
 *   u32BE  payloadLength
 *   u32BE  chunkChecksum（CRC32C，仅 data 帧非 0；manifest/ack 为 0）
 *   [u32BE manifestLength + UTF-8 JSON]（仅 manifest 帧）
 *   [u32BE ackLength + UTF-8 JSON]（仅 ack 帧）
 *   [payload: payloadLength]
 *
 * 校验顺序固定为「长度 → 边界 → 内容」，任何一步失败都抛
 * `InvalidBinaryFrameError`，不返回部分结果，也不做“尽力修复”。
 */
import { InvalidBinaryFrameError } from '../protocol/errors';
import { crc32c } from './crc32c';
import {
  TRANSFER_ACK_KINDS,
  TRANSFER_ID_PATTERN,
  TRANSFER_PROTOCOL,
  TRANSFER_PROTOCOL_VERSION,
  validateTransferAckV2,
  validateTransferManifestV2,
  type TransferAckV2,
  type TransferManifestV2,
} from './identity';

export const TRANSFER_FRAME_V2_MAGIC = 0x5242; // 'RB'
export const TRANSFER_FRAME_V2_VERSION = 2;
/** 单帧硬上限；实际发送仍需满足 transport.maxMessageSize */
export const TRANSFER_FRAME_V2_MAX_BYTES = 1024 * 1024;

const KIND_DATA = 1;
const KIND_MANIFEST = 2;
const KIND_ACK = 3;
const FLAG_EOF = 0b01;
const KNOWN_FLAGS = FLAG_EOF;

const MAX_ID_BYTES = 128;
const MAX_MANIFEST_JSON_BYTES = 4096;
const MAX_ACK_JSON_BYTES = 512;
/** magic(2)+version(1)+kind(1)+flags(1)+idLen(2)+gen(4)+attemptSeq(4)+chunkSeq(4)+offset(8)+len(4)+crc(4) */
const MIN_HEADER_BYTES = 2 + 1 + 1 + 1 + 2 + 4 + 4 + 4 + 8 + 4 + 4;

export type TransferFrameV2Kind = 'data' | 'manifest' | 'ack';

export interface TransferFrameV2Base {
  transferId: string;
  attemptId: string;
  peerGeneration: number;
  attemptSeq: number;
}

export interface TransferDataFrameV2 extends TransferFrameV2Base {
  kind: 'data';
  chunkSeq: number;
  offset: number;
  eof: boolean;
  payload: Uint8Array;
}

export interface TransferManifestFrameV2 extends TransferFrameV2Base {
  kind: 'manifest';
  manifest: TransferManifestV2;
}

export interface TransferAckFrameV2 extends TransferFrameV2Base {
  kind: 'ack';
  ack: TransferAckV2;
}

export type TransferFrameV2 = TransferDataFrameV2 | TransferManifestFrameV2 | TransferAckFrameV2;

function fail(message: string): never {
  throw new InvalidBinaryFrameError('Transfer frame v2: ' + message);
}

function encodeId(value: string, field: string): Uint8Array {
  if (typeof value !== 'string' || !TRANSFER_ID_PATTERN.test(value)) {
    fail(field + ' must match [A-Za-z0-9_-]{1,128}');
  }
  const bytes = new TextEncoder().encode(value);
  if (bytes.length > MAX_ID_BYTES) fail(field + ' exceeds ' + MAX_ID_BYTES + ' bytes');
  return bytes;
}

function requireU32(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    fail(field + ' must be a u32');
  }
  return value;
}

function requireU64(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(field + ' must be a non-negative safe integer');
  }
  return value;
}

/** 是否为 v2 帧（按 magic 判断，供上层在 v1/v2 间分派） */
export function isTransferFrameV2(input: Uint8Array): boolean {
  return input.byteLength >= 2 && input[0] === 0x52 && input[1] === 0x42;
}

function encodeJsonSection(value: unknown, field: string, maxBytes: number): Uint8Array {
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    fail(field + ' is not JSON-serializable');
  }
  const bytes = new TextEncoder().encode(json);
  if (bytes.length > maxBytes) fail(field + ' exceeds ' + maxBytes + ' bytes');
  return bytes;
}

export function encodeTransferFrameV2(frame: TransferFrameV2): Uint8Array {
  const transferIdBytes = encodeId(frame.transferId, 'transferId');
  const attemptIdBytes = encodeId(frame.attemptId, 'attemptId');
  const peerGeneration = requireU32(frame.peerGeneration, 'peerGeneration');
  const attemptSeq = requireU32(frame.attemptSeq, 'attemptSeq');

  let kindByte: number;
  let flags = 0;
  let chunkSeq = 0;
  let offset = 0;
  let payload: Uint8Array = new Uint8Array(0);
  let payloadLength = 0;
  let checksum = 0;
  let jsonSection: Uint8Array | null = null;

  if (frame.kind === 'data') {
    kindByte = KIND_DATA;
    if (!(frame.payload instanceof Uint8Array)) fail('payload must be Uint8Array');
    chunkSeq = requireU32(frame.chunkSeq, 'chunkSeq');
    offset = requireU64(frame.offset, 'offset');
    if (frame.payload.byteLength === 0 && !frame.eof) fail('empty data frame must have eof');
    payload = frame.payload;
    payloadLength = payload.byteLength;
    checksum = crc32c(payload);
    if (frame.eof) flags |= FLAG_EOF;
  } else if (frame.kind === 'manifest') {
    kindByte = KIND_MANIFEST;
    const manifest = validateTransferManifestV2(frame.manifest);
    if (manifest.identity.transferId !== frame.transferId
      || manifest.identity.attemptId !== frame.attemptId) {
      fail('manifest identity does not match frame identity');
    }
    jsonSection = encodeJsonSection(manifest, 'manifest', MAX_MANIFEST_JSON_BYTES);
  } else if (frame.kind === 'ack') {
    kindByte = KIND_ACK;
    const ack = validateTransferAckV2(frame.ack);
    if (ack.transferId !== frame.transferId || ack.attemptId !== frame.attemptId) {
      fail('ack identity does not match frame identity');
    }
    jsonSection = encodeJsonSection(ack, 'ack', MAX_ACK_JSON_BYTES);
  } else {
    fail('unknown frame kind');
  }

  const headerLength = MIN_HEADER_BYTES + transferIdBytes.length + attemptIdBytes.length
    + (jsonSection ? 4 + jsonSection.length : 0);
  const totalLength = headerLength + payloadLength;
  if (totalLength > TRANSFER_FRAME_V2_MAX_BYTES) {
    fail('frame exceeds ' + TRANSFER_FRAME_V2_MAX_BYTES + ' bytes');
  }

  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);
  let pos = 0;
  view.setUint16(pos, TRANSFER_FRAME_V2_MAGIC); pos += 2;
  view.setUint8(pos, TRANSFER_FRAME_V2_VERSION); pos += 1;
  view.setUint8(pos, kindByte); pos += 1;
  view.setUint8(pos, flags); pos += 1;
  view.setUint8(pos, transferIdBytes.length); pos += 1;
  view.setUint8(pos, attemptIdBytes.length); pos += 1;
  out.set(transferIdBytes, pos); pos += transferIdBytes.length;
  out.set(attemptIdBytes, pos); pos += attemptIdBytes.length;
  view.setUint32(pos, peerGeneration); pos += 4;
  view.setUint32(pos, attemptSeq); pos += 4;
  view.setUint32(pos, chunkSeq); pos += 4;
  view.setBigUint64(pos, BigInt(offset)); pos += 8;
  view.setUint32(pos, payloadLength); pos += 4;
  view.setUint32(pos, checksum); pos += 4;
  if (jsonSection) {
    view.setUint32(pos, jsonSection.length); pos += 4;
    out.set(jsonSection, pos); pos += jsonSection.length;
  }
  if (payloadLength > 0) out.set(payload, pos);
  return out;
}

export function decodeTransferFrameV2(input: Uint8Array): TransferFrameV2 {
  if (!(input instanceof Uint8Array)) fail('frame must be Uint8Array');
  if (input.byteLength < MIN_HEADER_BYTES) fail('truncated header');
  if (input.byteLength > TRANSFER_FRAME_V2_MAX_BYTES) fail('frame exceeds max size');

  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let pos = 0;
  if (view.getUint16(pos) !== TRANSFER_FRAME_V2_MAGIC) fail('bad magic');
  pos += 2;
  const version = view.getUint8(pos); pos += 1;
  if (version !== TRANSFER_FRAME_V2_VERSION) fail('unsupported version: ' + version);
  const kindByte = view.getUint8(pos); pos += 1;
  if (kindByte !== KIND_DATA && kindByte !== KIND_MANIFEST && kindByte !== KIND_ACK) {
    fail('unknown frame kind: ' + kindByte);
  }
  const flags = view.getUint8(pos); pos += 1;
  if ((flags & ~KNOWN_FLAGS) !== 0) fail('unknown flags: ' + flags);
  const eof = (flags & FLAG_EOF) !== 0;
  if (kindByte !== KIND_DATA && eof) fail('eof flag is only allowed on data frames');

  const transferIdLength = view.getUint8(pos); pos += 1;
  const attemptIdLength = view.getUint8(pos); pos += 1;
  if (transferIdLength === 0 || transferIdLength > MAX_ID_BYTES) fail('invalid transferId length');
  if (attemptIdLength === 0 || attemptIdLength > MAX_ID_BYTES) fail('invalid attemptId length');
  if (pos + transferIdLength + attemptIdLength > view.byteLength) fail('truncated transfer ids');
  const transferId = new TextDecoder().decode(input.subarray(pos, pos + transferIdLength));
  if (!TRANSFER_ID_PATTERN.test(transferId)) fail('invalid transferId characters');
  pos += transferIdLength;
  const attemptId = new TextDecoder().decode(input.subarray(pos, pos + attemptIdLength));
  if (!TRANSFER_ID_PATTERN.test(attemptId)) fail('invalid attemptId characters');
  pos += attemptIdLength;

  const peerGeneration = view.getUint32(pos); pos += 4;
  const attemptSeq = view.getUint32(pos); pos += 4;
  const chunkSeq = view.getUint32(pos); pos += 4;
  const offsetBig = view.getBigUint64(pos); pos += 8;
  if (offsetBig > BigInt(Number.MAX_SAFE_INTEGER)) fail('offset exceeds safe integer');
  const offset = Number(offsetBig);
  const payloadLength = view.getUint32(pos); pos += 4;
  const checksum = view.getUint32(pos); pos += 4;

  const base: TransferFrameV2Base = { transferId, attemptId, peerGeneration, attemptSeq };

  if (kindByte === KIND_DATA) {
    // 长度校验先于任何内存分配：payload 必须是剩余字节的全部
    if (pos + payloadLength !== view.byteLength) fail('payload length mismatch');
    const payload = input.subarray(pos, pos + payloadLength);
    if (payloadLength === 0 && !eof) fail('empty data frame must have eof');
    if (payloadLength > 0 && crc32c(payload) !== checksum) fail('checksum mismatch');
    return { ...base, kind: 'data', chunkSeq, offset, eof, payload };
  }

  if (pos + 4 > view.byteLength) fail('truncated json section length');
  const jsonLength = view.getUint32(pos); pos += 4;
  const maxJson = kindByte === KIND_MANIFEST ? MAX_MANIFEST_JSON_BYTES : MAX_ACK_JSON_BYTES;
  if (jsonLength === 0 || jsonLength > maxJson) fail('invalid json section length');
  if (pos + jsonLength !== view.byteLength) fail('json section length mismatch');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(input.subarray(pos, pos + jsonLength)));
  } catch {
    fail('json section is not valid JSON');
  }

  if (kindByte === KIND_MANIFEST) {
    const manifest = validateTransferManifestV2(parsed);
    if (manifest.identity.transferId !== transferId || manifest.identity.attemptId !== attemptId) {
      fail('manifest identity does not match frame identity');
    }
    return { ...base, kind: 'manifest', manifest };
  }

  const ack = validateTransferAckV2(parsed);
  if (ack.transferId !== transferId || ack.attemptId !== attemptId) {
    fail('ack identity does not match frame identity');
  }
  return { ...base, kind: 'ack', ack };
}

/**
 * 校验入站帧是否属于当前 attempt：generation / attemptId / transferId 任一
 * 不匹配都拒绝（迟到帧、旧 Peer 帧、串号帧）。
 * 返回 null 表示通过，否则返回错误码。
 */
export function checkFrameV2Identity(
  frame: TransferFrameV2Base,
  expected: { transferId: string; attemptId: string; peerGeneration: number },
): 'TRANSFER_ID_MISMATCH' | 'ATTEMPT_MISMATCH' | 'GENERATION_MISMATCH' | null {
  if (frame.transferId !== expected.transferId) return 'TRANSFER_ID_MISMATCH';
  if (frame.attemptId !== expected.attemptId) return 'ATTEMPT_MISMATCH';
  if (frame.peerGeneration !== expected.peerGeneration) return 'GENERATION_MISMATCH';
  return null;
}

/** 供测试/文档引用：ACK 种类与协议常量的一致性检查 */
export const TRANSFER_V2_PROTOCOL_SUMMARY = {
  protocol: TRANSFER_PROTOCOL,
  protocolVersion: TRANSFER_PROTOCOL_VERSION,
  ackKinds: TRANSFER_ACK_KINDS,
} as const;
