/**
 * Runtime WS-message schema validators (V2 Transfer Engine, RB-P0-06).
 *
 * Pure-TS validators (no Zod dependency) for every message type that can
 * arrive over the network. Every validator returns a normalized payload
 * containing only the fields declared below, or throws InvalidPayloadError.
 *
 * The goal is NOT to replace TypeScript types at compile time; it is to
 * enforce the same contracts at runtime against untrusted wire input.
 * Unregistered message types are rejected (fail-closed).
 */

import type { WSMessage } from '../ws-types';
import { sanitizeTelemetryText } from '../telemetry';
import type {
  ClientJoinedPayload,
  ClientLeftPayload,
  CmdFetchFilePayload,
  CmdCancelTransferPayload,
  CmdListDirPayload,
  CmdListUploadTargetsPayload,
  CmdP2pTransferCancelPayload,
  CmdP2pTransferStartPayload,
  CmdP2pUploadStopPayload,
  CmdRequestDownloadPayload,
  CmdRequestPreviewPayload,
  CmdUploadFileChunkPayload,
  CmdUploadPrecheckPayload,
  CmdUploadResumePayload,
  ErrorPayload,
  FileEntry,
  HostOfflinePayload,
  HostOnlinePayload,
  MsgAcceptedPayload,
  MsgDeliveredPayload,
  MsgDeliveryReceiptPayload,
  MsgSystemPayload,
  MsgTextPayload,
  RespDirErrorPayload,
  RespDirListPayload,
  RespDownloadErrorPayload,
  RespDownloadReadyPayload,
  RespFileChunkPayload,
  RespFileErrorPayload,
  RespP2pTransferAcceptedPayload,
  RespP2pTransferAckPayload,
  RespP2pTransferCompletePayload,
  RespP2pTransferErrorPayload,
  RespP2pTransferProgressPayload,
  RespP2pUploadStoppedPayload,
  RespPreviewErrorPayload,
  RespPreviewReadyPayload,
  RespTransferStatePayload,
  RespUploadAckPayload,
  RespUploadErrorPayload,
  RespUploadPrecheckPayload,
  RespUploadProgressPayload,
  RespUploadResumePayload,
  RespUploadTargetsPayload,
  RtcSignalPayload,
  RtcSignalKind,
  RtcStatsPayload,
  RtcSessionDescriptionPayload,
  RtcIceCandidatePayload,
  RtcHostIdentityProof,
  RtcRestartInfo,
  SessionRevokedPayload,
  UploadCancelPayload,
  UploadEndPayload,
  UploadIntegrity,
  UploadStartPayload,
  UploadTargetInfo,
} from '../ws-types';
import {
  WSMessageType,
  TransferState,
} from '../ws-types';
import type { FileCategory } from '../file-utils';
import { InvalidPayloadError, InvalidEnvelopeError } from './errors';

// ===== limits =====
// Every external field is bounded so a malicious peer cannot force unbounded
// strings/arrays through validation, logging or persistence.
const LIMITS = {
  id: 128,
  path: 4096,
  name: 255,
  url: 8192,
  /** 消息正文上限：WS 路径由 MSG_TEXT 校验器执行，REST 回退路径需单独引用 */
  text: 32 * 1024,
  errorMessage: 1024,
  errorCode: 64,
  token: 4096,
  base64: 4 * 1024 * 1024,
  entries: 10_000,
  etag: 256,
  httpDate: 64,
  futureSkewMs: 24 * 60 * 60 * 1000,
  /** 毫秒级时间戳上限：约公元 5138 年，防止把任意大数写进时间列 */
  epochMs: 99_999_999_999_999,
} as const;

/** 消息正文长度上限（与 MSG_TEXT schema 一致），REST 回退路由校验用 */
export const MAX_MESSAGE_TEXT_LENGTH = LIMITS.text;

// ===== helpers =====

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asString(v: unknown, field: string, maxLength: number = LIMITS.id): string {
  if (typeof v !== 'string') {
    throw new InvalidPayloadError('', 'field ' + field + ' must be string');
  }
  if (v.length > maxLength) {
    throw new InvalidPayloadError('', 'field ' + field + ' exceeds ' + maxLength + ' characters');
  }
  return v;
}

function asNonEmptyString(v: unknown, field: string, maxLength: number = LIMITS.id): string {
  const s = asString(v, field, maxLength);
  if (s.length === 0) {
    throw new InvalidPayloadError('', 'field ' + field + ' must not be empty');
  }
  return s;
}

function asOptionalString(
  v: unknown,
  field: string,
  maxLength: number = LIMITS.id,
): string | undefined {
  if (v === undefined) return undefined;
  return asString(v, field, maxLength);
}

function asOptionalNonEmptyString(
  v: unknown,
  field: string,
  maxLength: number = LIMITS.id,
): string | undefined {
  if (v === undefined) return undefined;
  return asNonEmptyString(v, field, maxLength);
}

function asNullableString(
  v: unknown,
  field: string,
  maxLength: number,
): string | null {
  if (v === null) return null;
  return asString(v, field, maxLength);
}

function asPlainFileName(v: unknown, field: string): string {
  const s = asNonEmptyString(v, field, LIMITS.name);
  // 只接受单个文件名：拒绝路径分隔符、NUL 和控制字符
  // eslint-disable-next-line no-control-regex
  if (s === '.' || s === '..' || /[/\\]/.test(s) || /[\u0000-\u001f\u007f]/.test(s)) {
    throw new InvalidPayloadError('', 'field ' + field + ' must be a plain file name');
  }
  return s;
}

function asUploadId(v: unknown, field: string = 'uploadId'): string {
  const s = asNonEmptyString(v, field, LIMITS.id);
  // uploadId 会进入 Host 的文件名/映射键，限定为 URL 安全字符集
  if (!/^[A-Za-z0-9_-]+$/.test(s)) {
    throw new InvalidPayloadError('', 'field ' + field + ' contains invalid characters');
  }
  return s;
}

function asNonNegativeInt(v: unknown, field: string, max?: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new InvalidPayloadError('', 'field ' + field + ' must be non-negative integer');
  }
  if (max !== undefined && v > max) {
    throw new InvalidPayloadError('', 'field ' + field + ' exceeds ' + max);
  }
  return v;
}

function asOptionalNonNegativeInt(v: unknown, field: string, max?: number): number | undefined {
  if (v === undefined) return undefined;
  return asNonNegativeInt(v, field, max);
}

function asFiniteNumber(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new InvalidPayloadError('', 'field ' + field + ' must be non-negative finite number');
  }
  return v;
}

function asBoolean(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') {
    throw new InvalidPayloadError('', 'field ' + field + ' must be boolean');
  }
  return v;
}

function asEnum<T extends string>(v: unknown, field: string, values: readonly T[]): T {
  if (typeof v !== 'string' || !values.includes(v as T)) {
    throw new InvalidPayloadError('', 'field ' + field + ' has invalid value: ' + String(v));
  }
  return v as T;
}

function asBase64(v: unknown, field: string): string {
  const s = asString(v, field, LIMITS.base64);
  if (s.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) {
    throw new InvalidPayloadError('', 'field ' + field + ' must be base64 string');
  }
  return s;
}

function asPayloadObject(payload: unknown, type: WSMessageType): Record<string, unknown> {
  if (!isObject(payload)) {
    throw new InvalidPayloadError(type, 'payload must be object');
  }
  return payload;
}

// ===== per-message validators =====

function validateEmptyPayload(payload: unknown): Record<string, never> {
  if (payload !== undefined && !isObject(payload)) {
    throw new InvalidPayloadError('', 'payload must be object or omitted');
  }
  return {};
}

function validateCmdFetchFilePayload(payload: unknown): CmdFetchFilePayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_FETCH_FILE);
  return {
    transferId: asNonEmptyString(p.transferId, 'transferId'),
    token: asNonEmptyString(p.token, 'token', LIMITS.token),
    rangeStart: asOptionalNonNegativeInt(p.rangeStart, 'rangeStart', Number.MAX_SAFE_INTEGER),
    rangeEnd: asOptionalNonNegativeInt(p.rangeEnd, 'rangeEnd', Number.MAX_SAFE_INTEGER),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
  };
}

const CANCEL_REASONS = ['user_cancel', 'client_disconnect', 'session_revoked', 'proxy_closed', 'timeout'] as const;
const UPLOAD_CANCEL_REASONS = ['user_cancel', 'client_disconnect', 'timeout'] as const;

function validateCmdCancelTransferPayload(payload: unknown): CmdCancelTransferPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_CANCEL_TRANSFER);
  const reason = p.reason === undefined ? undefined : asEnum(p.reason, 'reason', CANCEL_REASONS);
  return {
    transferId: asNonEmptyString(p.transferId, 'transferId'),
    reason,
  };
}

