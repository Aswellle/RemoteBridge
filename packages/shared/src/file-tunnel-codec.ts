/**
 * WS 文件隧道二进制帧编解码 (P1-12)
 *
 * 替代 RESP_FILE_CHUNK 原先的 JSON + base64 编码：每个非空分块编码为一个
 * 自描述二进制 WS 帧（固定头部 + 原始分块字节），避免
 * "Buffer → base64 字符串 → JSON.stringify"（编码端）和
 * "JSON.parse → Buffer.from(base64)"（解码端）这两轮额外的内存拷贝/分配
 * （详见 docs/file-tunnel-binary-framing-design.md）。
 *
 * 线缆格式：
 * ```
 * [0]       version (uint8) = 1
 * [1]       flags (uint8) — bit0=eof, bit1=hasMeta (true iff seq === 0)
 * [2-3]     transferIdLen (uint16 BE)
 * [...]     transferId (ASCII, length = transferIdLen)
 * [+0..3]   seq (uint32 BE)
 * -- if hasMeta:
 * [+0..7]   totalSize  (uint64 BE，拆成两个 uint32 BE 写入)
 * [+8..15]  rangeStart (uint64 BE)
 * [+16..23] rangeEnd   (uint64 BE)
 * [+24-25]  contentTypeLen (uint16 BE) + contentType bytes (UTF-8)
 * [+..]     fileNameLen (uint16 BE) + fileName bytes (UTF-8)
 * -- remaining bytes: chunk payload
 * ```
 *
 * 实际文件大小远小于 2^53，uint64 字段按两个 uint32 BE 半字写入/读取即可，
 * 全程使用普通 JS number。
 */

const VERSION = 1;

const FLAG_EOF = 0b01;
const FLAG_HAS_META = 0b10;

/** 首帧（seq === 0）携带的文件元信息；后续分块帧省略 */
export interface FileChunkFrameMeta {
  transferId: string;
  seq: number;
  eof: boolean;
  /** 文件总大小（字节）；仅 seq === 0 时写入帧 */
  totalSize?: number;
  /** 本次传输实际覆盖的字节范围（含端点）；仅 seq === 0 时写入帧 */
  rangeStart?: number;
  rangeEnd?: number;
  /** MIME 类型；仅 seq === 0 时写入帧 */
  contentType?: string;
  fileName?: string;
}

/** decodeFileChunkFrame 的解码结果；data 始终为 Buffer（与 JSON 路径解码后的形态一致） */
export interface DecodedFileChunkFrame {
  transferId: string;
  seq: number;
  eof: boolean;
  data: Buffer;
  totalSize?: number;
  rangeStart?: number;
  rangeEnd?: number;
  contentType?: string;
  fileName?: string;
}

// ===== uint64 (两个 uint32 BE 半字) 读写辅助 =====
function writeUInt64BE(buf: Buffer, value: number, offset: number): void {
  const high = Math.floor(value / 0x100000000);
  const low = value % 0x100000000;
  buf.writeUInt32BE(high, offset);
  buf.writeUInt32BE(low, offset + 4);
}

function readUInt64BE(buf: Buffer, offset: number): number {
  const high = buf.readUInt32BE(offset);
  const low = buf.readUInt32BE(offset + 4);
  return high * 0x100000000 + low;
}

/**
 * 将一个文件分块编码为自描述二进制 WS 帧。
 * @param meta 帧元信息（transferId/seq/eof，以及 seq === 0 时的文件元数据）
 * @param chunk 原始分块字节；可为空 Buffer（但空文件场景仍走 JSON 路径，不会调用本函数）
 */
