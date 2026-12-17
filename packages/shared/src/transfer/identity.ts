/**
 * Transfer Protocol v2 — 任务身份、Manifest、ACK 与错误码。
 *
 * 与 v1 的 `TransferRecord`（UI/统计用）不同，这里的类型是**线协议**：
 * 它们描述一次跨端传输在字节层如何被标识、校验与确认。所有字段都做运行时
 * 校验且 fail-closed —— 未知/越界值直接抛错，不做“尽力修复”。
 */

import { InvalidPayloadError } from '../protocol/errors';

export const TRANSFER_PROTOCOL = 'rb-transfer' as const;
export const TRANSFER_PROTOCOL_VERSION = 2 as const;

/** transferId / attemptId 允许的字符集：与 P2P 帧 codec 保持一致 */
export const TRANSFER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const MAX_NAME_BYTES = 1024;
const MAX_MIME_BYTES = 255;
const MAX_FINGERPRINT_BYTES = 256;
const MAX_DEVICE_ID_BYTES = 128;
const MIN_CHUNK_HINT = 16 * 1024;
const MAX_CHUNK_HINT = 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type TransferV2Direction = 'client-to-host' | 'host-to-client';
export const TRANSFER_V2_DIRECTIONS = [
  'client-to-host',
  'host-to-client',
] as const satisfies readonly TransferV2Direction[];

export interface TransferIdentityV2 {
  protocol: typeof TRANSFER_PROTOCOL;
  protocolVersion: typeof TRANSFER_PROTOCOL_VERSION;
  /** 业务任务 ID；重试时保持不变 */
  transferId: string;
  /** 每次物理尝试新建；用于拒绝上一 attempt 的迟到帧 */
  attemptId: string;
  sessionId: string;
  direction: TransferV2Direction;
  senderDeviceId: string;
  receiverDeviceId: string;
  /** Peer 代数；旧 Peer 的迟到帧必须被拒绝 */
  peerGeneration: number;
}

export interface TransferManifestV2 {
  identity: TransferIdentityV2;
  /** 仅显示名；接收端仍要 basename/sanitize 后才可落盘 */
  fileName: string;
  mimeType: string;
  totalSize: number;
  lastModified?: number;
  /** 完整文件 SHA-256（小写 hex），发送端能算时提供 */
  contentSha256?: string;
  /** size + mtime + 句柄/内容摘要的规范化摘要；恢复前必须核对 */
  sourceFingerprint: string;
  chunkSizeHint: number;
  chunkCount?: number;
  resumable: boolean;
  expiresAt: number;
}

export type TransferAckKind = 'received' | 'written' | 'checkpointed' | 'committed';
export const TRANSFER_ACK_KINDS = [
  'received',
  'written',
  'checkpointed',
  'committed',
] as const satisfies readonly TransferAckKind[];

export interface TransferAckV2 {
  transferId: string;
  attemptId: string;
  peerGeneration: number;
  ackKind: TransferAckKind;
  nextExpectedSeq: number;
  receivedOffset: number;
  durableOffset: number;
  updatedAt: number;
}

/** 线协议错误码：控制面 ACK/ERROR 与本地状态机共用 */
export const TRANSFER_V2_ERROR_CODES = [
  'FRAME_MAGIC_MISMATCH',
  'UNKNOWN_FRAME_VERSION',
  'UNKNOWN_FRAME_FLAGS',
  'FRAME_TOO_LARGE',
  'FRAME_TRUNCATED',
  'FRAME_CHECKSUM_MISMATCH',
  'TRANSFER_ID_MISMATCH',
  'ATTEMPT_MISMATCH',
  'GENERATION_MISMATCH',
  'FRAME_OUT_OF_ORDER',
  'FRAME_OVERLAP',
  'OFFSET_OUT_OF_RANGE',
  'WRITE_BACKPRESSURE_TIMEOUT',
  'WRITE_STREAM_CLOSED',
  'CHECKPOINT_FAILED',
  'COMMIT_FAILED',
] as const;

export type TransferV2ErrorCode = (typeof TRANSFER_V2_ERROR_CODES)[number];