function validateCmdListDirPayload(payload: unknown): CmdListDirPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_LIST_DIR);
  return {
    path: asNonEmptyString(p.path, 'path', LIMITS.path),
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateCmdListAllowedPayload(payload: unknown): {
  requestId: string;
  clientId?: string;
  sessionId?: string;
} {
  const p = asPayloadObject(payload, WSMessageType.CMD_LIST_ALLOWED);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateCmdRequestDownloadPayload(payload: unknown): CmdRequestDownloadPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_REQUEST_DOWNLOAD);
  return {
    filePath: asNonEmptyString(p.filePath, 'filePath', LIMITS.path),
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateCmdRequestPreviewPayload(payload: unknown): CmdRequestPreviewPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_REQUEST_PREVIEW);
  return {
    filePath: asNonEmptyString(p.filePath, 'filePath', LIMITS.path),
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

const UPLOAD_CATEGORIES = ['images', 'videos', 'documents', 'archives', 'markdown'] as const;
const UPLOAD_CONFLICT_POLICIES = ['rename', 'overwrite', 'skip'] as const;
// Host 目前固定返回 5 个配置目录；上限用于阻止恶意端强制解析超大数组
const MAX_UPLOAD_TARGETS = 16;
// 协议层的解析上限（100 GiB）。Host 实际执行 100 MB 单文件上限，
// 并在 UPLOAD_START 返回明确的 INVALID_UPLOAD_SIZE；Web 用
// MAX_UPLOAD_FILE_BYTES 在读取/哈希前提前拦截。
const MAX_UPLOAD_SIZE = 100 * 1024 * 1024 * 1024;
const MAX_UPLOAD_CHUNKS = 1_000_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const UPLOAD_RESUME_STATUSES = ['completed', 'skipped'] as const;

function validateUploadIntegrity(value: unknown): UploadIntegrity | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    throw new InvalidPayloadError(WSMessageType.UPLOAD_START, 'integrity must be an object');
  }
  if (value.algorithm !== 'sha256') {
    throw new InvalidPayloadError(WSMessageType.UPLOAD_START, "integrity.algorithm must be 'sha256'");
  }
  // 允许大写输入，统一规范化为小写，Host 比较时无需再处理大小写
  const digest = asString(value.digest, 'integrity.digest', 64).toLowerCase();
  if (!SHA256_HEX.test(digest)) {
    throw new InvalidPayloadError(WSMessageType.UPLOAD_START, 'integrity.digest must be 64 hex characters');
  }
  return { algorithm: 'sha256', digest };
}

