/**
 * P2P DataChannel 二进制帧 codec（browser-neutral）
 *
 * 与 legacy `file-tunnel-codec.ts`（基于 Node Buffer）保持独立：输入/输出统一
 * `Uint8Array` + `DataView`，浏览器与 Desktop 主进程共用。旧的 WS codec 保留，
 * 不影响现有文件隧道。
 *
 * 帧布局（版本 1）：
 *   [0]    version = 1
 *   [1]    kind: 1 = download, 2 = upload
 *   [2]    flags: bit0 = eof, bit1 = hasMeta
 *   [3-4]  transferIdLen u16BE
 *   [...]  transferId（[A-Za-z0-9_-]，≤128）
 *   u32BE  seq
 *   u32BE  dataLen
 *   -- hasMeta（仅 download 且 seq===0）：
 *      u64BE totalSize, u64BE rangeStart, u64BE rangeEnd,
 *      u16BE contentTypeLen + UTF-8, u16BE fileNameLen + UTF-8,
 *      [可选 etag：u16BE etagLen + UTF-8（仅 flags.bit2 置位时存在）]
 *   -- payload: dataLen 字节
 *
 * 解码对版本/kind/flags/长度/尾部多余字节全部 fail-closed。
 */
import { InvalidBinaryFrameError } from '../protocol/errors';

export const P2P_FRAME_VERSION = 1;
/** 单帧硬上限；实际发送仍需满足 transport.maxMessageSize */
export const P2P_MAX_FRAME_BYTES = 1024 * 1024;

const MAX_TRANSFER_ID_BYTES = 128;
const MAX_CONTENT_TYPE_BYTES = 255;
const MAX_FILE_NAME_BYTES = 1024;
const MAX_ETAG_BYTES = 256;
const TRANSFER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const KIND_DOWNLOAD = 1;
const KIND_UPLOAD = 2;
const FLAG_EOF = 0b01;
const FLAG_HAS_META = 0b10;
/** 首帧元数据在 fileName 之后携带 etag（续传身份校验） */
const FLAG_META_ETAG = 0b100;
const KNOWN_FLAGS = FLAG_EOF | FLAG_HAS_META | FLAG_META_ETAG;

export type P2pFrameKind = 'download' | 'upload';

export interface P2pFrameMeta {
  totalSize: number;
  rangeStart: number;
  rangeEnd: number;
  contentType: string;
  fileName: string;
  /** 文件身份校验器（强 ETag）；跨 transport 续传时与 RESP_DOWNLOAD_READY 比对 */
  etag?: string;
}

export interface P2pFrame {
  kind: P2pFrameKind;
  transferId: string;
  seq: number;
  eof: boolean;
  data: Uint8Array;
  /** 仅 download 的 seq===0 帧携带 */
  meta?: P2pFrameMeta;
}

function fail(message: string): never {
  throw new InvalidBinaryFrameError('P2P frame: ' + message);
}

function encodeTransferId(transferId: string): Uint8Array {
  if (typeof transferId !== 'string' || !TRANSFER_ID_PATTERN.test(transferId)) {
    fail('transferId must match [A-Za-z0-9_-]+');
  }
  const bytes = new TextEncoder().encode(transferId);
  if (bytes.length > MAX_TRANSFER_ID_BYTES) {
    fail('transferId exceeds ' + MAX_TRANSFER_ID_BYTES + ' bytes');
  }
  return bytes;
}

function encodeUtf8(value: string, field: string, maxBytes: number): Uint8Array {
  if (typeof value !== 'string') fail(field + ' must be string');
  const bytes = new TextEncoder().encode(value);
  if (bytes.length > maxBytes) fail(field + ' exceeds ' + maxBytes + ' bytes');
  return bytes;
}

function writeU64(view: DataView, offset: number, value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(field + ' must be a non-negative safe integer');
  }
  view.setBigUint64(offset, BigInt(value));
  return offset + 8;
}

function readU64(view: DataView, offset: number, field: string): { value: number; offset: number } {
  if (offset + 8 > view.byteLength) fail('truncated ' + field);
  const raw = view.getBigUint64(offset);
  if (raw > BigInt(Number.MAX_SAFE_INTEGER)) fail(field + ' exceeds safe integer');
  return { value: Number(raw), offset: offset + 8 };
}

function encodeKind(kind: P2pFrameKind): number {
  if (kind === 'download') return KIND_DOWNLOAD;
  if (kind === 'upload') return KIND_UPLOAD;
  fail('unknown frame kind');
}