function invalid(type: string, message: string): never {
  throw new InvalidPayloadError(type, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, type: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(type, 'expected an object');
  return value;
}

function requireId(value: unknown, field: string, type: string): string {
  if (typeof value !== 'string' || !TRANSFER_ID_PATTERN.test(value)) {
    invalid(type, `field ${field} must match [A-Za-z0-9_-]{1,128}`);
  }
  return value;
}

function requireText(value: unknown, field: string, type: string, maxBytes: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    invalid(type, `field ${field} must be a non-empty string`);
  }
  if (utf8ByteLength(value) > maxBytes) {
    invalid(type, `field ${field} exceeds ${maxBytes} bytes`);
  }
  return value;
}

function utf8ByteLength(value: string): number {
  // 浏览器与 Node 都可用；不依赖 Buffer
  return new TextEncoder().encode(value).byteLength;
}

function requireNonNegativeInt(value: unknown, field: string, type: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(type, `field ${field} must be a non-negative safe integer`);
  }
  return value;
}

function optionalNonNegativeInt(value: unknown, field: string, type: string): number | undefined {
  if (value === undefined) return undefined;
  return requireNonNegativeInt(value, field, type);
}

function requireBoolean(value: unknown, field: string, type: string): boolean {
  if (typeof value !== 'boolean') invalid(type, `field ${field} must be boolean`);
  return value;
}

function requireEnum<T extends string>(
  value: unknown,
  field: string,
  type: string,
  allowed: readonly T[],
): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalid(type, `field ${field} must be one of ${allowed.join('|')}`);
  }
  return value as T;
}

const IDENTITY_TYPE = 'TransferIdentityV2';
const MANIFEST_TYPE = 'TransferManifestV2';
const ACK_TYPE = 'TransferAckV2';

export function validateTransferIdentityV2(input: unknown): TransferIdentityV2 {
  const p = requireRecord(input, IDENTITY_TYPE);
  if (p.protocol !== TRANSFER_PROTOCOL) {
    invalid(IDENTITY_TYPE, `field protocol must be '${TRANSFER_PROTOCOL}'`);
  }
  if (p.protocolVersion !== TRANSFER_PROTOCOL_VERSION) {
    invalid(IDENTITY_TYPE, `field protocolVersion must be ${TRANSFER_PROTOCOL_VERSION}`);
  }
  return {
    protocol: TRANSFER_PROTOCOL,
    protocolVersion: TRANSFER_PROTOCOL_VERSION,
    transferId: requireId(p.transferId, 'transferId', IDENTITY_TYPE),
    attemptId: requireId(p.attemptId, 'attemptId', IDENTITY_TYPE),
    sessionId: requireText(p.sessionId, 'sessionId', IDENTITY_TYPE, MAX_DEVICE_ID_BYTES),
    direction: requireEnum(p.direction, 'direction', IDENTITY_TYPE, TRANSFER_V2_DIRECTIONS),
    senderDeviceId: requireText(p.senderDeviceId, 'senderDeviceId', IDENTITY_TYPE, MAX_DEVICE_ID_BYTES),
    receiverDeviceId: requireText(p.receiverDeviceId, 'receiverDeviceId', IDENTITY_TYPE, MAX_DEVICE_ID_BYTES),
    peerGeneration: requireNonNegativeInt(p.peerGeneration, 'peerGeneration', IDENTITY_TYPE),
  };
}

/** 文件名只做显示用途：这里拒绝路径分隔符与控制字符，落盘前仍要再 sanitize。 */
function requireFileName(value: unknown, type: string): string {
  const name = requireText(value, 'fileName', type, MAX_NAME_BYTES);
  if (/[\\/\0\r\n]/.test(name) || name === '.' || name === '..') {
    invalid(type, 'field fileName must be a bare file name');
  }
  return name;
}