export function encodeFileChunkFrame(meta: FileChunkFrameMeta, chunk: Buffer): Buffer {
  const transferIdBytes = Buffer.from(meta.transferId, 'ascii');
  const hasMeta = meta.seq === 0;

  let metaBytes: Buffer | null = null;

  if (hasMeta) {
    const contentTypeBytes = Buffer.from(meta.contentType ?? '', 'utf-8');
    const fileNameBytes = Buffer.from(meta.fileName ?? '', 'utf-8');
    metaBytes = Buffer.alloc(24 + 2 + contentTypeBytes.length + 2 + fileNameBytes.length);
    writeUInt64BE(metaBytes, meta.totalSize ?? 0, 0);
    writeUInt64BE(metaBytes, meta.rangeStart ?? 0, 8);
    writeUInt64BE(metaBytes, meta.rangeEnd ?? 0, 16);
    metaBytes.writeUInt16BE(contentTypeBytes.length, 24);
    contentTypeBytes.copy(metaBytes, 26);
    metaBytes.writeUInt16BE(fileNameBytes.length, 26 + contentTypeBytes.length);
    fileNameBytes.copy(metaBytes, 26 + contentTypeBytes.length + 2);
  }

  const headerLen = 1 + 1 + 2 + transferIdBytes.length + 4;
  const header = Buffer.alloc(headerLen);
  let offset = 0;
  header.writeUInt8(VERSION, offset);
  offset += 1;

  let flags = 0;
  if (meta.eof) flags |= FLAG_EOF;
  if (hasMeta) flags |= FLAG_HAS_META;
  header.writeUInt8(flags, offset);
  offset += 1;

  header.writeUInt16BE(transferIdBytes.length, offset);
  offset += 2;
  transferIdBytes.copy(header, offset);
  offset += transferIdBytes.length;

  header.writeUInt32BE(meta.seq, offset);

  const parts: Uint8Array[] = [header];
  if (metaBytes) parts.push(metaBytes);
  parts.push(chunk);

  return Buffer.concat(parts);
}

/** 解码一个二进制 WS 帧。data 始终为 Buffer（与 JSON 路径解码后的形态一致） */
export function decodeFileChunkFrame(buf: Buffer): DecodedFileChunkFrame {
  // SEC: 帧来自内部已认证的 Host↔Relay WS 信道，但仍需防御截断/畸形帧 ——
  // 缺失长度校验会让 readUInt32BE 在截断帧上抛出未捕获 RangeError（崩溃），
  // 或被超长 length 字段驱动 offset 越界、将尾部字节误解析为字段。
  if (buf.length < 8) {
    throw new Error(`文件隧道帧过短: 至少 8 字节头部，实际 ${buf.length}`);
  }

  let offset = 0;
  const version = buf.readUInt8(offset);
  offset += 1;
  if (version !== VERSION) {
    throw new Error(`不支持的文件隧道二进制帧版本: ${version}`);
  }

  const flags = buf.readUInt8(offset);
  offset += 1;
  if ((flags & ~(FLAG_EOF | FLAG_HAS_META)) !== 0) {
    throw new Error(`文件隧道帧包含未知 flags 位: ${flags}`);
  }
  const eof = (flags & FLAG_EOF) !== 0;
  const hasMeta = (flags & FLAG_HAS_META) !== 0;

  const transferIdLen = buf.readUInt16BE(offset);
  offset += 2;
  if (offset + transferIdLen > buf.length) {
    throw new Error(`文件隧道帧截断: transferIdLen=${transferIdLen} 超出缓冲区`);
  }
  const transferId = buf.toString('ascii', offset, offset + transferIdLen);
  offset += transferIdLen;

  if (offset + 4 > buf.length) {
    throw new Error('文件隧道帧截断: seq 字段不完整');
  }
  const seq = buf.readUInt32BE(offset);
  offset += 4;

  const result: DecodedFileChunkFrame = {
    transferId,
    seq,
    eof,
    data: Buffer.alloc(0),
  };

  if (hasMeta) {
    if (offset + 24 > buf.length) {
      throw new Error('文件隧道帧截断: 元数据固定字段不完整');
    }
    result.totalSize = readUInt64BE(buf, offset);
    offset += 8;
    result.rangeStart = readUInt64BE(buf, offset);
    offset += 8;
    result.rangeEnd = readUInt64BE(buf, offset);
    offset += 8;

    const contentTypeLen = buf.readUInt16BE(offset);
    offset += 2;
    if (offset + contentTypeLen > buf.length) {
      throw new Error(`文件隧道帧截断: contentTypeLen=${contentTypeLen} 超出缓冲区`);
    }
    result.contentType = buf.toString('utf-8', offset, offset + contentTypeLen);
    offset += contentTypeLen;

    if (offset + 2 > buf.length) {
      throw new Error('文件隧道帧截断: fileNameLen 字段不完整');
    }
    const fileNameLen = buf.readUInt16BE(offset);
    offset += 2;
    if (offset + fileNameLen > buf.length) {
      throw new Error(`文件隧道帧截断: fileNameLen=${fileNameLen} 超出缓冲区`);
    }
    result.fileName = buf.toString('utf-8', offset, offset + fileNameLen);
    offset += fileNameLen;
  }

  result.data = buf.subarray(offset);
  return result;
}
// ===== V2 Upload Binary Chunk Codec (P1-01) =====
// Binary frame format for streaming upload chunks:
// [0]      version (uint8) = 1
// [1]      flags (uint8) — bit0=eof
// [2-3]    transferIdLen (uint16 BE)
// [...]    transferId (ASCII)
// [+0..3]  seq (uint32 BE)
// [+4..7]  dataLen (uint32 BE)
// [...]    chunk payload (dataLen bytes)