function validateCmdUploadFileChunkPayload(payload: unknown): CmdUploadFileChunkPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_UPLOAD_FILE_CHUNK);
  const totalChunks = asNonNegativeInt(p.totalChunks, 'totalChunks', MAX_UPLOAD_CHUNKS);
  const chunkIndex = asNonNegativeInt(p.chunkIndex, 'chunkIndex', MAX_UPLOAD_CHUNKS - 1);
  if (totalChunks < 1 || chunkIndex >= totalChunks) {
    throw new InvalidPayloadError(
      WSMessageType.CMD_UPLOAD_FILE_CHUNK,
      'chunkIndex must be lower than totalChunks and totalChunks must be >= 1',
    );
  }
  return {
    uploadId: asUploadId(p.uploadId),
    fileName: asPlainFileName(p.fileName, 'fileName'),
    mimeType: asString(p.mimeType, 'mimeType', LIMITS.name),
    category: asEnum(p.category, 'category', UPLOAD_CATEGORIES),
    chunkIndex,
    totalChunks,
    totalSize: asNonNegativeInt(p.totalSize, 'totalSize', MAX_UPLOAD_SIZE),
    data: asBase64(p.data, 'data'),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateUploadStartPayload(payload: unknown): UploadStartPayload {
  const p = asPayloadObject(payload, WSMessageType.UPLOAD_START);
  return {
    uploadId: asUploadId(p.uploadId),
    fileName: asPlainFileName(p.fileName, 'fileName'),
    mimeType: asString(p.mimeType, 'mimeType', LIMITS.name),
    category: asEnum(p.category, 'category', UPLOAD_CATEGORIES),
    totalSize: asNonNegativeInt(p.totalSize, 'totalSize', MAX_UPLOAD_SIZE),
    targetCategory: p.targetCategory === undefined
      ? undefined
      : asEnum(p.targetCategory, 'targetCategory', UPLOAD_CATEGORIES),
    conflictPolicy: p.conflictPolicy === undefined
      ? undefined
      : asEnum(p.conflictPolicy, 'conflictPolicy', UPLOAD_CONFLICT_POLICIES),
    integrity: validateUploadIntegrity(p.integrity),
    resumable: p.resumable === undefined ? undefined : asBoolean(p.resumable, 'resumable'),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateUploadEndPayload(payload: unknown): UploadEndPayload {
  const p = asPayloadObject(payload, WSMessageType.UPLOAD_END);
  return {
    uploadId: asUploadId(p.uploadId),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateUploadCancelPayload(payload: unknown): UploadCancelPayload {
  const p = asPayloadObject(payload, WSMessageType.UPLOAD_CANCEL);
  return {
    uploadId: asUploadId(p.uploadId),
    reason: p.reason === undefined ? undefined : asEnum(p.reason, 'reason', UPLOAD_CANCEL_REASONS),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateCmdUploadResumePayload(payload: unknown): CmdUploadResumePayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_UPLOAD_RESUME);
  return {
    uploadId: asUploadId(p.uploadId),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespUploadResumePayload(payload: unknown): RespUploadResumePayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_UPLOAD_RESUME);
  return {
    uploadId: asUploadId(p.uploadId),
    receivedBytes: asNonNegativeInt(p.receivedBytes, 'receivedBytes', MAX_UPLOAD_SIZE),
    nextSeq: asNonNegativeInt(p.nextSeq, 'nextSeq', MAX_UPLOAD_CHUNKS),
    totalSize: asNonNegativeInt(p.totalSize, 'totalSize', MAX_UPLOAD_SIZE),
    status: p.status === undefined
      ? undefined
      : asEnum(p.status, 'status', UPLOAD_RESUME_STATUSES),
    savedPath: p.savedPath === undefined
      ? undefined
      : asNonEmptyString(p.savedPath, 'savedPath', LIMITS.path),
    error: p.error === undefined ? undefined : asString(p.error, 'error', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateCmdListUploadTargetsPayload(payload: unknown): CmdListUploadTargetsPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_LIST_UPLOAD_TARGETS);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId', LIMITS.id),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateUploadTarget(value: unknown, index: number): UploadTargetInfo {
  if (!isObject(value)) {
    throw new InvalidPayloadError('', `targets[${index}] must be object`);
  }
  return {
    category: asEnum(value.category, `targets[${index}].category`, UPLOAD_CATEGORIES),
    path: asNonEmptyString(value.path, `targets[${index}].path`, LIMITS.path),
  };
}

function validateRespUploadTargetsPayload(payload: unknown): RespUploadTargetsPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_UPLOAD_TARGETS);
  if (!Array.isArray(p.targets)) {
    throw new InvalidPayloadError('', 'targets must be array');
  }
  if (p.targets.length > MAX_UPLOAD_TARGETS) {
    throw new InvalidPayloadError('', `targets exceeds ${MAX_UPLOAD_TARGETS} entries`);
  }
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId', LIMITS.id),
    targets: p.targets.map((target, index) => validateUploadTarget(target, index)),
    error: asOptionalString(p.error, 'error', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateCmdUploadPrecheckPayload(payload: unknown): CmdUploadPrecheckPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_UPLOAD_PRECHECK);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId', LIMITS.id),
    fileName: asPlainFileName(p.fileName, 'fileName'),
    category: asEnum(p.category, 'category', UPLOAD_CATEGORIES),
    targetCategory: p.targetCategory === undefined
      ? undefined
      : asEnum(p.targetCategory, 'targetCategory', UPLOAD_CATEGORIES),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespUploadPrecheckPayload(payload: unknown): RespUploadPrecheckPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_UPLOAD_PRECHECK);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId', LIMITS.id),
    fileName: asPlainFileName(p.fileName, 'fileName'),
    exists: asBoolean(p.exists, 'exists'),
    suggestedName: p.suggestedName === undefined
      ? undefined
      : asPlainFileName(p.suggestedName, 'suggestedName'),
    error: asOptionalString(p.error, 'error', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespUploadProgressPayload(payload: unknown): RespUploadProgressPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_UPLOAD_PROGRESS);
  return {
    uploadId: asUploadId(p.uploadId),
    receivedBytes: asNonNegativeInt(p.receivedBytes, 'receivedBytes', MAX_UPLOAD_SIZE),
    totalSize: asNonNegativeInt(p.totalSize, 'totalSize', MAX_UPLOAD_SIZE),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateMsgTextPayload(payload: unknown): MsgTextPayload & {
  clientId?: string;
  sessionId?: string;
  messageId?: string;
  senderType?: string;
} {
  const p = asPayloadObject(payload, WSMessageType.MSG_TEXT);
  return {
    content: asNonEmptyString(p.content, 'content', LIMITS.text),
    senderId: asOptionalNonEmptyString(p.senderId, 'senderId'),
    senderLabel: asOptionalString(p.senderLabel, 'senderLabel', LIMITS.name),
    // 路由字段：Host → Client 的消息用 clientId 定位接收方，必须保留
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
    messageId: asOptionalNonEmptyString(p.messageId, 'messageId'),
    senderType: p.senderType === undefined
      ? undefined
      : asEnum(p.senderType, 'senderType', ['host', 'client', 'system'] as const),
    // 幂等键与发送时刻：Relay 用前者去重，接收端用后者展示原始发送时间
    idempotencyKey: asOptionalIdempotencyKey(p.idempotencyKey),
    clientTimestamp: asOptionalNonNegativeInt(p.clientTimestamp, 'clientTimestamp', LIMITS.epochMs),
  };
}

/**
 * 幂等键：发送端生成、重发保持不变。
 *
 * 限定 URL 安全字符集：它会作为主键参与落库与日志，不接受任意字符串。
 */
function asOptionalIdempotencyKey(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  const s = asNonEmptyString(v, 'idempotencyKey', LIMITS.id);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) {
    throw new InvalidPayloadError('', 'field idempotencyKey contains invalid characters');
  }
  return s;
}

function validateMsgAcceptedPayload(payload: unknown): MsgAcceptedPayload {
  const p = asPayloadObject(payload, WSMessageType.MSG_ACCEPTED);
  return {
    messageId: asNonEmptyString(p.messageId, 'messageId'),
    seq: asNonNegativeInt(p.seq, 'seq', Number.MAX_SAFE_INTEGER),
    acceptedAt: asNonNegativeInt(p.acceptedAt, 'acceptedAt', LIMITS.epochMs),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateMsgDeliveredPayload(payload: unknown): MsgDeliveredPayload {
  const p = asPayloadObject(payload, WSMessageType.MSG_DELIVERED);
  return {
    messageId: asNonEmptyString(p.messageId, 'messageId'),
    deliveredAt: asNonNegativeInt(p.deliveredAt, 'deliveredAt', LIMITS.epochMs),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateMsgDeliveryReceiptPayload(payload: unknown): MsgDeliveryReceiptPayload {
  const p = asPayloadObject(payload, WSMessageType.MSG_DELIVERY_RECEIPT);
  return {
    messageId: asNonEmptyString(p.messageId, 'messageId'),
    deliveredAt: asNonNegativeInt(p.deliveredAt, 'deliveredAt', LIMITS.epochMs),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

const MSG_LEVELS = ['info', 'warning', 'error'] as const;

function validateMsgSystemPayload(payload: unknown): MsgSystemPayload {
  const p = asPayloadObject(payload, WSMessageType.MSG_SYSTEM);
  return {
    content: asNonEmptyString(p.content, 'content', LIMITS.text),
    level: asEnum(p.level, 'level', MSG_LEVELS),
  };
}

function validateMsgNotificationPayload(payload: unknown): {
  message?: string;
  content?: string;
  level?: (typeof MSG_LEVELS)[number];
  clientId?: string;
  sessionId?: string;
} {
  const p = asPayloadObject(payload, WSMessageType.MSG_NOTIFICATION);
  return {
    message: asOptionalString(p.message, 'message', LIMITS.text),
    content: asOptionalString(p.content, 'content', LIMITS.text),
    level: p.level === undefined ? undefined : asEnum(p.level, 'level', MSG_LEVELS),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespFileChunkPayload(payload: unknown): RespFileChunkPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_FILE_CHUNK);
  return {
    transferId: asNonEmptyString(p.transferId, 'transferId'),
    seq: asNonNegativeInt(p.seq, 'seq', Number.MAX_SAFE_INTEGER),
    data: asBase64(p.data, 'data'),
    eof: asBoolean(p.eof, 'eof'),
    totalSize: asOptionalNonNegativeInt(p.totalSize, 'totalSize', Number.MAX_SAFE_INTEGER),
    rangeStart: asOptionalNonNegativeInt(p.rangeStart, 'rangeStart', Number.MAX_SAFE_INTEGER),
    rangeEnd: asOptionalNonNegativeInt(p.rangeEnd, 'rangeEnd', Number.MAX_SAFE_INTEGER),
    contentType: asOptionalString(p.contentType, 'contentType', LIMITS.name),
    fileName: p.fileName === undefined ? undefined : asPlainFileName(p.fileName, 'fileName'),
  };
}

function validateRespFileErrorPayload(payload: unknown): RespFileErrorPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_FILE_ERROR);
  return {
    transferId: asNonEmptyString(p.transferId, 'transferId'),
    code: asNonEmptyString(p.code, 'code', LIMITS.errorCode),
    message: asString(p.message, 'message', LIMITS.errorMessage),
  };
}

function validateFileEntry(entry: unknown): FileEntry {
  if (!isObject(entry)) {
    throw new InvalidPayloadError('', 'entry must be object');
  }
  return {
    name: asNonEmptyString(entry.name, 'entry.name', LIMITS.name),
    path: asNonEmptyString(entry.path, 'entry.path', LIMITS.path),
    type: asEnum(entry.type, 'entry.type', ['file', 'dir'] as const),
    size: asNonNegativeInt(entry.size, 'entry.size', Number.MAX_SAFE_INTEGER),
    modifiedAt: asFiniteNumber(entry.modifiedAt, 'entry.modifiedAt'),
    extension: asString(entry.extension, 'entry.extension', 32),
    isPreviewable: asBoolean(entry.isPreviewable, 'entry.isPreviewable'),
    permission: entry.permission === undefined
      ? undefined
      : asEnum(entry.permission, 'entry.permission', ['readonly', 'download'] as const),
  };
}

function validateRespDirListPayload(payload: unknown): RespDirListPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_DIR_LIST);
  if (!Array.isArray(p.entries)) {
    throw new InvalidPayloadError(WSMessageType.RESP_DIR_LIST, 'entries must be array');
  }
  if (p.entries.length > LIMITS.entries) {
    throw new InvalidPayloadError(WSMessageType.RESP_DIR_LIST, 'entries exceeds ' + LIMITS.entries);
  }
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    path: asNullableString(p.path, 'path', LIMITS.path),
    entries: p.entries.map(validateFileEntry),
    parentPath: asNullableString(p.parentPath, 'parentPath', LIMITS.path),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespDirErrorPayload(payload: unknown): RespDirErrorPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_DIR_ERROR);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    code: asNonEmptyString(p.code, 'code', LIMITS.errorCode),
    message: asString(p.message, 'message', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespDownloadReadyPayload(payload: unknown): RespDownloadReadyPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_DOWNLOAD_READY);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    downloadUrl: asNonEmptyString(p.downloadUrl, 'downloadUrl', LIMITS.url),
    fileName: asPlainFileName(p.fileName, 'fileName'),
    fileSize: asNonNegativeInt(p.fileSize, 'fileSize', Number.MAX_SAFE_INTEGER),
    expiresAt: asNonNegativeInt(p.expiresAt, 'expiresAt', Number.MAX_SAFE_INTEGER),
    resourceId: asOptionalNonEmptyString(p.resourceId, 'resourceId'),
    p2pHandle: asOptionalNonEmptyString(p.p2pHandle, 'p2pHandle', LIMITS.id),
    etag: asOptionalNonEmptyString(p.etag, 'etag', LIMITS.etag),
    lastModified: asOptionalNonEmptyString(p.lastModified, 'lastModified', LIMITS.httpDate),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespDownloadErrorPayload(payload: unknown): RespDownloadErrorPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_DOWNLOAD_ERROR);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    code: asNonEmptyString(p.code, 'code', LIMITS.errorCode),
    message: asString(p.message, 'message', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

// 必须与 `FileCategory` 完全一致：Host 直接回传 `getFileCategory()` 的结果，
// 少一个取值就会让整帧响应被丢弃（视频预览曾因此变成代理超时）。
const PREVIEW_CATEGORIES = [
  'image', 'text', 'pdf', 'video', 'spreadsheet', 'document', 'unknown',
] as const satisfies readonly FileCategory[];

function validateRespPreviewReadyPayload(payload: unknown): RespPreviewReadyPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_PREVIEW_READY);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    previewUrl: asNonEmptyString(p.previewUrl, 'previewUrl', LIMITS.url),
    fileName: asPlainFileName(p.fileName, 'fileName'),
    fileSize: asNonNegativeInt(p.fileSize, 'fileSize', Number.MAX_SAFE_INTEGER),
    extension: asString(p.extension, 'extension', 32),
    category: asEnum(p.category, 'category', PREVIEW_CATEGORIES),
    expiresAt: asNonNegativeInt(p.expiresAt, 'expiresAt', Number.MAX_SAFE_INTEGER),
    resourceId: asOptionalNonEmptyString(p.resourceId, 'resourceId'),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespPreviewErrorPayload(payload: unknown): RespPreviewErrorPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_PREVIEW_ERROR);
  return {
    requestId: asNonEmptyString(p.requestId, 'requestId'),
    code: asNonEmptyString(p.code, 'code', LIMITS.errorCode),
    message: asString(p.message, 'message', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespUploadAckPayload(payload: unknown): RespUploadAckPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_UPLOAD_ACK);
  return {
    uploadId: asNonEmptyString(p.uploadId, 'uploadId'),
    fileName: asPlainFileName(p.fileName, 'fileName'),
    savedPath: asNonEmptyString(p.savedPath, 'savedPath', LIMITS.path),
    fileSize: asNonNegativeInt(p.fileSize, 'fileSize', Number.MAX_SAFE_INTEGER),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespUploadErrorPayload(payload: unknown): RespUploadErrorPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_UPLOAD_ERROR);
  return {
    uploadId: asNonEmptyString(p.uploadId, 'uploadId'),
    code: asOptionalNonEmptyString(p.code, 'code', LIMITS.errorCode),
    message: asString(p.message, 'message', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

const TRANSFER_STATES = [
  TransferState.PENDING,
  TransferState.ACCEPTED,
  TransferState.STREAMING,
  TransferState.PAUSED,
  TransferState.CANCELLED,
  TransferState.FAILED,
  TransferState.COMPLETED,
] as const;

function validateRespTransferStatePayload(payload: unknown): RespTransferStatePayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_TRANSFER_STATE);
  return {
    transferId: asNonEmptyString(p.transferId, 'transferId'),
    state: asEnum(p.state, 'state', TRANSFER_STATES),
    transferredBytes: asOptionalNonNegativeInt(p.transferredBytes, 'transferredBytes', Number.MAX_SAFE_INTEGER),
    expectedBytes: asOptionalNonNegativeInt(p.expectedBytes, 'expectedBytes', Number.MAX_SAFE_INTEGER),
    errorCode: asOptionalString(p.errorCode, 'errorCode', LIMITS.errorCode),
    errorMessage: asOptionalString(p.errorMessage, 'errorMessage', LIMITS.errorMessage),
    cancelReason: p.cancelReason === undefined
      ? undefined
      : asEnum(p.cancelReason, 'cancelReason', CANCEL_REASONS),
  };
}

function validateClientJoinedPayload(payload: unknown): ClientJoinedPayload {
  const p = asPayloadObject(payload, WSMessageType.CLIENT_JOINED);
  const result: ClientJoinedPayload = {
    clientId: asNonEmptyString(p.clientId, 'clientId'),
    clientLabel: asString(p.clientLabel, 'clientLabel', LIMITS.name),
    timestamp: asNonNegativeInt(p.timestamp, 'timestamp', Number.MAX_SAFE_INTEGER),
  };
  if (p.resync === true) result.resync = true;
  return result;
}

function validateClientLeftPayload(payload: unknown): ClientLeftPayload {
  const p = asPayloadObject(payload, WSMessageType.CLIENT_LEFT);
  return {
    clientId: asNonEmptyString(p.clientId, 'clientId'),
    timestamp: asNonNegativeInt(p.timestamp, 'timestamp', Number.MAX_SAFE_INTEGER),
  };
}

function validateHostOnlinePayload(payload: unknown): HostOnlinePayload {
  const p = asPayloadObject(payload, WSMessageType.HOST_ONLINE);
  return {
    hostId: asNonEmptyString(p.hostId, 'hostId'),
    hostName: asString(p.hostName, 'hostName', LIMITS.name),
    timestamp: asNonNegativeInt(p.timestamp, 'timestamp', Number.MAX_SAFE_INTEGER),
  };
}

function validateHostOfflinePayload(payload: unknown): HostOfflinePayload {
  const p = asPayloadObject(payload, WSMessageType.HOST_OFFLINE);
  return {
    hostId: asNonEmptyString(p.hostId, 'hostId'),
    timestamp: asNonNegativeInt(p.timestamp, 'timestamp', Number.MAX_SAFE_INTEGER),
  };
}

function validateSessionRevokedPayload(payload: unknown): SessionRevokedPayload {
  const p = asPayloadObject(payload, WSMessageType.SESSION_REVOKED);
  return {
    sessionId: asNonEmptyString(p.sessionId, 'sessionId'),
    reason: asString(p.reason, 'reason', LIMITS.name),
    timestamp: asNonNegativeInt(p.timestamp, 'timestamp', Number.MAX_SAFE_INTEGER),
  };
}

// ===== P2P transfer control =====
const P2P_TRANSFER_MODES = ['download', 'upload'] as const;
const P2P_CANCEL_REASONS = ['user_cancel', 'client_disconnect', 'timeout'] as const;
const P2P_TRANSFER_ID = /^[A-Za-z0-9_-]+$/;

function asP2pTransferId(v: unknown): string {
  const s = asNonEmptyString(v, 'transferId', LIMITS.id);
  if (!P2P_TRANSFER_ID.test(s)) {
    throw new InvalidPayloadError('', 'field transferId contains invalid characters');
  }
  return s;
}

function validateCmdP2pTransferStartPayload(payload: unknown): CmdP2pTransferStartPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_P2P_TRANSFER_START);
  const mode = asEnum(p.mode, 'mode', P2P_TRANSFER_MODES);
  const transferId = asP2pTransferId(p.transferId);
  const token = p.token === undefined ? undefined : asNonEmptyString(p.token, 'token', LIMITS.token);
  const p2pHandle = p.p2pHandle === undefined
    ? undefined
    : asNonEmptyString(p.p2pHandle, 'p2pHandle', LIMITS.id);
  const rangeStart = asOptionalNonNegativeInt(p.rangeStart, 'rangeStart', Number.MAX_SAFE_INTEGER);
  const rangeEnd = asOptionalNonNegativeInt(p.rangeEnd, 'rangeEnd', Number.MAX_SAFE_INTEGER);
  const upload = p.upload === undefined ? undefined : validateUploadStartPayload(p.upload);

  if (mode === 'download') {
    if ((token === undefined) === (p2pHandle === undefined)) {
      throw new InvalidPayloadError(
        WSMessageType.CMD_P2P_TRANSFER_START,
        'exactly one of token or p2pHandle is required for download',
      );
    }
    if (upload) {
      throw new InvalidPayloadError(WSMessageType.CMD_P2P_TRANSFER_START, 'upload metadata is not allowed for download');
    }
  } else {
    if (!upload) {
      throw new InvalidPayloadError(WSMessageType.CMD_P2P_TRANSFER_START, 'upload metadata is required for upload');
    }
    if (token || p2pHandle) {
      throw new InvalidPayloadError(WSMessageType.CMD_P2P_TRANSFER_START, 'download authorization is not allowed for upload');
    }
    if (rangeStart !== undefined || rangeEnd !== undefined) {
      throw new InvalidPayloadError(WSMessageType.CMD_P2P_TRANSFER_START, 'range is not allowed for upload');
    }
    if (upload.uploadId !== transferId) {
      throw new InvalidPayloadError(WSMessageType.CMD_P2P_TRANSFER_START, 'transferId must equal uploadId');
    }
  }

  return {
    transferId,
    mode,
    token,
    p2pHandle,
    rangeStart,
    rangeEnd,
    upload,
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateCmdP2pTransferCancelPayload(payload: unknown): CmdP2pTransferCancelPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_P2P_TRANSFER_CANCEL);
  return {
    transferId: asP2pTransferId(p.transferId),
    reason: p.reason === undefined ? undefined : asEnum(p.reason, 'reason', P2P_CANCEL_REASONS),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateCmdP2pUploadStopPayload(payload: unknown): CmdP2pUploadStopPayload {
  const p = asPayloadObject(payload, WSMessageType.CMD_P2P_UPLOAD_STOP);
  return {
    transferId: asP2pTransferId(p.transferId),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespP2pTransferAcceptedPayload(payload: unknown): RespP2pTransferAcceptedPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_P2P_TRANSFER_ACCEPTED);
  return {
    transferId: asP2pTransferId(p.transferId),
    mode: asEnum(p.mode, 'mode', P2P_TRANSFER_MODES),
    totalSize: asOptionalNonNegativeInt(p.totalSize, 'totalSize', Number.MAX_SAFE_INTEGER),
    rangeStart: asOptionalNonNegativeInt(p.rangeStart, 'rangeStart', Number.MAX_SAFE_INTEGER),
    rangeEnd: asOptionalNonNegativeInt(p.rangeEnd, 'rangeEnd', Number.MAX_SAFE_INTEGER),
    etag: asOptionalNonEmptyString(p.etag, 'etag', LIMITS.etag),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespP2pTransferProgressPayload(payload: unknown): RespP2pTransferProgressPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_P2P_TRANSFER_PROGRESS);
  return {
    transferId: asP2pTransferId(p.transferId),
    mode: asEnum(p.mode, 'mode', P2P_TRANSFER_MODES),
    transferredBytes: asNonNegativeInt(p.transferredBytes, 'transferredBytes', Number.MAX_SAFE_INTEGER),
    totalBytes: asOptionalNonNegativeInt(p.totalBytes, 'totalBytes', Number.MAX_SAFE_INTEGER),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespP2pTransferCompletePayload(payload: unknown): RespP2pTransferCompletePayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_P2P_TRANSFER_COMPLETE);
  const sha256 = p.sha256 === undefined
    ? undefined
    : asString(p.sha256, 'sha256', 64).toLowerCase();
  if (sha256 !== undefined && !SHA256_HEX.test(sha256)) {
    throw new InvalidPayloadError(WSMessageType.RESP_P2P_TRANSFER_COMPLETE, 'sha256 must be 64 hex characters');
  }
  return {
    transferId: asP2pTransferId(p.transferId),
    mode: asEnum(p.mode, 'mode', P2P_TRANSFER_MODES),
    totalBytes: asOptionalNonNegativeInt(p.totalBytes, 'totalBytes', Number.MAX_SAFE_INTEGER),
    sha256,
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateRespP2pTransferErrorPayload(payload: unknown): RespP2pTransferErrorPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_P2P_TRANSFER_ERROR);
  return {
    transferId: asP2pTransferId(p.transferId),
    code: asNonEmptyString(p.code, 'code', LIMITS.errorCode),
    message: asString(p.message, 'message', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

const TRANSFER_ACK_KINDS_WIRE = ['received', 'written', 'checkpointed', 'committed'] as const;

function validateRespP2pTransferAckPayload(payload: unknown): RespP2pTransferAckPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_P2P_TRANSFER_ACK);
  const receivedOffset = asNonNegativeInt(p.receivedOffset, 'receivedOffset', Number.MAX_SAFE_INTEGER);
  const durableOffset = asNonNegativeInt(p.durableOffset, 'durableOffset', Number.MAX_SAFE_INTEGER);
  if (durableOffset > receivedOffset) {
    throw new InvalidPayloadError(
      WSMessageType.RESP_P2P_TRANSFER_ACK,
      'durableOffset must not exceed receivedOffset',
    );
  }
  return {
    transferId: asP2pTransferId(p.transferId),
    attemptId: asP2pTransferId(p.attemptId),
    peerGeneration: asNonNegativeInt(p.peerGeneration, 'peerGeneration', Number.MAX_SAFE_INTEGER),
    ackKind: asEnum(p.ackKind, 'ackKind', TRANSFER_ACK_KINDS_WIRE),
    nextExpectedSeq: asNonNegativeInt(p.nextExpectedSeq, 'nextExpectedSeq', Number.MAX_SAFE_INTEGER),
    receivedOffset,
    durableOffset,
    updatedAt: asNonNegativeInt(p.updatedAt, 'updatedAt', Number.MAX_SAFE_INTEGER),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

const P2P_UPLOAD_STOP_STATUSES = ['paused', 'completed', 'unknown'] as const;

function validateRespP2pUploadStoppedPayload(payload: unknown): RespP2pUploadStoppedPayload {
  const p = asPayloadObject(payload, WSMessageType.RESP_P2P_UPLOAD_STOPPED);
  return {
    transferId: asP2pTransferId(p.transferId),
    status: asEnum(p.status, 'status', P2P_UPLOAD_STOP_STATUSES),
    receivedBytes: asNonNegativeInt(p.receivedBytes, 'receivedBytes', Number.MAX_SAFE_INTEGER),
    nextSeq: asNonNegativeInt(p.nextSeq, 'nextSeq', Number.MAX_SAFE_INTEGER),
    totalSize: asNonNegativeInt(p.totalSize, 'totalSize', Number.MAX_SAFE_INTEGER),
    savedPath: asOptionalNonEmptyString(p.savedPath, 'savedPath', LIMITS.path),
    sha256: p.sha256 === undefined
      ? undefined
      : asOptionalNonEmptyString(p.sha256, 'sha256', 64)?.toLowerCase(),
    message: asOptionalString(p.message, 'message', LIMITS.errorMessage),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

function validateHostDirsUpdatedPayload(payload: unknown): { timestamp?: number } {
  const p = payload === undefined ? {} : asPayloadObject(payload, WSMessageType.HOST_DIRS_UPDATED);
  return {
    timestamp: asOptionalNonNegativeInt(p.timestamp, 'timestamp', Number.MAX_SAFE_INTEGER),
  };
}

function validateErrorPayload(payload: unknown): ErrorPayload {
  const p = asPayloadObject(payload, WSMessageType.ERROR);
  return {
    code: asNonEmptyString(p.code, 'code', LIMITS.errorCode),
    message: asString(p.message, 'message', LIMITS.errorMessage),
  };
}

function validateAckPayload(payload: unknown): { message?: string; type?: 'host' | 'client' } {
  const p = asPayloadObject(payload, WSMessageType.ACK);
  return {
    message: asOptionalString(p.message, 'message', LIMITS.errorMessage),
    type: p.type === undefined ? undefined : asEnum(p.type, 'type', ['host', 'client'] as const),
  };
}

// ===== RTC signaling =====
// SDP（64 KiB）与单条 candidate（4 KiB）必须有硬上限，避免恶意端用超大信令
// 占用 Relay 内存。语义上也拒绝把 candidate 塞进 offer/answer 等错配字段。
const RTC_SIGNAL_KINDS = [
  'offer',
  'answer',
  'ice-candidate',
  'ice-complete',
  'restart',
  'restart-accepted',
  'restart-complete',
  'restart-failed',
  'close',
] as const satisfies readonly RtcSignalKind[];
/** 允许携带 restart 载荷的信令类型 */
const RTC_RESTART_KINDS = [
  'restart',
  'restart-accepted',
  'restart-complete',
  'restart-failed',
] as const satisfies readonly RtcSignalKind[];
const RTC_RESTART_REASON_MAX = 120;
const RTC_RESTART_NONCE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const RTC_RESTART_CODE_MAX = 48;
const RTC_MAX_SDP_BYTES = 64 * 1024;
const RTC_MAX_CANDIDATE_CHARS = 4096;
const RTC_MAX_SDP_MID_CHARS = 256;
const RTC_MAX_USERNAME_FRAGMENT_CHARS = 256;
const RTC_SDP_TYPES = ['offer', 'answer'] as const;
const RTC_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const RTC_PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
const RTC_SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{64,256}$/;
const RTC_FINGERPRINT_PATTERN = /^sha-256(?: [0-9a-f]{2}(?::[0-9a-f]{2}){31})$/i;
const RTC_IDENTITY_ALGORITHMS = ['ecdsa-p256-sha256'] as const;

function validateRtcDescription(value: unknown): RtcSessionDescriptionPayload {
  if (!isObject(value)) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'description must be an object');
  }
  return {
    type: asEnum(value.type, 'description.type', RTC_SDP_TYPES),
    sdp: asNonEmptyString(value.sdp, 'description.sdp', RTC_MAX_SDP_BYTES),
  };
}

function validateRtcCandidate(value: unknown): RtcIceCandidatePayload {
  if (!isObject(value)) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'candidate must be an object');
  }
  const sdpMid = value.sdpMid === undefined
    ? undefined
    : asNullableString(value.sdpMid, 'candidate.sdpMid', RTC_MAX_SDP_MID_CHARS);
  const sdpMLineIndex = value.sdpMLineIndex === undefined
    ? undefined
    : value.sdpMLineIndex === null
      ? null
      : asNonNegativeInt(value.sdpMLineIndex, 'candidate.sdpMLineIndex', 65535);
  return {
    candidate: asNonEmptyString(value.candidate, 'candidate.candidate', RTC_MAX_CANDIDATE_CHARS),
    sdpMid,
    sdpMLineIndex,
    usernameFragment: asOptionalString(
      value.usernameFragment,
      'candidate.usernameFragment',
      RTC_MAX_USERNAME_FRAGMENT_CHARS,
    ),
  };
}

function validateRtcHostIdentity(value: unknown): RtcHostIdentityProof {
  if (!isObject(value)) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'hostIdentity must be an object');
  }
  if (value.version !== 1) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'hostIdentity.version must be 1');
  }
  const algorithm = asEnum(value.algorithm, 'hostIdentity.algorithm', RTC_IDENTITY_ALGORITHMS);
  const publicKey = asString(value.publicKey, 'hostIdentity.publicKey', 256);
  if (!RTC_PUBLIC_KEY_PATTERN.test(publicKey)) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'hostIdentity.publicKey is invalid');
  }
  const fingerprint = asString(value.fingerprint, 'hostIdentity.fingerprint', 128);
  if (!RTC_FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'hostIdentity.fingerprint is invalid');
  }
  const signature = asString(value.signature, 'hostIdentity.signature', 256);
  if (!RTC_SIGNATURE_PATTERN.test(signature)) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'hostIdentity.signature is invalid');
  }
  return {
    version: 1,
    algorithm,
    publicKey,
    fingerprint: `sha-256 ${fingerprint.slice('sha-256 '.length).toUpperCase()}`,
    signature,
  };
}