function decodeKind(value: number): P2pFrameKind {
  if (value === KIND_DOWNLOAD) return 'download';
  if (value === KIND_UPLOAD) return 'upload';
  fail('unknown frame kind: ' + value);
}

export function encodeP2pFrame(frame: P2pFrame): Uint8Array {
  const idBytes = encodeTransferId(frame.transferId);
  if (!Number.isSafeInteger(frame.seq) || frame.seq < 0 || frame.seq > 0xffffffff) {
    fail('seq must be a u32');
  }
  if (!(frame.data instanceof Uint8Array)) {
    fail('data must be Uint8Array');
  }
  if (frame.data.byteLength === 0 && !frame.eof) {
    fail('empty frame must have eof');
  }
  if (frame.meta) {
    if (frame.kind !== 'download' || frame.seq !== 0) {
      fail('meta is only allowed on the first download frame');
    }
    if (frame.meta.totalSize > 0) {
      if (
        frame.meta.rangeStart >= frame.meta.totalSize ||
        frame.meta.rangeEnd < frame.meta.rangeStart ||
        frame.meta.rangeEnd >= frame.meta.totalSize
      ) {
        fail('invalid range metadata');
      }
    } else if (frame.meta.rangeStart !== 0 || frame.meta.rangeEnd !== 0) {
      fail('empty file must use range 0-0');
    }
  } else if (frame.kind === 'download' && frame.seq === 0) {
    fail('first download frame must carry meta');
  }

  let metaBytes = 0;
  let contentTypeBytes: Uint8Array = new Uint8Array(0);
  let fileNameBytes: Uint8Array = new Uint8Array(0);
  let etagBytes: Uint8Array | null = null;
  if (frame.meta) {
    contentTypeBytes = encodeUtf8(frame.meta.contentType, 'contentType', MAX_CONTENT_TYPE_BYTES);
    fileNameBytes = encodeUtf8(frame.meta.fileName, 'fileName', MAX_FILE_NAME_BYTES);
    if (fileNameBytes.length === 0) fail('fileName must not be empty');
    if (frame.meta.etag !== undefined) {
      etagBytes = encodeUtf8(frame.meta.etag, 'etag', MAX_ETAG_BYTES);
      if (etagBytes.length === 0) fail('etag must not be empty');
    }
    metaBytes = 8 + 8 + 8 + 2 + 2 + contentTypeBytes.length + fileNameBytes.length
      + (etagBytes ? 2 + etagBytes.length : 0);
  }

  const headerLength = 1 + 1 + 1 + 2 + idBytes.length + 4 + 4 + metaBytes;
  const totalLength = headerLength + frame.data.byteLength;
  if (totalLength > P2P_MAX_FRAME_BYTES) {
    fail('frame exceeds ' + P2P_MAX_FRAME_BYTES + ' bytes');
  }

  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);
  let pos = 0;
  view.setUint8(pos, P2P_FRAME_VERSION); pos += 1;
  view.setUint8(pos, encodeKind(frame.kind)); pos += 1;
  const flags = (frame.eof ? FLAG_EOF : 0)
    | (frame.meta ? FLAG_HAS_META : 0)
    | (etagBytes ? FLAG_META_ETAG : 0);
  view.setUint8(pos, flags); pos += 1;
  view.setUint16(pos, idBytes.length); pos += 2;
  out.set(idBytes, pos); pos += idBytes.length;
  view.setUint32(pos, frame.seq); pos += 4;
  view.setUint32(pos, frame.data.byteLength); pos += 4;

  if (frame.meta) {
    pos = writeU64(view, pos, frame.meta.totalSize, 'totalSize');
    pos = writeU64(view, pos, frame.meta.rangeStart, 'rangeStart');
    pos = writeU64(view, pos, frame.meta.rangeEnd, 'rangeEnd');
    view.setUint16(pos, contentTypeBytes.length); pos += 2;
    view.setUint16(pos, fileNameBytes.length); pos += 2;
    out.set(contentTypeBytes, pos); pos += contentTypeBytes.length;
    out.set(fileNameBytes, pos); pos += fileNameBytes.length;
    if (etagBytes) {
      view.setUint16(pos, etagBytes.length); pos += 2;
      out.set(etagBytes, pos); pos += etagBytes.length;
    }
  }

  out.set(frame.data, pos);
  return out;
}