const UPLOAD_VERSION = 1;
const UPLOAD_FLAG_EOF = 0b01;

export interface UploadChunkMeta {
  transferId: string;
  seq: number;
  eof: boolean;
}

export interface DecodedUploadChunkFrame {
  transferId: string;
  seq: number;
  eof: boolean;
  data: Buffer;
}

export function encodeUploadChunkFrame(meta: UploadChunkMeta, chunk: Buffer): Buffer {
  const transferIdBuf = Buffer.from(meta.transferId, 'ascii');
  const transferIdLen = transferIdBuf.length;
  const dataLen = chunk.length;

  // 1 + 1 + 2 + transferIdLen + 4 + 4 + dataLen
  const total = 1 + 1 + 2 + transferIdLen + 4 + 4 + dataLen;
  const buf = Buffer.allocUnsafe(total);
  let offset = 0;

  buf.writeUInt8(UPLOAD_VERSION, offset);
  offset += 1;

  buf.writeUInt8(meta.eof ? UPLOAD_FLAG_EOF : 0, offset);
  offset += 1;

  buf.writeUInt16BE(transferIdLen, offset);
  offset += 2;

  transferIdBuf.copy(buf, offset);
  offset += transferIdLen;

  buf.writeUInt32BE(meta.seq, offset);
  offset += 4;

  buf.writeUInt32BE(dataLen, offset);
  offset += 4;

  if (dataLen > 0) {
    chunk.copy(buf, offset);
  }

  return buf;
}

export function decodeUploadChunkFrame(buf: Buffer): DecodedUploadChunkFrame {
  if (buf.length < 12) {
    throw new Error('upload chunk frame too short');
  }
  let offset = 0;

  const version = buf.readUInt8(offset);
  offset += 1;
  if (version !== UPLOAD_VERSION) {
    throw new Error(`unsupported upload chunk frame version: ${version}`);
  }

  const flags = buf.readUInt8(offset);
  offset += 1;
  if ((flags & ~UPLOAD_FLAG_EOF) !== 0) {
    throw new Error(`upload chunk frame has unknown flags: ${flags}`);
  }
  const eof = (flags & UPLOAD_FLAG_EOF) !== 0;

  const transferIdLen = buf.readUInt16BE(offset);
  offset += 2;

  if (offset + transferIdLen + 8 > buf.length) {
    throw new Error('upload chunk frame truncated (header)');
  }
  const transferId = buf.toString('ascii', offset, offset + transferIdLen);
  offset += transferIdLen;

  const seq = buf.readUInt32BE(offset);
  offset += 4;

  const dataLen = buf.readUInt32BE(offset);
  offset += 4;

  if (offset + dataLen > buf.length) {
    throw new Error(`upload chunk frame truncated: expected ${dataLen} bytes, got ${buf.length - offset}`);
  }
  if (offset + dataLen !== buf.length) {
    throw new Error(`upload chunk frame has trailing bytes: ${buf.length - offset - dataLen}`);
  }
  const data = buf.subarray(offset, offset + dataLen);

  return { transferId, seq, eof, data };
}