/**
 * restart 载荷校验。
 *
 * 只接受结构化字段：reason/code 是已脱敏短文本，nonce 用于幂等，数值字段
 * 有上限。拒绝未知键，避免把 SDP/candidate 之类的内容塞进重启消息。
 */
function validateRtcRestartInfo(value: unknown): RtcRestartInfo {
  if (!isObject(value)) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'restart must be an object');
  }
  const out: RtcRestartInfo = {};
  if (value.reason !== undefined) {
    out.reason = sanitizeTelemetryText(
      asOptionalString(value.reason, 'restart.reason', RTC_RESTART_REASON_MAX) ?? '',
    );
  }
  if (value.nonce !== undefined) {
    const nonce = asString(value.nonce, 'restart.nonce', 64);
    if (!RTC_RESTART_NONCE_PATTERN.test(nonce)) {
      throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'restart.nonce is invalid');
    }
    out.nonce = nonce;
  }
  if (value.nextGeneration !== undefined) {
    out.nextGeneration = asNonNegativeInt(value.nextGeneration, 'restart.nextGeneration', 65535);
  }
  if (value.selectedPath !== undefined) {
    out.selectedPath = asEnum(value.selectedPath, 'restart.selectedPath', ['direct', 'turn'] as const);
  }
  if (value.code !== undefined) {
    out.code = asString(value.code, 'restart.code', RTC_RESTART_CODE_MAX);
  }
  if (value.retryAfterMs !== undefined) {
    out.retryAfterMs = asNonNegativeInt(value.retryAfterMs, 'restart.retryAfterMs', 600_000);
  }
  if (value.fallbackAllowed !== undefined) {
    if (typeof value.fallbackAllowed !== 'boolean') {
      throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'restart.fallbackAllowed must be boolean');
    }
    out.fallbackAllowed = value.fallbackAllowed;
  }
  return out;
}