export function decodeP2pFrame(input: Uint8Array): P2pFrame {
  if (!(input instanceof Uint8Array)) {
    fail('frame must be Uint8Array');
  }
  if (input.byteLength < 13) fail('truncated header');
  if (input.byteLength > P2P_MAX_FRAME_BYTES) fail('frame exceeds max size');

  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let pos = 0;
  const version = view.getUint8(pos); pos += 1;
  if (version !== P2P_FRAME_VERSION) fail('unsupported version: ' + version);
  const kind = decodeKind(view.getUint8(pos)); pos += 1;
  const flags = view.getUint8(pos); pos += 1;
  if ((flags & ~KNOWN_FLAGS) !== 0) fail('unknown flags: ' + flags);
  const eof = (flags & FLAG_EOF) !== 0;
  const hasMeta = (flags & FLAG_HAS_META) !== 0;
  const hasMetaEtag = (flags & FLAG_META_ETAG) !== 0;
  if (hasMetaEtag && !hasMeta) fail('etag flag requires meta');

  const idLength = view.getUint16(pos); pos += 2;
  if (idLength === 0 || idLength > MAX_TRANSFER_ID_BYTES) fail('invalid transferId length');
  if (pos + idLength + 8 > view.byteLength) fail('truncated transferId/seq');
  const transferId = new TextDecoder().decode(input.subarray(pos, pos + idLength));
  if (!TRANSFER_ID_PATTERN.test(transferId)) fail('invalid transferId characters');
  pos += idLength;

  const seq = view.getUint32(pos); pos += 4;
  const dataLength = view.getUint32(pos); pos += 4;

  let meta: P2pFrameMeta | undefined;
  if (hasMeta) {
    if (kind !== 'download' || seq !== 0) fail('unexpected meta frame');
    if (pos + 8 + 8 + 8 + 2 + 2 > view.byteLength) fail('truncated meta');
    const total = readU64(view, pos, 'totalSize'); pos = total.offset;
    const rangeStart = readU64(view, pos, 'rangeStart'); pos = rangeStart.offset;
    const rangeEnd = readU64(view, pos, 'rangeEnd'); pos = rangeEnd.offset;
    const contentTypeLength = view.getUint16(pos); pos += 2;
    const fileNameLength = view.getUint16(pos); pos += 2;
    if (contentTypeLength > MAX_CONTENT_TYPE_BYTES) fail('contentType too long');
    if (fileNameLength === 0 || fileNameLength > MAX_FILE_NAME_BYTES) fail('invalid fileName length');
    if (pos + contentTypeLength + fileNameLength > view.byteLength) fail('truncated meta strings');
    const contentType = new TextDecoder().decode(input.subarray(pos, pos + contentTypeLength));
    pos += contentTypeLength;
    const fileName = new TextDecoder().decode(input.subarray(pos, pos + fileNameLength));
    pos += fileNameLength;
    let etag: string | undefined;
    if (hasMetaEtag) {
      if (pos + 2 > view.byteLength) fail('truncated etag length');
      const etagLength = view.getUint16(pos); pos += 2;
      if (etagLength === 0 || etagLength > MAX_ETAG_BYTES) fail('invalid etag length');
      if (pos + etagLength > view.byteLength) fail('truncated etag');
      etag = new TextDecoder().decode(input.subarray(pos, pos + etagLength));
      pos += etagLength;
    }
    if (total.value > 0) {
      if (
        rangeStart.value >= total.value ||
        rangeEnd.value < rangeStart.value ||
        rangeEnd.value >= total.value
      ) {
        fail('invalid range metadata');
      }
    } else if (rangeStart.value !== 0 || rangeEnd.value !== 0) {
      fail('empty file must use range 0-0');
    }
    meta = {
      totalSize: total.value,
      rangeStart: rangeStart.value,
      rangeEnd: rangeEnd.value,
      contentType,
      fileName,
      ...(etag !== undefined ? { etag } : {}),
    };
  } else if (kind === 'download' && seq === 0) {
    fail('first download frame must carry meta');
  }

  if (pos + dataLength !== view.byteLength) fail('payload length mismatch');
  if (dataLength === 0 && !eof) fail('empty frame must have eof');

  return {
    kind,
    transferId,
    seq,
    eof,
    data: input.subarray(pos, pos + dataLength),
    ...(meta ? { meta } : {}),
  };
}