export function validateTransferManifestV2(input: unknown): TransferManifestV2 {
  const p = requireRecord(input, MANIFEST_TYPE);
  const identity = validateTransferIdentityV2(p.identity);
  const totalSize = requireNonNegativeInt(p.totalSize, 'totalSize', MANIFEST_TYPE);
  const chunkSizeHint = requireNonNegativeInt(p.chunkSizeHint, 'chunkSizeHint', MANIFEST_TYPE);
  if (chunkSizeHint < MIN_CHUNK_HINT || chunkSizeHint > MAX_CHUNK_HINT) {
    invalid(
      MANIFEST_TYPE,
      `field chunkSizeHint must be between ${MIN_CHUNK_HINT} and ${MAX_CHUNK_HINT}`,
    );
  }
  const lastModified = optionalNonNegativeInt(p.lastModified, 'lastModified', MANIFEST_TYPE);
  const chunkCount = optionalNonNegativeInt(p.chunkCount, 'chunkCount', MANIFEST_TYPE);
  if (p.contentSha256 !== undefined) {
    if (typeof p.contentSha256 !== 'string' || !SHA256_HEX.test(p.contentSha256.toLowerCase())) {
      invalid(MANIFEST_TYPE, 'field contentSha256 must be 64 hex characters');
    }
  }
  return {
    identity,
    fileName: requireFileName(p.fileName, MANIFEST_TYPE),
    mimeType: requireText(p.mimeType, 'mimeType', MANIFEST_TYPE, MAX_MIME_BYTES),
    totalSize,
    ...(lastModified !== undefined ? { lastModified } : {}),
    ...(p.contentSha256 !== undefined
      ? { contentSha256: String(p.contentSha256).toLowerCase() }
      : {}),
    sourceFingerprint: requireText(
      p.sourceFingerprint,
      'sourceFingerprint',
      MANIFEST_TYPE,
      MAX_FINGERPRINT_BYTES,
    ),
    chunkSizeHint,
    ...(chunkCount !== undefined ? { chunkCount } : {}),
    resumable: requireBoolean(p.resumable, 'resumable', MANIFEST_TYPE),
    expiresAt: requireNonNegativeInt(p.expiresAt, 'expiresAt', MANIFEST_TYPE),
  };
}

export function validateTransferAckV2(input: unknown): TransferAckV2 {
  const p = requireRecord(input, ACK_TYPE);
  const receivedOffset = requireNonNegativeInt(p.receivedOffset, 'receivedOffset', ACK_TYPE);
  const durableOffset = requireNonNegativeInt(p.durableOffset, 'durableOffset', ACK_TYPE);
  if (durableOffset > receivedOffset) {
    invalid(ACK_TYPE, 'field durableOffset must not exceed receivedOffset');
  }
  return {
    transferId: requireId(p.transferId, 'transferId', ACK_TYPE),
    attemptId: requireId(p.attemptId, 'attemptId', ACK_TYPE),
    peerGeneration: requireNonNegativeInt(p.peerGeneration, 'peerGeneration', ACK_TYPE),
    ackKind: requireEnum(p.ackKind, 'ackKind', ACK_TYPE, TRANSFER_ACK_KINDS),
    nextExpectedSeq: requireNonNegativeInt(p.nextExpectedSeq, 'nextExpectedSeq', ACK_TYPE),
    receivedOffset,
    durableOffset,
    updatedAt: requireNonNegativeInt(p.updatedAt, 'updatedAt', ACK_TYPE),
  };
}

/** 由接收端状态构造 ACK；durableOffset 必须已经 fsync + Journal 持久化。 */
export function buildTransferAckV2(params: {
  identity: Pick<TransferIdentityV2, 'transferId' | 'attemptId' | 'peerGeneration'>;
  ackKind: TransferAckKind;
  nextExpectedSeq: number;
  receivedOffset: number;
  durableOffset: number;
  updatedAt?: number;
}): TransferAckV2 {
  return validateTransferAckV2({
    transferId: params.identity.transferId,
    attemptId: params.identity.attemptId,
    peerGeneration: params.identity.peerGeneration,
    ackKind: params.ackKind,
    nextExpectedSeq: params.nextExpectedSeq,
    receivedOffset: params.receivedOffset,
    durableOffset: params.durableOffset,
    updatedAt: params.updatedAt ?? Date.now(),
  });
}