function validateRtcSignalPayload(payload: unknown): RtcSignalPayload {
  const p = asPayloadObject(payload, WSMessageType.RTC_SIGNAL);
  if (p.version !== 1) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'version must be 1');
  }
  const kind = asEnum(p.kind, 'kind', RTC_SIGNAL_KINDS);
  const description = p.description === undefined ? undefined : validateRtcDescription(p.description);
  const candidate = p.candidate === undefined ? undefined : validateRtcCandidate(p.candidate);

  if (kind === 'offer' || kind === 'answer') {
    if (!description || description.type !== kind) {
      throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'description.type must match kind');
    }
    if (candidate) {
      throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'candidate is not allowed in an offer/answer');
    }
  } else if (kind === 'ice-candidate') {
    if (!candidate) {
      throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'candidate is required for ice-candidate');
    }
    if (description) {
      throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'description is not allowed in ice-candidate');
    }
  } else if (description || candidate) {
    throw new InvalidPayloadError(
      WSMessageType.RTC_SIGNAL,
      'description/candidate are only allowed in offer, answer or ice-candidate',
    );
  }

  if (p.challenge !== undefined && kind !== 'offer') {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'challenge is only allowed in offer');
  }
  if (p.hostIdentity !== undefined && kind !== 'answer') {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'hostIdentity is only allowed in answer');
  }
  const restartKinds = RTC_RESTART_KINDS as readonly string[];
  if (p.restart !== undefined && !restartKinds.includes(kind)) {
    throw new InvalidPayloadError(
      WSMessageType.RTC_SIGNAL,
      'restart is only allowed in restart/restart-accepted/restart-complete/restart-failed',
    );
  }
  const restart = p.restart === undefined ? undefined : validateRtcRestartInfo(p.restart);
  const challenge = p.challenge === undefined
    ? undefined
    : asString(p.challenge, 'challenge', 128);
  if (challenge !== undefined && !RTC_CHALLENGE_PATTERN.test(challenge)) {
    throw new InvalidPayloadError(WSMessageType.RTC_SIGNAL, 'challenge is invalid');
  }
  const hostIdentity = p.hostIdentity === undefined
    ? undefined
    : validateRtcHostIdentity(p.hostIdentity);

  return {
    version: 1,
    kind,
    sessionId: asNonEmptyString(p.sessionId, 'sessionId'),
    signalId: asNonEmptyString(p.signalId, 'signalId'),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    ...(p.peerGeneration === undefined
      ? {}
      : { peerGeneration: asNonNegativeInt(p.peerGeneration, 'peerGeneration', 65535) }),
    ...(p.signalSeq === undefined
      ? {}
      : { signalSeq: asNonNegativeInt(p.signalSeq, 'signalSeq', Number.MAX_SAFE_INTEGER) }),
    description,
    candidate,
    ...(challenge !== undefined ? { challenge } : {}),
    ...(hostIdentity !== undefined ? { hostIdentity } : {}),
    ...(restart !== undefined ? { restart } : {}),
    sentAt: asNonNegativeInt(p.sentAt, 'sentAt', Number.MAX_SAFE_INTEGER),
  };
}

// ===== RTC 连接路径统计 =====
const RTC_REPORT_PATHS = ['direct', 'turn', 'relay', 'failed'] as const;
const RTC_CANDIDATE_TYPES = ['host', 'srflx', 'prflx', 'relay', 'unknown'] as const;
const RTC_TRANSPORT_TYPES = ['udp', 'tcp', 'tls', 'unknown'] as const;
const RTC_STATS_ROLES = ['host', 'client'] as const;
const RTC_MAX_FALLBACK_REASON = 256;
const RTC_MAX_TELEMETRY_ID = 128;
const RTC_TELEMETRY_ID_PATTERN = /^[A-Za-z0-9._:@-]+$/;
const RTC_MAX_TELEMETRY_METRIC = 7 * 24 * 60 * 60 * 1000;

function asOptionalTelemetryId(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length === 0 || v.length > RTC_MAX_TELEMETRY_ID || !RTC_TELEMETRY_ID_PATTERN.test(v)) {
    throw new InvalidPayloadError(WSMessageType.RTC_STATS, 'field ' + field + ' is invalid');
  }
  return v;
}

function validateRtcStatsPayload(payload: unknown): RtcStatsPayload {
  const p = asPayloadObject(payload, WSMessageType.RTC_STATS);
  if (p.version !== 1) {
    throw new InvalidPayloadError(WSMessageType.RTC_STATS, 'version must be 1');
  }
  const fallbackReason = asOptionalString(p.fallbackReason, 'fallbackReason', RTC_MAX_FALLBACK_REASON);
  const sanitizedReason = fallbackReason === undefined ? undefined : sanitizeTelemetryText(fallbackReason);
  return {
    version: 1,
    path: asEnum(p.path, 'path', RTC_REPORT_PATHS),
    role: p.role === undefined ? undefined : asEnum(p.role, 'role', RTC_STATS_ROLES),
    selectedLocalType: p.selectedLocalType === undefined
      ? undefined
      : asEnum(p.selectedLocalType, 'selectedLocalType', RTC_CANDIDATE_TYPES),
    selectedRemoteType: p.selectedRemoteType === undefined
      ? undefined
      : asEnum(p.selectedRemoteType, 'selectedRemoteType', RTC_CANDIDATE_TYPES),
    transportType: p.transportType === undefined
      ? undefined
      : asEnum(p.transportType, 'transportType', RTC_TRANSPORT_TYPES),
    rttMs: asOptionalNonNegativeInt(p.rttMs, 'rttMs', 600_000),
    bytesSent: asOptionalNonNegativeInt(p.bytesSent, 'bytesSent', Number.MAX_SAFE_INTEGER),
    bytesReceived: asOptionalNonNegativeInt(p.bytesReceived, 'bytesReceived', Number.MAX_SAFE_INTEGER),
    durationMs: asOptionalNonNegativeInt(p.durationMs, 'durationMs', 7 * 24 * 60 * 60 * 1000),
    fallbackReason: sanitizedReason,
    connectionId: asOptionalTelemetryId(p.connectionId, 'connectionId'),
    transferId: asOptionalTelemetryId(p.transferId, 'transferId'),
    attemptId: asOptionalTelemetryId(p.attemptId, 'attemptId'),
    peerGeneration: asOptionalNonNegativeInt(p.peerGeneration, 'peerGeneration', Number.MAX_SAFE_INTEGER),
    handshakeMs: asOptionalNonNegativeInt(p.handshakeMs, 'handshakeMs', RTC_MAX_TELEMETRY_METRIC),
    iceMs: asOptionalNonNegativeInt(p.iceMs, 'iceMs', RTC_MAX_TELEMETRY_METRIC),
    ttfbMs: asOptionalNonNegativeInt(p.ttfbMs, 'ttfbMs', RTC_MAX_TELEMETRY_METRIC),
    throughputBps: asOptionalNonNegativeInt(p.throughputBps, 'throughputBps', Number.MAX_SAFE_INTEGER),
    bufferedBytes: asOptionalNonNegativeInt(p.bufferedBytes, 'bufferedBytes', Number.MAX_SAFE_INTEGER),
    receiverWriteLatencyMs: asOptionalNonNegativeInt(p.receiverWriteLatencyMs, 'receiverWriteLatencyMs', RTC_MAX_TELEMETRY_METRIC),
    checkpointBytes: asOptionalNonNegativeInt(p.checkpointBytes, 'checkpointBytes', Number.MAX_SAFE_INTEGER),
    resumeCount: asOptionalNonNegativeInt(p.resumeCount, 'resumeCount', 1_000_000),
    clientId: asOptionalNonEmptyString(p.clientId, 'clientId'),
    sessionId: asOptionalNonEmptyString(p.sessionId, 'sessionId'),
  };
}

// ===== registry =====

type ValidatorFn = (payload: unknown) => unknown;

const validators = new Map<WSMessageType, ValidatorFn>([
  [WSMessageType.PING, validateEmptyPayload],
  [WSMessageType.PONG, validateEmptyPayload],
  [WSMessageType.CLIENT_JOINED, validateClientJoinedPayload],
  [WSMessageType.CLIENT_LEFT, validateClientLeftPayload],
  [WSMessageType.HOST_ONLINE, validateHostOnlinePayload],
  [WSMessageType.HOST_OFFLINE, validateHostOfflinePayload],
  [WSMessageType.SESSION_REVOKED, validateSessionRevokedPayload],
  [WSMessageType.CMD_LIST_DIR, validateCmdListDirPayload],
  [WSMessageType.RESP_DIR_LIST, validateRespDirListPayload],
  [WSMessageType.RESP_DIR_ERROR, validateRespDirErrorPayload],
  [WSMessageType.CMD_LIST_ALLOWED, validateCmdListAllowedPayload],
  [WSMessageType.CMD_REQUEST_PREVIEW, validateCmdRequestPreviewPayload],
  [WSMessageType.RESP_PREVIEW_READY, validateRespPreviewReadyPayload],
  [WSMessageType.RESP_PREVIEW_ERROR, validateRespPreviewErrorPayload],
  [WSMessageType.CMD_REQUEST_DOWNLOAD, validateCmdRequestDownloadPayload],
  [WSMessageType.RESP_DOWNLOAD_READY, validateRespDownloadReadyPayload],
  [WSMessageType.RESP_DOWNLOAD_ERROR, validateRespDownloadErrorPayload],
  [WSMessageType.CMD_FETCH_FILE, validateCmdFetchFilePayload],
  [WSMessageType.RESP_FILE_CHUNK, validateRespFileChunkPayload],
  [WSMessageType.RESP_FILE_ERROR, validateRespFileErrorPayload],
  [WSMessageType.MSG_TEXT, validateMsgTextPayload],
  [WSMessageType.MSG_SYSTEM, validateMsgSystemPayload],
  [WSMessageType.MSG_NOTIFICATION, validateMsgNotificationPayload],
  [WSMessageType.MSG_ACCEPTED, validateMsgAcceptedPayload],
  [WSMessageType.MSG_DELIVERED, validateMsgDeliveredPayload],
  [WSMessageType.MSG_DELIVERY_RECEIPT, validateMsgDeliveryReceiptPayload],
  [WSMessageType.CMD_CANCEL_TRANSFER, validateCmdCancelTransferPayload],
  [WSMessageType.RESP_TRANSFER_STATE, validateRespTransferStatePayload],
  [WSMessageType.CMD_UPLOAD_FILE_CHUNK, validateCmdUploadFileChunkPayload],
  [WSMessageType.RESP_UPLOAD_ACK, validateRespUploadAckPayload],
  [WSMessageType.RESP_UPLOAD_ERROR, validateRespUploadErrorPayload],
  [WSMessageType.UPLOAD_START, validateUploadStartPayload],
  [WSMessageType.UPLOAD_END, validateUploadEndPayload],
  [WSMessageType.UPLOAD_CANCEL, validateUploadCancelPayload],
  [WSMessageType.CMD_UPLOAD_RESUME, validateCmdUploadResumePayload],
  [WSMessageType.CMD_LIST_UPLOAD_TARGETS, validateCmdListUploadTargetsPayload],
  [WSMessageType.RESP_UPLOAD_TARGETS, validateRespUploadTargetsPayload],
  [WSMessageType.CMD_UPLOAD_PRECHECK, validateCmdUploadPrecheckPayload],
  [WSMessageType.RESP_UPLOAD_PRECHECK, validateRespUploadPrecheckPayload],
  [WSMessageType.RESP_UPLOAD_PROGRESS, validateRespUploadProgressPayload],
  [WSMessageType.RESP_UPLOAD_RESUME, validateRespUploadResumePayload],
  [WSMessageType.HOST_DIRS_UPDATED, validateHostDirsUpdatedPayload],
  [WSMessageType.RTC_SIGNAL, validateRtcSignalPayload],
  [WSMessageType.RTC_STATS, validateRtcStatsPayload],
  [WSMessageType.CMD_P2P_TRANSFER_START, validateCmdP2pTransferStartPayload],
  [WSMessageType.CMD_P2P_TRANSFER_CANCEL, validateCmdP2pTransferCancelPayload],
  [WSMessageType.CMD_P2P_UPLOAD_STOP, validateCmdP2pUploadStopPayload],
  [WSMessageType.RESP_P2P_TRANSFER_ACCEPTED, validateRespP2pTransferAcceptedPayload],
  [WSMessageType.RESP_P2P_TRANSFER_PROGRESS, validateRespP2pTransferProgressPayload],
  [WSMessageType.RESP_P2P_TRANSFER_ACK, validateRespP2pTransferAckPayload],
  [WSMessageType.RESP_P2P_TRANSFER_COMPLETE, validateRespP2pTransferCompletePayload],
  [WSMessageType.RESP_P2P_TRANSFER_ERROR, validateRespP2pTransferErrorPayload],
  [WSMessageType.RESP_P2P_UPLOAD_STOPPED, validateRespP2pUploadStoppedPayload],
  [WSMessageType.ERROR, validateErrorPayload],
  [WSMessageType.ACK, validateAckPayload],
]);

// ===== direction policy =====
// Which peer role may originate each message type. `relay` messages are
// generated by the relay itself and must never be accepted from a peer.
export type WSMessageSender = 'host' | 'client';
type DirectionPolicy = WSMessageSender | 'both' | 'relay';

export const MESSAGE_DIRECTION: Record<WSMessageType, DirectionPolicy> = {
  [WSMessageType.PING]: 'both',
  [WSMessageType.PONG]: 'both',
  [WSMessageType.CLIENT_JOINED]: 'relay',
  [WSMessageType.CLIENT_LEFT]: 'relay',
  [WSMessageType.HOST_ONLINE]: 'relay',
  [WSMessageType.HOST_OFFLINE]: 'relay',
  [WSMessageType.SESSION_REVOKED]: 'relay',
  [WSMessageType.CMD_LIST_DIR]: 'client',
  [WSMessageType.RESP_DIR_LIST]: 'host',
  [WSMessageType.RESP_DIR_ERROR]: 'host',
  [WSMessageType.CMD_LIST_ALLOWED]: 'client',
  [WSMessageType.CMD_REQUEST_PREVIEW]: 'client',
  [WSMessageType.RESP_PREVIEW_READY]: 'host',
  [WSMessageType.RESP_PREVIEW_ERROR]: 'host',
  [WSMessageType.CMD_REQUEST_DOWNLOAD]: 'client',
  [WSMessageType.RESP_DOWNLOAD_READY]: 'host',
  [WSMessageType.RESP_DOWNLOAD_ERROR]: 'host',
  [WSMessageType.CMD_FETCH_FILE]: 'relay',
  [WSMessageType.RESP_FILE_CHUNK]: 'host',
  [WSMessageType.RESP_FILE_ERROR]: 'host',
  [WSMessageType.MSG_TEXT]: 'both',
  [WSMessageType.MSG_SYSTEM]: 'relay',
  [WSMessageType.MSG_NOTIFICATION]: 'host',
  // outbox：接受确认与送达回执由 Relay 发出；送达确认由接收端（Host 或 Client）发出
  [WSMessageType.MSG_ACCEPTED]: 'relay',
  [WSMessageType.MSG_DELIVERED]: 'both',
  [WSMessageType.MSG_DELIVERY_RECEIPT]: 'relay',
  [WSMessageType.CMD_CANCEL_TRANSFER]: 'both',
  [WSMessageType.RESP_TRANSFER_STATE]: 'host',
  [WSMessageType.CMD_UPLOAD_FILE_CHUNK]: 'client',
  [WSMessageType.RESP_UPLOAD_ACK]: 'host',
  [WSMessageType.RESP_UPLOAD_ERROR]: 'host',
  [WSMessageType.UPLOAD_START]: 'client',
  [WSMessageType.UPLOAD_END]: 'client',
  [WSMessageType.UPLOAD_CANCEL]: 'client',
  [WSMessageType.CMD_UPLOAD_RESUME]: 'client',
  [WSMessageType.CMD_LIST_UPLOAD_TARGETS]: 'client',
  [WSMessageType.RESP_UPLOAD_TARGETS]: 'host',
  [WSMessageType.CMD_UPLOAD_PRECHECK]: 'client',
  [WSMessageType.RESP_UPLOAD_PRECHECK]: 'host',
  [WSMessageType.RESP_UPLOAD_PROGRESS]: 'host',
  [WSMessageType.RESP_UPLOAD_RESUME]: 'host',
  [WSMessageType.HOST_DIRS_UPDATED]: 'host',
  [WSMessageType.RTC_SIGNAL]: 'both',
  [WSMessageType.RTC_STATS]: 'both',
  [WSMessageType.CMD_P2P_TRANSFER_START]: 'client',
  [WSMessageType.CMD_P2P_TRANSFER_CANCEL]: 'client',
  [WSMessageType.CMD_P2P_UPLOAD_STOP]: 'client',
  [WSMessageType.RESP_P2P_TRANSFER_ACCEPTED]: 'host',
  [WSMessageType.RESP_P2P_TRANSFER_PROGRESS]: 'host',
  [WSMessageType.RESP_P2P_TRANSFER_ACK]: 'host',
  [WSMessageType.RESP_P2P_TRANSFER_COMPLETE]: 'host',
  [WSMessageType.RESP_P2P_TRANSFER_ERROR]: 'host',
  [WSMessageType.RESP_P2P_UPLOAD_STOPPED]: 'host',
  [WSMessageType.ERROR]: 'relay',
  [WSMessageType.ACK]: 'relay',
};

export function isMessageAllowedFrom(type: WSMessageType, sender: WSMessageSender): boolean {
  const policy = MESSAGE_DIRECTION[type];
  return policy === 'both' || policy === sender;
}

/**
 * Validate a message payload against its declared type.
 * Returns the narrowed/validated payload on success.
 * Throws InvalidPayloadError on failure or when no validator is registered.
 */
export function validatePayload(type: WSMessageType, payload: unknown): unknown {
  const validator = validators.get(type);
  if (!validator) {
    throw new InvalidPayloadError(type, 'no validator registered for ' + type);
  }
  return validator(payload);
}

function envelopeOptionalString(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length === 0 || v.length > LIMITS.id) {
    throw new InvalidEnvelopeError(
      'field ' + field + ' must be a non-empty string of at most ' + LIMITS.id + ' characters',
    );
  }
  return v;
}

/**
 * Validate a complete message envelope.
 * Returns the validated WSMessage on success.
 * Throws InvalidEnvelopeError / InvalidPayloadError on failure.
 *
 * @param sender peer role that sent the message; when provided, messages whose
 *   direction policy does not allow that role are rejected.
 */
export function validateMessage(message: unknown, sender?: WSMessageSender): WSMessage {
  if (!isObject(message)) {
    throw new InvalidEnvelopeError('message must be JSON object');
  }

  const type = message.type;
  if (typeof type !== 'string' || !Object.values<string>(WSMessageType).includes(type)) {
    throw new InvalidEnvelopeError('unknown or missing type: ' + String(type));
  }

  const messageType = type as WSMessageType;

  if (sender && !isMessageAllowedFrom(messageType, sender)) {
    throw new InvalidEnvelopeError(
      'message type ' + messageType + ' is not allowed from ' + sender,
    );
  }

  const timestamp = message.timestamp;
  if (
    typeof timestamp !== 'number' ||
    !Number.isFinite(timestamp) ||
    timestamp < 0 ||
    timestamp > Date.now() + LIMITS.futureSkewMs
  ) {
    throw new InvalidEnvelopeError('timestamp must be a finite, non-negative number');
  }

  let senderType: string | undefined;
  if (message.senderType !== undefined) {
    if (typeof message.senderType !== 'string' || !['host', 'client', 'system'].includes(message.senderType)) {
      throw new InvalidEnvelopeError('senderType must be host, client or system');
    }
    senderType = message.senderType;
  }

  const validatedPayload = validatePayload(messageType, message.payload);

  return {
    id: message.id === undefined ? '' : envelopeOptionalString(message.id, 'id') as string,
    type: messageType,
    payload: validatedPayload,
    timestamp,
    sessionId: envelopeOptionalString(message.sessionId, 'sessionId'),
    senderId: envelopeOptionalString(message.senderId, 'senderId'),
    senderType,
  };
}


// ===== Range header validation (PR-04, shared by server proxy and desktop file-server) =====

/** Parse Range header syntax only (bytes=start-end?). Returns null if syntax is invalid. */
export function parseRangeHeader(rangeHeader: string | undefined): { start: number; end?: number } | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return null;
  const start = parseInt(match[1], 10);
  const end = match[2] ? parseInt(match[2], 10) : undefined;
  if (end != null && end < start) return null;
  return { start, end };
}

/**
 * Validate Range satisfiability against known file size.
 * Returns null if satisfiable, otherwise returns a reason string.
 * Caller decides how to respond (416 vs silent clamp).
 *
 * RFC 9110 §14.1.2：end 超出文件末尾（含 end >= fileSize）不是不可满足，
 * 应按「到最后一个字节」截断处理——发送 `bytes=0-超大值` 的下载器预期得到
 * 206 而非 416。调用方在计算响应区间时必须把 end 收敛到 fileSize - 1。
 */
export function validateRangeAgainstSize(
  range: { start: number; end?: number },
  fileSize: number,
): string | null {
  if (fileSize === 0) return 'empty file';
  if (range.start >= fileSize) return 'start >= fileSize';
  return null;
}

/**
 * RFC 9110 §13.1.5 If-Range evaluation.
 *
 * Returns true only when the supplied validator provably identifies the same
 * file version as the current response. A missing or weak validator returns
 * false so the caller ignores the Range header and sends the full body
 * instead of splicing bytes from two different file versions together.
 */
export function shouldHonorIfRange(
  ifRange: string | undefined,
  etag: string | undefined,
  lastModified: string | undefined,
): boolean {
  if (!ifRange) return true;
  const validator = ifRange.trim();
  if (!validator) return false;

  // If-Range requires strong comparison; weak validators never match.
  if (validator.startsWith('W/')) return false;

  if (validator.startsWith('"')) {
    return etag !== undefined && etag === validator;
  }

  // HTTP-date form: Last-Modified must denote the same instant.
  if (!lastModified) return false;
  const requested = Date.parse(validator);
  const current = Date.parse(lastModified);
  return Number.isFinite(requested) && Number.isFinite(current) && requested === current;
}

export { TransferState };
