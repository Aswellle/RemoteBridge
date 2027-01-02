import { createHash, randomUUID, type Hash } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { open as fsOpen, copyFile, mkdir, rename, truncate, unlink, readdir, stat, writeFile, readFile } from 'node:fs/promises';
import {
  WSMessageType,
  TransferState,
  decodeUploadChunkFrame,
  MAX_UPLOAD_FILE_BYTES,
  UPLOAD_RESUME_TTL_MS,
} from '@remotebridge/shared';
import type {
  ClientJoinedPayload,
  ClientLeftPayload,
  CmdListUploadTargetsPayload,
  CmdUploadPrecheckPayload,
  CmdUploadResumePayload,
  MsgTextPayload,
  MsgSystemPayload,
  SessionRevokedPayload,
  UploadStartPayload,
  UploadEndPayload,
  UploadCancelPayload,
  UploadCategory,
  UploadConflictPolicy,
} from '@remotebridge/shared';
import { BrowserWindow } from 'electron';
import { getRelayClient } from './client';
import {
  closeWriteStream,
  syncWriteStream,
  uploadWriteErrorCode,
  writeChunkToStream,
} from '../transfer/upload-writer';
import { transferTransportRegistry } from '../transfer/transfer-registry';
import { CheckpointPolicy } from '../transfer/checkpoint';
import { getTransferJournal } from '../transfer/journal-instance';
import type { TransferJournal } from '../transfer/journal';
import type { TransferAckKindWire } from '@remotebridge/shared';
import { db } from '../db/client';
import { config, getDefaultUploadPaths } from '../config/store';
import { trayClientJoined, trayClientLeft } from '../tray';
import { notifyWhenUnfocused } from '../notifications';

import path from 'path';
import os from 'node:os';
import log from '../logger';

// ===== V2 Upload Streaming (P1-01) =====
// Streams upload chunks directly to a temp file instead of buffering in memory.
interface UploadTransferV2 {
  uploadId: string;
  tempPath: string;
  saveDir: string;
  writeStream: WriteStream | null;
  fileName: string;
  mimeType: string;
  category: UploadCategory;
  targetCategory: UploadCategory;
  conflictPolicy: UploadConflictPolicy;
  totalSize: number;
  actualBytes: number;
  seq: number;
  lastProgressAt: number;
  /** 客户端声明的整份文件 SHA-256（小写 hex）；未声明时为 null */
  integrityDigest: string | null;
  /** 按写入顺序增量计算的实际摘要；未声明完整性时为 null */
  hasher: Hash | null;
  /** 断线后是否保留临时文件等待续传 */
  resumable: boolean;
  /** 崩溃恢复用的元数据文件；创建失败时为 null（仅影响重启恢复） */
  sidecarPath: string | null;
  clientId?: string;
  sessionId?: string;
  timer: NodeJS.Timeout;
  completed: boolean;
  /** 检查点策略：按字节/时间决定何时 fsync + 写 Journal */
  checkpoint: CheckpointPolicy;
  /** 已 fsync 并写入 Journal 的字节数（断电可续传点） */
  durableBytes: number;
  /** 本 attempt 标识；Journal 用于拒绝旧 attempt 的迟到帧 */
  attemptId: string;
  /** Peer 代数：ACK 回带，发送端据此丢弃旧连接的迟到 ACK。WSS 路径固定 0 */
  peerGeneration: number;
  /** Journal 不可用时为 null（仅影响跨进程恢复） */
  journal: TransferJournal | null;
}
const uploadTransfers = new Map<string, UploadTransferV2>();
// 从查重通过到 uploadTransfers.set 之间隔着多个 await（resolveUploadDir/mkdir/
// sidecar 写入），并发到达的同 uploadId UPLOAD_START 都能通过查重并相互覆盖，
// 前者的 writeStream/超时 timer 成为孤儿。此集合在查重后同步占位，set 成功或
// 初始化失败后移除，把查重与登记之间的窗口闭合为同步区间。
const pendingUploadStarts = new Map<string, { clientId?: string; sessionId?: string }>();

/** 统计进行中 + 初始化中的上传槽位（两者都占用并发配额）。 */
function countUploadSlots(): { total: number; perClient: Map<string, number>; perSession: Map<string, number> } {
  const perClient = new Map<string, number>();
  const perSession = new Map<string, number>();
  const bump = (map: Map<string, number>, key?: string) => {
    if (!key) return;
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  for (const t of uploadTransfers.values()) {
    bump(perClient, t.clientId);
    bump(perSession, t.sessionId);
  }
  for (const p of pendingUploadStarts.values()) {
    bump(perClient, p.clientId);
    bump(perSession, p.sessionId);
  }
  return { total: uploadTransfers.size + pendingUploadStarts.size, perClient, perSession };
}
// 每个 transfer 的二进制分块处理链（见 onBinary 注册处）：writeTransferChunk 在
// 背压 drain 时最长等待 5s，并发处理会让后续帧被当作乱序全部丢弃
const chunkQueues = new Map<string, Promise<void>>();
// 单上传排队分块硬上限：磁盘慢/客户端抢跑时防止 Promise 链与 Buffer 无限堆积。
// 正常 Relay 流控窗口 ≤ 4 MiB（256 KiB/帧），16 MiB/128 帧留出足够余量。
const chunkQueueStats = new Map<string, { frames: number; bytes: number }>();
const MAX_QUEUED_CHUNK_FRAMES = 128;
const MAX_QUEUED_CHUNK_BYTES = 16 * 1024 * 1024;
// UPLOAD_START 的初始化是异步的（mkdir / 写 sidecar / 建写入流），而分块是
// 另一条回调路径，可能在登记完成前就到达。以前这些帧按“未知 transfer”丢弃，
// 临时文件始终是 0 字节、上传停在 0%，直到 UPLOAD_END 报 SIZE_MISMATCH。
// 这里按 uploadId 暂存，登记完成后按序补写；UPLOAD_END 同理需要推迟到补写之后。
interface PendingChunk {
  seq: number;
  eof: boolean;
  data: Buffer;
}
const pendingChunks = new Map<string, PendingChunk[]>();
const pendingEnds = new Set<string>();
const PENDING_CHUNK_MAX_FRAMES = 256;
const PENDING_CHUNK_MAX_BYTES = 16 * 1024 * 1024;

// uploadId 由客户端提供：只允许 URL/UUID 风格字符，避免路径拼接与日志注入
function isValidUploadId(uploadId: unknown): uploadId is string {
  return typeof uploadId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(uploadId);
}

const UPLOAD_PART_PREFIX = '.rb-upload-';
const UPLOAD_PART_SUFFIX = '.part';
const UPLOAD_SIDECAR_SUFFIX = '.json';
const SHA256_HEX = /^[0-9a-f]{64}$/i;

// 写入/关闭临时文件的底层逻辑在 transfer/upload-writer.ts（Legacy WS 与未来
// DataChannel 共用）。这里保留 transfer 状态更新语义。
async function writeTransferChunk(
  transfer: UploadTransferV2,
  chunk: Buffer,
): Promise<void> {
  const stream = transfer.writeStream;
  if (!stream || stream.destroyed) {
    throw new Error('上传写入流不可用');
  }
  await writeChunkToStream(stream, chunk);
}

async function closeTransferWriteStream(
  transfer: UploadTransferV2,
): Promise<void> {
  const stream = transfer.writeStream;
  if (!stream || stream.destroyed) {
    return;
  }
  await closeWriteStream(stream);
  transfer.writeStream = null;
}

/**
 * 按检查点策略把已写入字节刷盘并登记 durableOffset。
 *
 * libuv 对同一 fd 的写与 fdatasync 是串行执行的，因此在 write() 返回之后
 * 调用 fdatasync 能保证此前写入的字节已经落盘。只有 fdatasync 成功后才更新
 * Journal —— 断电恢复只信任 durable_offset。
 */
async function maybeCheckpointUpload(
  transfer: UploadTransferV2,
  options: { eof?: boolean; force?: boolean } = {},
): Promise<void> {
  if (!transfer.journal) return;
  if (!transfer.checkpoint.shouldCheckpoint({
    receivedOffset: transfer.actualBytes,
    ...(options.eof ? { eof: true } : {}),
    ...(options.force ? { force: true } : {}),
  })) {
    return;
  }
  const stream = transfer.writeStream;
  if (!stream || stream.destroyed) return;
  await syncWriteStream(stream);
  transfer.journal.commitCheckpoint(transfer.uploadId, {
    receivedOffset: transfer.actualBytes,
    durableOffset: transfer.actualBytes,
    nextExpectedSeq: transfer.seq,
  });
  transfer.checkpoint.markCheckpointed(transfer.actualBytes);
  transfer.durableBytes = transfer.actualBytes;
  // fsync 与 Journal 事务都成功之后才回 checkpointed：这是唯一可跨进程续传的点
  sendUploadAck(transfer, 'checkpointed');
}

/**
 * 回应用层 ACK。发送端据此推进窗口/续传点，因此必须在真正写入或落盘之后调用，
 * 不能在“收到帧”时提前回。
 */
function sendUploadAck(
  transfer: UploadTransferV2,
  ackKind: TransferAckKindWire,
): void {
  const client = getRelayClient();
  client?.send({
    type: WSMessageType.RESP_P2P_TRANSFER_ACK,
    payload: {
      transferId: transfer.uploadId,
      attemptId: transfer.attemptId,
      peerGeneration: transfer.peerGeneration,
      ackKind,
      nextExpectedSeq: transfer.seq,
      receivedOffset: transfer.actualBytes,
      // 只有 checkpointed 之后才有持久化偏移；其余 ACK 明确报 0，
      // 避免发送端把未落盘的字节当成可续传点。
      durableOffset: ackKind === 'checkpointed' ? transfer.durableBytes : 0,
      updatedAt: Date.now(),
      clientId: transfer.clientId,
      sessionId: transfer.sessionId,
    },
  });
}

/**
 * 清理异常退出遗留的上传临时文件：
 * - 上传目录中的 .rb-upload-*.part（超过 maxAgeMs 未修改）
 * - 旧版本使用的系统临时目录中的 *.part
 */
export async function cleanupOrphanUploadParts(
  maxAgeMs: number = 24 * 60 * 60 * 1000,
): Promise<number> {
  const dirs = new Map<string, (name: string) => boolean>();

  try {
    const stored = config.getUploadPaths();
    const paths = stored ?? await getDefaultUploadPaths();
    for (const dir of Object.values(paths)) {
      dirs.set(dir, (name) => name.startsWith(UPLOAD_PART_PREFIX) && name.endsWith(UPLOAD_PART_SUFFIX));
    }
  } catch {
    // 配置尚未初始化时跳过
  }

  const legacyDir = path.join(os.tmpdir(), 'remotebridge', 'uploads');
  dirs.set(legacyDir, (name) => name.endsWith(UPLOAD_PART_SUFFIX));

  const now = Date.now();
  let removed = 0;
  for (const [dir, isPartFile] of dirs) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!isPartFile(name)) continue;
      const fullPath = path.join(dir, name);
      try {
        const info = await stat(fullPath);
        if (now - info.mtimeMs >= maxAgeMs) {
          await unlink(fullPath);
          removed++;
        }
      } catch {
        // 文件可能已被其它清理逻辑删除
      }
    }
  }
  return removed;
}

// ===== 崩溃/重启恢复的 sidecar =====
// 临时文件旁边的 .rb-upload-*.json 保存恢复所需的元数据；进程重启后扫描
// 配置的上传目录即可恢复暂停队列。sidecar 只在本机、权限 0600。
interface UploadSidecarMeta {
  version: 1;
  uploadId: string;
  tempName: string;
  fileName: string;
  mimeType: string;
  category: UploadCategory;
  targetCategory: UploadCategory;
  conflictPolicy: UploadConflictPolicy;
  totalSize: number;
  integrityDigest: string | null;
  clientId?: string;
  sessionId?: string;
  createdAt: number;
}

async function configuredUploadDirs(): Promise<string[]> {
  try {
    const stored = config.getUploadPaths();
    const paths = stored ?? await getDefaultUploadPaths();
    return Array.from(new Set(Object.values(paths)));
  } catch {
    return [];
  }
}

async function writeUploadSidecar(
  meta: Omit<UploadSidecarMeta, 'version' | 'tempName' | 'createdAt'> & { tempPath: string },
): Promise<string | null> {
  const sidecarPath = path.join(
    path.dirname(meta.tempPath),
    `${UPLOAD_PART_PREFIX}${randomUUID()}${UPLOAD_SIDECAR_SUFFIX}`,
  );
  const record: UploadSidecarMeta = {
    version: 1,
    uploadId: meta.uploadId,
    tempName: path.basename(meta.tempPath),
    fileName: meta.fileName,
    mimeType: meta.mimeType,
    category: meta.category,
    targetCategory: meta.targetCategory,
    conflictPolicy: meta.conflictPolicy,
    totalSize: meta.totalSize,
    integrityDigest: meta.integrityDigest,
    clientId: meta.clientId,
    sessionId: meta.sessionId,
    createdAt: Date.now(),
  };
  try {
    await writeFile(sidecarPath, JSON.stringify(record), { mode: 0o600 });
    return sidecarPath;
  } catch (err) {
    // 恢复元数据写失败不影响上传本身，只是无法跨进程重启恢复
    log.warn(`写入上传恢复元数据失败: ${sidecarPath}`, err);
    return null;
  }
}

async function removeUploadSidecar(sidecarPath: string | null): Promise<void> {
  if (!sidecarPath) return;
  try {
    await unlink(sidecarPath);
  } catch {
    // already removed
  }
}

function parseUploadSidecar(raw: unknown, dir: string): { meta: UploadSidecarMeta; tempPath: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (m.version !== 1) return null;
  if (!isValidUploadId(m.uploadId)) return null;
  if (
    typeof m.tempName !== 'string' ||
    path.basename(m.tempName) !== m.tempName ||
    !m.tempName.startsWith(UPLOAD_PART_PREFIX) ||
    !m.tempName.endsWith(UPLOAD_PART_SUFFIX)
  ) {
    return null;
  }
  if (typeof m.fileName !== 'string' || m.fileName.length === 0 || m.fileName.length > 255) return null;
  if (typeof m.mimeType !== 'string' || m.mimeType.length > 255) return null;
  if (!isUploadCategory(m.category) || !isUploadCategory(m.targetCategory)) return null;
  if (!isConflictPolicy(m.conflictPolicy)) return null;
  if (!Number.isSafeInteger(m.totalSize) || (m.totalSize as number) < 0 || (m.totalSize as number) > MAX_FILE_BYTES) {
    return null;
  }
  if (
    m.integrityDigest !== null &&
    (typeof m.integrityDigest !== 'string' || !/^[0-9a-f]{64}$/.test(m.integrityDigest))
  ) {
    return null;
  }
  const meta: UploadSidecarMeta = {
    version: 1,
    uploadId: m.uploadId,
    tempName: m.tempName,
    fileName: m.fileName,
    mimeType: m.mimeType,
    category: m.category,
    targetCategory: m.targetCategory,
    conflictPolicy: m.conflictPolicy,
    totalSize: m.totalSize as number,
    integrityDigest: m.integrityDigest as string | null,
    clientId: typeof m.clientId === 'string' ? m.clientId : undefined,
    sessionId: typeof m.sessionId === 'string' ? m.sessionId : undefined,
    createdAt: typeof m.createdAt === 'number' ? m.createdAt : Date.now(),
  };
  return { meta, tempPath: path.join(dir, meta.tempName) };
}

/**
 * 读取 Journal 中该上传的持久化恢复点（字节数），无可用恢复点时返回 null。
 *
 * Journal 记录的是「已 fsync 且事务已提交」的字节；临时文件末尾可能有进程
 * 崩溃前写进内核缓冲、但从未落盘的数据。续传点只能取两者中更小的那个，
 * 否则客户端会从一段不可信的数据之后继续写，摘要也对不上。
 */
function resolveDurableResumePoint(
  uploadId: string,
  tempPath: string,
  fileSize: number,
  totalSize: number,
): number | null {
  const journal = getTransferJournal();
  if (!journal) return null;
  let record;
  try {
    record = journal.get(uploadId);
  } catch (err) {
    log.warn(`读取 Journal 恢复点失败 uploadId=${uploadId}`, err);
    return null;
  }
  if (!record) return null;
  if (record.tempPath && record.tempPath !== tempPath) {
    log.warn(`Journal 临时文件路径与 sidecar 不一致，忽略 Journal 恢复点 uploadId=${uploadId}`);
    return null;
  }
  // durableOffset 为 0 表示从未成功检查点：此时 Journal 不比磁盘信息更多，
  // 按文件大小续传（旧行为），避免把整份已写入的数据当成不可信而丢弃。
  if (record.durableOffset <= 0) return null;
  return Math.min(record.durableOffset, fileSize, totalSize);
}

/**
 * 进程启动时扫描上传目录里的 sidecar，恢复仍在 TTL 内的暂停上传。
 *
 * 续传点优先取 Journal 的 `durableOffset`（已 fsync 的字节），并把临时文件
 * 截断到该长度，丢弃崩溃前未落盘的尾部；Journal 缺失时回退到 sidecar +
 * 文件大小的旧行为。无论哪条路径，seq 都由 Host 在续传响应里重新告知客户端。
 */
export async function restorePausedUploadsFromDisk(): Promise<number> {
  let restored = 0;
  const now = Date.now();

  for (const dir of await configuredUploadDirs()) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }

    for (const name of names) {
      if (!name.startsWith(UPLOAD_PART_PREFIX) || !name.endsWith(UPLOAD_SIDECAR_SUFFIX)) continue;
      const sidecarPath = path.join(dir, name);

      let parsed: { meta: UploadSidecarMeta; tempPath: string } | null;
      try {
        parsed = parseUploadSidecar(JSON.parse(await readFile(sidecarPath, 'utf8')), dir);
      } catch {
        parsed = null;
      }
      if (!parsed) {
        await removeUploadSidecar(sidecarPath);
        continue;
      }

      const { meta, tempPath } = parsed;
      let info;
      try {
        info = await stat(tempPath);
      } catch {
        await removeUploadSidecar(sidecarPath);
        continue;
      }
      if (!info.isFile()) {
        await removeUploadSidecar(sidecarPath);
        continue;
      }

      const age = now - info.mtimeMs;
      if (age > UPLOAD_RESUME_TTL_MS) {
        await unlink(tempPath).catch(() => {});
        await removeUploadSidecar(sidecarPath);
        continue;
      }
      if (pausedUploads.has(meta.uploadId)) continue;

      if (pausedUploads.size >= MAX_PAUSED_UPLOADS) {
        const oldestId = pausedUploads.keys().next().value;
        if (oldestId) await discardPausedUpload(oldestId);
      }
      if (countPausedForClient(meta.clientId) >= MAX_PAUSED_UPLOADS_PER_CLIENT) {
        await unlink(tempPath).catch(() => {});
        await removeUploadSidecar(sidecarPath);
        continue;
      }

      const resumePoint = resolveDurableResumePoint(
        meta.uploadId,
        tempPath,
        info.size,
        meta.totalSize,
      );
      let resumeBytes = resumePoint ?? info.size;
      if (!Number.isSafeInteger(resumeBytes) || resumeBytes < 0 || resumeBytes > meta.totalSize) {
        resumeBytes = 0;
      }
      if (resumeBytes !== info.size) {
        try {
          await truncate(tempPath, resumeBytes);
        } catch (err) {
          log.warn(`按 Journal 恢复点截断临时文件失败，丢弃恢复点 uploadId=${meta.uploadId}`, err);
          await unlink(tempPath).catch(() => {});
          await removeUploadSidecar(sidecarPath);
          continue;
        }
        log.info(
          `按 Journal 恢复点截断临时文件 uploadId=${meta.uploadId}: ${info.size} -> ${resumeBytes}`,
        );
      }

      const timer = setTimeout(() => {
        void discardPausedUpload(meta.uploadId);
      }, Math.max(1000, UPLOAD_RESUME_TTL_MS - Math.max(0, age)));
      timer.unref?.();

      pausedUploads.set(meta.uploadId, {
        uploadId: meta.uploadId,
        tempPath,
        saveDir: dir,
        fileName: meta.fileName,
        mimeType: meta.mimeType,
        category: meta.category,
        targetCategory: meta.targetCategory,
        conflictPolicy: meta.conflictPolicy,
        totalSize: meta.totalSize,
        actualBytes: resumeBytes,
        // seq 由 Host 在 RESP_UPLOAD_RESUME 里重新告知客户端，重启恢复一律从 0 起
        seq: 0,
        integrityDigest: meta.integrityDigest,
        sidecarPath,
        clientId: meta.clientId,
        sessionId: meta.sessionId,
        timer,
      });
      restored++;
    }
  }

  if (restored > 0) log.info(`已恢复 ${restored} 个待续传上传`);
  return restored;
}

// P1-03: Race-safe unique filename allocation using O_EXCL
async function getUniqueSavePathV2(dir: string, fileName: string): Promise<string> {
  const safeName = path.basename(fileName);
  await mkdir(dir, { recursive: true });
  const ext = path.extname(safeName);
  const base = path.basename(safeName, ext);

  // Try the original name first with O_EXCL via a unique temp name
  const candidate = path.join(dir, safeName);
  try {
    // Use a file handle with O_EXCL to atomically check-and-create
    const handle = await fsOpen(candidate, 'wx');
    await handle.close();
    return candidate;
  } catch {
    // File exists, try with incrementing suffix
    let i = 1;
    while (i < 10000) {
      const name = `${base} (${i})${ext}`;
      const path2 = path.join(dir, name);
      try {
        const handle = await fsOpen(path2, 'wx');
        await handle.close();
        return path2;
      } catch {
        i++;
      }
    }
    throw new Error(`无法为 ${fileName} 分配唯一文件名`);
  }
}


// Unified abort: destroy stream, cleanup temp, remove from map, notify peer
async function abortUploadTransfer(
  uploadId: string,
  code: string,
  message: string,
): Promise<void> {
  const transfer = uploadTransfers.get(uploadId);
  if (!transfer) return;

  transfer.completed = true;
  clearTimeout(transfer.timer);

  try {
    transfer.writeStream?.destroy();
  } catch {
    // ignore cleanup errors
  }
  transfer.writeStream = null;

  uploadTransfers.delete(uploadId);
    transferTransportRegistry.release(uploadId);
  pendingChunks.delete(uploadId);
  pendingEnds.delete(uploadId);

  // 终态写入 Journal：CANCELLED 与各类失败都要落库，避免重启后把已放弃的
  // 任务当成可续传记录
  try {
    transfer.journal?.updateProgress(uploadId, {
      state: code === 'CANCELLED' ? TransferState.CANCELLED : TransferState.FAILED,
      errorCode: code,
      receivedOffset: transfer.actualBytes,
    });
  } catch (err) {
    log.warn(`写入传输 Journal 终态失败 uploadId=${uploadId}`, err);
  }

  try {
    await unlink(transfer.tempPath);
  } catch {
    // temp file may already have been renamed/removed
  }
  await removeUploadSidecar(transfer.sidecarPath);

  const client = getRelayClient();
  client?.send({
    type: WSMessageType.RESP_UPLOAD_ERROR,
    payload: {
      uploadId,
      code,
      message,
      clientId: transfer.clientId,
      sessionId: transfer.sessionId,
    },
  });
}

/**
 * 客户端断开/会话吊销后，Host 不会再收到后续分块；如果等 5 分钟超时，
 * 临时文件和并发槽位会被无谓占用。这里按归属立即收尾。
 */
function abortUploadsFor(
  predicate: (transfer: UploadTransferV2) => boolean,
  message: string,
): void {
  const ids: string[] = [];
  for (const [id, transfer] of uploadTransfers) {
    if (!transfer.completed && predicate(transfer)) {
      ids.push(id);
    }
  }
  for (const id of ids) {
    void abortUploadTransfer(id, 'CANCELLED', message).catch(() => {});
  }
}

// ===== 断点续传 =====
// 客户端声明 resumable 时，断连不再删除临时文件，而是在 TTL 内保留元数据；
// 重连后由 CMD_UPLOAD_RESUME 恢复。TTL 到期/取消/会话吊销都会删除临时文件。
interface PausedUpload {
  uploadId: string;
  tempPath: string;
  saveDir: string;
  fileName: string;
  mimeType: string;
  category: UploadCategory;
  targetCategory: UploadCategory;
  conflictPolicy: UploadConflictPolicy;
  totalSize: number;
  actualBytes: number;
  seq: number;
  integrityDigest: string | null;
  sidecarPath: string | null;
  clientId?: string;
  sessionId?: string;
  timer: NodeJS.Timeout;
}

/** 最近成功提交的任务，用于回答“ACK 丢在旧连接上”的恢复查询 */
interface RecentUploadResult {
  uploadId: string;
  status: 'completed' | 'skipped';
  fileName: string;
  totalSize: number;
  savedPath?: string;
  clientId?: string;
  sessionId?: string;
  timer: NodeJS.Timeout;
}

const pausedUploads = new Map<string, PausedUpload>();
const recentUploadResults = new Map<string, RecentUploadResult>();
// 保留暂停文件需要磁盘空间（单文件最大 100MB），上限控制最坏占用
const MAX_PAUSED_UPLOADS = 10;
// 单个 Client 可占用的暂停名额：暂停任务不计入上传并发配额，不限制则
// 一个客户端可用 0 字节暂停任务占满全局池，挤掉其他客户端的重启恢复
const MAX_PAUSED_UPLOADS_PER_CLIENT = 5;

function countPausedForClient(clientId: string | undefined): number {
  if (!clientId) return 0;
  let n = 0;
  for (const paused of pausedUploads.values()) {
    if (paused.clientId === clientId) n++;
  }
  return n;
}
const MAX_RECENT_UPLOAD_RESULTS = 100;

async function discardPausedUpload(uploadId: string): Promise<void> {
  const paused = pausedUploads.get(uploadId);
  if (!paused) return;
  clearTimeout(paused.timer);
  pausedUploads.delete(uploadId);
  try {
    await unlink(paused.tempPath);
  } catch {
    // already removed
  }
  await removeUploadSidecar(paused.sidecarPath);
}

/** 主动取消也要能清理处于暂停状态的临时文件 */
async function discardPausedUploadsFor(predicate: (paused: PausedUpload) => boolean): Promise<void> {
  const ids: string[] = [];
  for (const [id, paused] of pausedUploads) {
    if (predicate(paused)) ids.push(id);
  }
  for (const id of ids) {
    await discardPausedUpload(id);
  }
}

export interface UploadPauseSnapshot {
  status: 'paused' | 'completed' | 'unknown';
  receivedBytes: number;
  nextSeq: number;
  totalSize: number;
  savedPath?: string;
}

/**
 * 只校验调用方提供的身份字段；未提供的一方不参与比较。
 * 内部清理（clientId/sessionId 都不传）不限制身份。
 */
function isUploadOwner(
  record: { clientId?: string; sessionId?: string },
  clientId?: string,
  sessionId?: string,
): boolean {
  if (clientId !== undefined && record.clientId && record.clientId !== clientId) return false;
  if (sessionId !== undefined && record.sessionId && record.sessionId !== sessionId) return false;
  return true;
}

/**
 * 暂停上传并返回 Host 已确认写入的续传点。
 *
 * P2P 通道失败、客户端断开共用这条路径：返回的字节数来自 `actualBytes`
 * （真正落盘并计入摘要的字节），不是客户端已发送/已排队的字节。
 * 幂等：已经暂停的任务直接返回现有恢复点。
 * clientId/sessionId 由 Relay 注入的控制消息提供，用于拒绝跨客户端操作。
 */
export async function pauseUploadTransfer(
  uploadId: string,
  clientId?: string,
  sessionId?: string,
): Promise<UploadPauseSnapshot | null> {
  const alreadyPaused = pausedUploads.get(uploadId);
  if (alreadyPaused) {
    if (!isUploadOwner(alreadyPaused, clientId, sessionId)) return null;
    return {
      status: 'paused',
      receivedBytes: alreadyPaused.actualBytes,
      nextSeq: alreadyPaused.seq,
      totalSize: alreadyPaused.totalSize,
    };
  }
  const recent = recentUploadResults.get(uploadId);
  if (recent) {
    if (!isUploadOwner(recent, clientId, sessionId)) return null;
    return {
      status: 'completed',
      receivedBytes: recent.totalSize,
      nextSeq: 0,
      totalSize: recent.totalSize,
      ...(recent.savedPath ? { savedPath: recent.savedPath } : {}),
    };
  }

  const transfer = uploadTransfers.get(uploadId);
  if (!transfer || transfer.completed) return null;
  if (!isUploadOwner(transfer, clientId, sessionId)) return null;

  transfer.completed = true;
  clearTimeout(transfer.timer);
  uploadTransfers.delete(uploadId);
  transferTransportRegistry.release(uploadId);

  // 暂停前先落盘一次：关闭写入流只保证数据进入内核缓冲，进程/机器随后
  // 断电会丢掉这段字节。fsync 成功后再把 durableOffset 写进 Journal。
  try {
    await maybeCheckpointUpload(transfer, { force: true });
  } catch (err) {
    log.warn(`暂停上传时同步写入流失败: ${uploadId}`, err);
  }
  try {
    await closeTransferWriteStream(transfer);
  } catch (err) {
    log.warn(`暂停上传时关闭写入流失败: ${uploadId}`, err);
  }
  try {
    transfer.journal?.updateProgress(uploadId, {
      state: TransferState.PAUSED,
      receivedOffset: transfer.actualBytes,
      nextExpectedSeq: transfer.seq,
      lastAttemptId: transfer.attemptId,
    });
  } catch (err) {
    log.warn(`暂停上传写 Journal 失败 uploadId=${uploadId}`, err);
  }

  if (pausedUploads.size >= MAX_PAUSED_UPLOADS) {
    const oldestId = pausedUploads.keys().next().value;
    if (oldestId) await discardPausedUpload(oldestId);
  }
  if (countPausedForClient(transfer.clientId) >= MAX_PAUSED_UPLOADS_PER_CLIENT) {
    // 单客户端暂停名额已满：放弃本次恢复点（删临时文件与 sidecar），
    // 防止一个客户端用大量暂停任务占满全局池挤掉其他客户端的重启恢复
    log.warn(`客户端暂停上传已达上限，放弃恢复点 uploadId=${uploadId}`);
    await unlink(transfer.tempPath).catch(() => {});
    await removeUploadSidecar(transfer.sidecarPath);
    return null;
  }

  const timer = setTimeout(() => {
    void discardPausedUpload(uploadId);
  }, UPLOAD_RESUME_TTL_MS);
  timer.unref?.();

  pausedUploads.set(uploadId, {
    uploadId,
    tempPath: transfer.tempPath,
    saveDir: transfer.saveDir,
    fileName: transfer.fileName,
    mimeType: transfer.mimeType,
    category: transfer.category,
    targetCategory: transfer.targetCategory,
    conflictPolicy: transfer.conflictPolicy,
    totalSize: transfer.totalSize,
    actualBytes: transfer.actualBytes,
    seq: transfer.seq,
    integrityDigest: transfer.integrityDigest,
    sidecarPath: transfer.sidecarPath,
    clientId: transfer.clientId,
    sessionId: transfer.sessionId,
    timer,
  });
  log.info(`上传已暂停，等待续传: ${uploadId} (${transfer.actualBytes}/${transfer.totalSize})`);
  return {
    status: 'paused',
    receivedBytes: transfer.actualBytes,
    nextSeq: transfer.seq,
    totalSize: transfer.totalSize,
  };
}

async function pauseUpload(uploadId: string): Promise<void> {
  await pauseUploadTransfer(uploadId);
}

function pauseUploadsFor(predicate: (transfer: UploadTransferV2) => boolean): void {
  const ids: string[] = [];
  for (const [id, transfer] of uploadTransfers) {
    if (!transfer.completed && predicate(transfer)) ids.push(id);
  }
  for (const id of ids) {
    void pauseUpload(id).catch((err) => log.error(`暂停上传失败: ${id}`, err));
  }
}

function rememberUploadResult(
  result: Omit<RecentUploadResult, 'timer'>,
): void {
  const existing = recentUploadResults.get(result.uploadId);
  if (existing) clearTimeout(existing.timer);
  recentUploadResults.delete(result.uploadId);

  if (recentUploadResults.size >= MAX_RECENT_UPLOAD_RESULTS) {
    const oldestId = recentUploadResults.keys().next().value;
    if (oldestId) {
      const oldest = recentUploadResults.get(oldestId);
      if (oldest) clearTimeout(oldest.timer);
      recentUploadResults.delete(oldestId);
    }
  }

  const timer = setTimeout(() => {
    recentUploadResults.delete(result.uploadId);
  }, UPLOAD_RESUME_TTL_MS);
  timer.unref?.();
  recentUploadResults.set(result.uploadId, { ...result, timer });
}

/** 续传请求与记录归属必须一致，避免其他客户端认领临时文件 */
function isSameUploadOwner(
  record: { clientId?: string; sessionId?: string },
  clientId?: string,
  sessionId?: string,
): boolean {
  if (record.clientId && record.clientId !== clientId) return false;
  if (record.sessionId && record.sessionId !== sessionId) return false;
  return true;
}

// PH1: 并发上传上限与内存配额
const MAX_CONCURRENT_UPLOADS = 5;
// 公平性：单个 Client/Session 不能占满全部槽位，否则其他客户端要等到超时才释放
const MAX_CONCURRENT_UPLOADS_PER_CLIENT = 3;
const MAX_CONCURRENT_UPLOADS_PER_SESSION = 3;
const MAX_FILE_BYTES = MAX_UPLOAD_FILE_BYTES; // 100 MB per file cap，与 Web/协议校验共用

const UPLOAD_TARGET_CATEGORIES: readonly UploadCategory[] = [
  'images',
  'videos',
  'documents',
  'archives',
  'markdown',
];
const UPLOAD_CONFLICT_POLICIES: readonly UploadConflictPolicy[] = ['rename', 'overwrite', 'skip'];
const PROGRESS_INTERVAL_MS = 250;

function isUploadCategory(value: unknown): value is UploadCategory {
  return typeof value === 'string' && UPLOAD_TARGET_CATEGORIES.includes(value as UploadCategory);
}

function isConflictPolicy(value: unknown): value is UploadConflictPolicy {
  return typeof value === 'string' && UPLOAD_CONFLICT_POLICIES.includes(value as UploadConflictPolicy);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    // 权限/IO 错误不能当成“不存在”，否则 skip 会误判为可以覆盖
    throw err;
  }
}

/** 解析文件最终保存目录；targetCategory 只能选择 Host 自己配置的目录 */
async function resolveUploadDir(
  category: UploadCategory,
  targetCategory?: UploadCategory,
): Promise<string> {
  const stored = config.getUploadPaths();
  const paths = stored ?? await getDefaultUploadPaths();
  const effective = targetCategory ?? category;
  return paths[effective] ?? paths.documents;
}

/**
 * 预检用：返回一个当前不存在的候选名（不占位）。
 * 真正的落盘命名仍由 getUniqueSavePathV2 以 O_EXCL 原子分配。
 */
async function suggestUniqueFileName(dir: string, fileName: string): Promise<string> {
  const safeName = path.basename(fileName);
  if (!(await pathExists(path.join(dir, safeName)))) return safeName;

  const ext = path.extname(safeName);
  const base = path.basename(safeName, ext);
  for (let i = 1; i < 10000; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!(await pathExists(path.join(dir, candidate)))) return candidate;
  }
  return `${base} (${Date.now()})${ext}`;
}

function uploadErrorCode(err: any): string {
  if (err?.code === 'ENOSPC' || err?.code === 'EDQUOT') return 'DISK_FULL';
  return 'WRITE_ERROR';
}

function uploadErrorMessage(err: any, fallback: string): string {
  if (err?.code === 'ENOSPC' || err?.code === 'EDQUOT') return '磁盘空间不足，上传已中止';
  return err?.message || fallback;
}

/**
 * overwrite 策略的原子提交：优先直接 rename（POSIX/Windows 均可替换已存在文件）。
 * 若平台/占用状态拒绝替换，确认目标不是目录后改用 copyFile 覆盖；
 * copyFile 也失败时标记保留临时文件，避免旧文件已不可用、新数据又被清理。
 */
async function renameReplacing(tempPath: string, savePath: string): Promise<void> {
  try {
    await rename(tempPath, savePath);
    return;
  } catch (err: any) {
    if (err?.code === 'EXDEV') {
      try {
        await copyFile(tempPath, savePath);
        await unlink(tempPath);
        return;
      } catch (copyErr: any) {
        copyErr.preserveTemp = true;
        throw copyErr;
      }
    }
    if (err?.code !== 'EEXIST' && err?.code !== 'EPERM' && err?.code !== 'EACCES') {
      throw err;
    }

    const existing = await stat(savePath).catch(() => null);
    if (existing?.isDirectory()) {
      throw new Error('同名路径是文件夹，无法覆盖', { cause: err });
    }

    try {
      log.warn(`覆盖提交 rename 被拒绝，改用 copyFile: ${savePath} (${err?.code})`);
      await copyFile(tempPath, savePath);
      await unlink(tempPath);
    } catch (copyErr: any) {
      copyErr.preserveTemp = true;
      throw copyErr;
    }
  }
}

/** 上报 Host 已确认写入的字节数；按时间节流，避免每 256KB 都发一条消息 */
function sendUploadProgress(transfer: UploadTransferV2): void {
  const now = Date.now();
  if (now - transfer.lastProgressAt < PROGRESS_INTERVAL_MS) return;
  transfer.lastProgressAt = now;
  const client = getRelayClient();
  client?.send({
    type: WSMessageType.RESP_UPLOAD_PROGRESS,
    payload: {
      uploadId: transfer.uploadId,
      receivedBytes: transfer.actualBytes,
      totalSize: transfer.totalSize,
      clientId: transfer.clientId,
      sessionId: transfer.sessionId,
    },
  });
}

// V2: Finalize streaming upload — close stream, atomic rename, notify
async function uploadFinalize(uploadId: string): Promise<void> {
  const transfer = uploadTransfers.get(uploadId);
  if (!transfer || transfer.completed) {
    return;
  }

  // Integrity check: declared size must match actual bytes written
  if (transfer.actualBytes !== transfer.totalSize) {
    await abortUploadTransfer(
      uploadId,
      'SIZE_MISMATCH',
      `上传大小不一致: expected=${transfer.totalSize}, actual=${transfer.actualBytes}`,
    );
    return;
  }

  transfer.completed = true;
  clearTimeout(transfer.timer);

  const client = getRelayClient();
  let reservedPath: string | null = null;
  let committed = false;

  try {
    // P1-03: Close stream and wait for OS handle release before rename
    await closeTransferWriteStream(transfer);

    // SEC-H1: actual byte count check (final guard)
    if (transfer.actualBytes > MAX_FILE_BYTES) {
      throw new Error(`文件过大: ${transfer.actualBytes} > ${MAX_FILE_BYTES}`);
    }

    // 完整性校验：摘要不匹配时丢弃临时文件，绝不把未验证的内容提交为最终文件。
    // 此时 completed 已置位，不能走 abortUploadTransfer（它会提前返回）。
    if (transfer.hasher && transfer.integrityDigest) {
      const actualDigest = transfer.hasher.digest('hex');
      if (actualDigest !== transfer.integrityDigest) {
        log.warn(`上传 SHA-256 不匹配，丢弃临时文件: uploadId=${uploadId}`);
        uploadTransfers.delete(uploadId);
          transferTransportRegistry.release(uploadId);
        try {
          await unlink(transfer.tempPath);
        } catch {
          // already removed
        }
        await removeUploadSidecar(transfer.sidecarPath);
        client?.send({
          type: WSMessageType.RESP_UPLOAD_ERROR,
          payload: {
            uploadId,
            code: 'HASH_MISMATCH',
            message: '文件校验失败（SHA-256 不一致），已丢弃',
            clientId: transfer.clientId,
            sessionId: transfer.sessionId,
          },
        });
        return;
      }
    }

    // 保存目录在 UPLOAD_START 时确定（临时文件也在同一目录，保证 rename 原子）
    const saveDir = transfer.saveDir;
    const targetName = path.basename(transfer.fileName);
    let savePath: string;

    if (transfer.conflictPolicy === 'overwrite') {
      // 覆盖：直接用原文件名替换目标文件，不再分配 (1) 之类的重命名
      savePath = path.join(saveDir, targetName);
      await renameReplacing(transfer.tempPath, savePath);
    } else {
      if (
        transfer.conflictPolicy === 'skip' &&
        await pathExists(path.join(saveDir, targetName))
      ) {
        // 跳过：不落盘、不覆盖，明确告知客户端
        uploadTransfers.delete(uploadId);
          transferTransportRegistry.release(uploadId);
        await unlink(transfer.tempPath).catch(() => {});
        await removeUploadSidecar(transfer.sidecarPath);
        rememberUploadResult({
          uploadId,
          status: 'skipped',
          fileName: transfer.fileName,
          totalSize: transfer.totalSize,
          clientId: transfer.clientId,
          sessionId: transfer.sessionId,
        });
        client?.send({
          type: WSMessageType.RESP_UPLOAD_ERROR,
          payload: {
            uploadId,
            code: 'UPLOAD_SKIPPED',
            message: '同名文件已存在，已跳过',
            clientId: transfer.clientId,
            sessionId: transfer.sessionId,
          },
        });
        return;
      }

      // P1-03: Race-safe unique filename（rename 策略及无冲突的 skip）
      savePath = await getUniqueSavePathV2(saveDir, transfer.fileName);
      reservedPath = savePath;

      // Atomic rename: temp → final (with cross-filesystem fallback)
      try {
        await rename(transfer.tempPath, savePath);
      } catch (renameErr: any) {
        // EXDEV: temp and saveDir on different filesystems (e.g. /tmp vs home) — fall back to copy+unlink
        if (renameErr?.code === 'EXDEV') {
          log.warn(`rename 跨文件系统，改用 copy+unlink: ${transfer.tempPath} -> ${savePath}`);
          try {
            await copyFile(transfer.tempPath, savePath);
            await unlink(transfer.tempPath);
          } catch (copyErr: any) {
            copyErr.preserveTemp = true;
            throw copyErr;
          }
        } else {
          throw renameErr;
        }
      }
    }

    // Remove from map only AFTER successful rename (file is committed)
    committed = true;
    uploadTransfers.delete(uploadId);
      transferTransportRegistry.release(uploadId);
    try {
      transfer.journal?.updateProgress(uploadId, {
        state: TransferState.COMPLETED,
        receivedOffset: transfer.actualBytes,
        durableOffset: transfer.actualBytes,
        nextExpectedSeq: transfer.seq,
        finalPath: savePath,
        errorCode: null,
      });
    } catch (err) {
      log.warn(`提交传输 Journal 失败 uploadId=${uploadId}`, err);
    }
    await removeUploadSidecar(transfer.sidecarPath);
    rememberUploadResult({
      uploadId,
      status: 'completed',
      fileName: transfer.fileName,
      totalSize: transfer.totalSize,
      savedPath: savePath,
      clientId: transfer.clientId,
      sessionId: transfer.sessionId,
    });

    log.info(`文件已保存: ${savePath}`);

    // Persist message to local DB
    try {
      db.insertMessage({
        id: uploadId,
        sessionId: transfer.sessionId,
        direction: 'client_to_host',
        content: transfer.fileName,
        type: 'file',
        senderId: transfer.clientId,
      });
    } catch (err) {
      log.error('持久化文件接收消息失败:', err);
    }

    client?.send({
      type: WSMessageType.RESP_UPLOAD_ACK,
      payload: {
        uploadId,
        fileName: transfer.fileName,
        savedPath: savePath,
        fileSize: transfer.actualBytes,
        clientId: transfer.clientId,
        sessionId: transfer.sessionId,
      },
    });

    notifyWhenUnfocused('RemoteBridge - 文件已接收', `${transfer.fileName} 已保存到接收目录`);

    const mainWindow = BrowserWindow.getAllWindows()[0];
    mainWindow?.webContents.send('event:file-received', {
      fileName: transfer.fileName,
      savedPath: savePath,
    });

  } catch (err: any) {
    if (committed) {
      // 文件已成功提交，后续通知/UI 推送失败不应删除已保存的文件
      log.error('上传已保存，但后处理失败:', err);
      return;
    }

    log.error('保存上传文件失败:', err);

    // Ensure map entry is removed on failure; 若提交阶段数据仍完整保留在临时文件，
    // 不要删除它（preserveTemp），否则覆盖失败会同时丢掉旧文件与新数据
    uploadTransfers.delete(uploadId);
      transferTransportRegistry.release(uploadId);
    // closeTransferWriteStream 超时抛错时流仍开着：Windows 上句柄未释放会使
    // 下面的 unlink 失败、临时文件滞留；先销毁流再清理
    transfer.writeStream?.destroy();
    if (err?.preserveTemp) {
      log.error(`上传提交失败，临时文件保留以便恢复: ${transfer.tempPath}`);
    } else {
      try {
        await unlink(transfer.tempPath);
      } catch {
        // already moved/deleted
      }
    }
    // 若已预留最终文件名但提交失败，删除残留的空占位文件
    if (reservedPath) {
      try {
        await unlink(reservedPath);
      } catch {
        // already removed
      }
    }
    await removeUploadSidecar(transfer.sidecarPath);
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: {
        uploadId,
        code: uploadErrorCode(err) === 'DISK_FULL' ? 'DISK_FULL' : 'SAVE_ERROR',
        message: uploadErrorMessage(err, '文件保存失败'),
        clientId: transfer.clientId,
        sessionId: transfer.sessionId,
      },
    });
  }
}

// 上传初始化：Legacy WS 与 P2P 共用同一状态机/配额/原子写入路径。
// 返回 false 表示初始化被拒绝或已快速跳过。
export async function beginUploadTransfer(
  rawPayload: UploadStartPayload,
  transport: 'ws' | 'p2p' = 'ws',
): Promise<boolean> {
  const client = getRelayClient();
  const {
    uploadId,
    fileName,
    mimeType,
    category,
    totalSize,
    targetCategory,
    conflictPolicy,
    integrity,
    resumable,
    clientId,
    sessionId,
  } = rawPayload || {};

  // uploadId 会参与映射键与临时文件命名，先按安全字符集校验
  if (!isValidUploadId(uploadId)) {
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'INVALID_UPLOAD_ID', message: '上传任务 ID 无效', clientId, sessionId },
    });
    return false;
  }

  // Strict validation: totalSize must be a safe integer within allowed range
  if (
    !fileName ||
    typeof fileName !== 'string' ||
    !Number.isSafeInteger(totalSize) ||
    totalSize < 0 ||
    totalSize > MAX_FILE_BYTES
  ) {
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'INVALID_UPLOAD_SIZE', message: '上传文件大小无效或超过允许上限', clientId, sessionId },
    });
    return false;
  }

  // SL4: 校验 category 合法性
  if (!isUploadCategory(category)) {
    log.warn('上传：非法分类:', category);
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'INVALID_CATEGORY', message: `无效的文件分类: ${category}`, clientId, sessionId },
    });
    return false;
  }

  // 目标目录只能从 Host 自己配置的分类目录中选择，不接受任意路径
  if (targetCategory !== undefined && !isUploadCategory(targetCategory)) {
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'INVALID_TARGET_CATEGORY', message: '无效的上传目标目录', clientId, sessionId },
    });
    return false;
  }

  const effectivePolicy: UploadConflictPolicy = conflictPolicy === undefined ? 'rename' : conflictPolicy;
  if (!isConflictPolicy(effectivePolicy)) {
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'INVALID_CONFLICT_POLICY', message: '无效的同名文件处理策略', clientId, sessionId },
    });
    return false;
  }

  // 完整性声明可选；声明时只接受 sha256 + 64 位 hex（Relay 校验后再做一次 Host 侧防御）
  let integrityDigest: string | null = null;
  if (integrity !== undefined) {
    if (
      !integrity ||
      typeof integrity !== 'object' ||
      integrity.algorithm !== 'sha256' ||
      typeof integrity.digest !== 'string' ||
      !SHA256_HEX.test(integrity.digest)
    ) {
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'INVALID_INTEGRITY', message: '上传完整性声明无效', clientId, sessionId },
      });
      return false;
    }
    integrityDigest = integrity.digest.toLowerCase();
  }

  // PH1: 并发上传数量检查（含异步初始化中的 pending 占位，避免并发 UPLOAD_START 绕过）
  const slotUsage = countUploadSlots();
  if (slotUsage.total >= MAX_CONCURRENT_UPLOADS) {
    log.warn('上传配额已满，拒绝 uploadId:', uploadId);
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'QUOTA_EXCEEDED', message: '上传配额已满，请稍后重试', clientId, sessionId },
    });
    return false;
  }

  // Guard: reject duplicate uploadId（进行中、暂停中或刚完成的任务都不能被复用）
  if (
    uploadTransfers.has(uploadId) ||
    pendingUploadStarts.has(uploadId) ||
    pausedUploads.has(uploadId) ||
    recentUploadResults.has(uploadId)
  ) {
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'DUPLICATE_UPLOAD_ID', message: '上传任务 ID 已存在', clientId, sessionId },
    });
    return false;
  }

  // 单个 Client/Session 的并发上限：全局槽位还没满也要限制，
  // 防止一个客户端把其他客户端的上传名额挤占掉
  const clientUploads = clientId ? (slotUsage.perClient.get(clientId) ?? 0) : 0;
  const sessionUploads = sessionId ? (slotUsage.perSession.get(sessionId) ?? 0) : 0;
  if (
    (clientId && clientUploads >= MAX_CONCURRENT_UPLOADS_PER_CLIENT) ||
    (sessionId && sessionUploads >= MAX_CONCURRENT_UPLOADS_PER_SESSION)
  ) {
    log.warn(`上传配额已满（客户端/会话），拒绝 uploadId: ${uploadId}`);
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'QUOTA_EXCEEDED', message: '该客户端的上传任务已达上限，请稍后重试', clientId, sessionId },
    });
    return false;
  }

  // 同一 uploadId 只能锁定一种数据通道，禁止 WS 与 P2P 同时写
  if (!transferTransportRegistry.bind(uploadId, transport)) {
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'TRANSFER_BUSY', message: '该传输已绑定其他数据通道', clientId, sessionId },
    });
    return false;
  }

  // 同步占位后进入异步初始化；无论成功（uploadTransfers 接管）或失败
  // （skip / INIT_ERROR），都由 finally 移除占位
  pendingUploadStarts.set(uploadId, { clientId, sessionId });
  try {
    const saveDir = await resolveUploadDir(category, targetCategory);

    // skip 策略在开始阶段就快速失败，避免把整个文件传完才发现同名
    if (
      effectivePolicy === 'skip' &&
      await pathExists(path.join(saveDir, path.basename(fileName)))
    ) {
      transferTransportRegistry.release(uploadId);
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'UPLOAD_SKIPPED', message: '同名文件已存在，已跳过', clientId, sessionId },
      });
      return false;
    }

    // 临时文件放在最终保存目录内：保证 rename 处于同一文件系统且原子提交；
    // 文件名完全由 Host 生成，不使用客户端提供的 uploadId 拼接路径。
    await mkdir(saveDir, { recursive: true });
    const tempPath = path.join(
      saveDir,
      `${UPLOAD_PART_PREFIX}${randomUUID()}${UPLOAD_PART_SUFFIX}`,
    );

    // resumable 上传在临时文件旁写元数据，Host 进程重启后可扫描恢复
    const sidecarPath = resumable === true
      ? await writeUploadSidecar({
          uploadId,
          tempPath,
          fileName,
          mimeType,
          category,
          targetCategory: targetCategory ?? category,
          conflictPolicy: effectivePolicy,
          totalSize,
          integrityDigest,
          clientId,
          sessionId,
        })
      : null;

    // Create write stream to temp file
    const writeStream = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });

    const timer = setTimeout(() => {
      const t = uploadTransfers.get(uploadId);
      if (t && !t.completed) {
        log.warn('文件上传超时，丢弃 uploadId:', uploadId);
        abortUploadTransfer(uploadId, 'TIMEOUT', '上传超时').catch(() => {});
      }
    }, 5 * 60 * 1000);

    const attemptId = randomUUID();
    const journal = getTransferJournal();
    journal?.begin({
      transferId: uploadId,
      sessionId: sessionId ?? '',
      ownerDeviceId: clientId ?? '',
      direction: 'upload',
      fileName,
      mimeType,
      totalSize,
      expectedSha256: integrityDigest,
      sourceFingerprint: `size=${totalSize}`,
      tempPath,
      state: TransferState.STREAMING,
      receivedOffset: 0,
      durableOffset: 0,
      nextExpectedSeq: 0,
      lastAttemptId: attemptId,
      expiresAt: Date.now() + UPLOAD_RESUME_TTL_MS,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    uploadTransfers.set(uploadId, {
      uploadId,
      tempPath,
      saveDir,
      writeStream,
      fileName,
      mimeType,
      category,
      targetCategory: targetCategory ?? category,
      conflictPolicy: effectivePolicy,
      totalSize,
      actualBytes: 0,
      seq: 0,
      lastProgressAt: 0,
      integrityDigest,
      hasher: integrityDigest ? createHash('sha256') : null,
      resumable: resumable === true,
      sidecarPath,
      clientId,
      sessionId,
      timer,
      completed: false,
      checkpoint: new CheckpointPolicy(),
      durableBytes: 0,
      attemptId,
      peerGeneration: 0,
      journal,
    });

    // 写入流错误必须显式收尾，避免未处理的 'error' 事件导致进程崩溃
    writeStream.on('error', (err) => {
      log.error(`上传写入流错误 uploadId=${uploadId}:`, err);
      void abortUploadTransfer(uploadId, uploadErrorCode(err), uploadErrorMessage(err, '写入临时文件失败'));
    });

    // 初始化期间抢先到达的分块/UPLOAD_END 在这里按序补上
    await flushPendingChunks(uploadId);
  } catch (err: any) {
    log.error('初始化上传失败:', err);
    if (!uploadTransfers.has(uploadId)) {
      transferTransportRegistry.release(uploadId);
    }
    client?.send({
      type: WSMessageType.RESP_UPLOAD_ERROR,
      payload: { uploadId, code: 'INIT_ERROR', message: err.message || '初始化上传失败', clientId, sessionId },
    });
    return false;
  } finally {
    pendingUploadStarts.delete(uploadId);
  }
  return true;
}

// 暂存初始化期间到达的分块。上限按帧数与字节双重限制：初始化只涉及
// mkdir/sidecar/建流，正常情况下只会积压个位数帧；超过上限说明客户端在
// 违背协议抢跑，丢弃并让 UPLOAD_END 走正常的大小校验失败路径。
function bufferPendingChunk(transferId: string, chunk: PendingChunk): void {
  const list = pendingChunks.get(transferId) ?? [];
  const bytes = list.reduce((sum, c) => sum + c.data.length, 0);
  if (
    list.length >= PENDING_CHUNK_MAX_FRAMES ||
    bytes + chunk.data.length > PENDING_CHUNK_MAX_BYTES
  ) {
    log.warn(`初始化前积压分块超限，丢弃 uploadId: ${transferId}`);
    return;
  }
  list.push(chunk);
  pendingChunks.set(transferId, list);
}

// 登记完成后按序补写暂存分块；补写失败与正常分块处理同一条错误路径
async function flushPendingChunks(transferId: string): Promise<void> {
  const list = pendingChunks.get(transferId);
  if (list) pendingChunks.delete(transferId);
  if (list) {
    for (const chunk of list) {
      await processUploadChunkData(transferId, chunk.seq, chunk.eof, chunk.data);
    }
  }
  if (pendingEnds.delete(transferId)) {
    await uploadFinalize(transferId);
  }
}

// 传输无关的上传 chunk 处理：Legacy WS 与 P2P DataChannel 共用。
export async function processUploadChunkData(
  transferId: string,
  seq: number,
  eof: boolean,
  chunkData: Buffer,
): Promise<void> {
  try {
    const transfer = uploadTransfers.get(transferId);
    if (!transfer || transfer.completed) {
      // UPLOAD_START 仍在异步初始化：先按序暂存，登记完成后补写。
      // 其余情况（未知/已完成 transfer）仍然直接丢弃。
      if (pendingUploadStarts.has(transferId)) {
        bufferPendingChunk(transferId, { seq, eof, data: chunkData });
      }
      return;
    }

    // SEC: sequence validation — reject out-of-order chunks
    if (seq !== transfer.seq) {
      log.warn(`上传分块乱序: expected ${transfer.seq}, got ${seq},丢弃 uploadId: ${transferId}`);
      return;
    }

    // SEC: per-chunk cap
    if (transfer.actualBytes + chunkData.length > MAX_FILE_BYTES) {
      log.warn(`文件上传超出上限，丢弃 uploadId: ${transferId}`);
      await abortUploadTransfer(transferId, 'QUOTA_EXCEEDED', '文件过大');
      return;
    }

    // Write chunk to temp file with backpressure handling
    await writeTransferChunk(transfer, chunkData);
    // 摘要只覆盖真正写入磁盘、且按序到达的字节
    transfer.hasher?.update(chunkData);
    transfer.actualBytes += chunkData.length;
    transfer.seq++;

    // received_offset 与 durable_offset 都只在检查点时批量写库：
    // 每个 chunk 都写 SQLite 会造成严重写放大（见 transfer/checkpoint.ts）。

    // PM5: reset timeout on each chunk
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => {
      const t = uploadTransfers.get(transferId);
      if (t && !t.completed) {
        log.warn('文件上传超时，丢弃 uploadId:', transferId);
        abortUploadTransfer(transferId, 'TIMEOUT', '上传超时').catch(() => {});
      }
    }, 5 * 60 * 1000);

    // 进度只上报 Host 已确认写入的字节数（不是客户端已发送的字节数）
    sendUploadProgress(transfer);
    // 应用层 ACK：告诉发送端“这些字节已按序写入目标流”。
    // 写入成功即回 written，发送端据此释放 in-flight 窗口。
    sendUploadAck(transfer, 'written');

    try {
      await maybeCheckpointUpload(transfer, { eof });
    } catch (err) {
      // 检查点失败说明磁盘同步出错；继续接收会让恢复点与实际内容脱节
      const code = uploadWriteErrorCode(err) ?? 'CHECKPOINT_FAILED';
      log.error(`上传检查点失败 (${code}) uploadId=${transferId}`, err);
      await abortUploadTransfer(transferId, code, (err as Error)?.message || '上传检查点失败');
      return;
    }

    // EOF received — validate size consistency then finalize
    if (eof) {
      if (transfer.actualBytes !== transfer.totalSize) {
        log.warn(`上传大小不匹配: ${transferId}, expected=${transfer.totalSize}, actual=${transfer.actualBytes}`);
        await abortUploadTransfer(transferId, 'SIZE_MISMATCH', '上传文件大小与声明大小不一致');
        return;
      }
      await uploadFinalize(transferId);
    }
  } catch (err: any) {
    // 写盘失败（drain 超时 / 流已关闭 / 流错误）不能静默吞掉：流已不可继续
    // 追加，必须终止该上传并回明确的错误码，否则客户端会一直等到超时。
    const writeCode = uploadWriteErrorCode(err);
    if (writeCode) {
      log.error(`上传写入失败 (${writeCode}) uploadId: ${transferId}`, err);
      await abortUploadTransfer(transferId, writeCode, err?.message || '上传写入失败');
      return;
    }
    log.error('处理上传二进制帧失败:', err);
  }
}

export async function processUploadChunkFrame(data: Buffer): Promise<void> {
  const frame = decodeUploadChunkFrame(data);
  await processUploadChunkData(frame.transferId, frame.seq, frame.eof, frame.data);
}

/** P2P 通道关闭/取消时终止对应上传（与 WS UPLOAD_CANCEL 共享清理逻辑） */
export async function cancelUploadTransfer(
  uploadId: string,
  reason = 'P2P 传输已取消',
): Promise<void> {
  await abortUploadTransfer(uploadId, 'CANCELLED', reason);
}

// ===== 设置消息处理器 =====
export function setupMessageHandlers(getMainWindow: () => BrowserWindow | null): void {
  // 以 getter 取窗口而非捕获实例：窗口销毁重建（macOS activate 等）后，
  // 长生命周期的 WS 处理器持有的旧实例已 destroyed，send 会抛
  // "Object has been destroyed" 且事件丢失
  const client = getRelayClient();
  if (!client) return;
  // --- CLIENT_JOINED: 新客户端加入 ---
  client.on(WSMessageType.CLIENT_JOINED, (payload: ClientJoinedPayload) => {
    log.debug('新客户端加入:', payload);

    // 登记到本地 connected_clients 表（"已连接客户端"列表与信任功能的数据源）
    try {
      if (payload.clientId) {
        db.upsertConnectedClient(payload.clientId, payload.clientLabel);
      }
    } catch (err) {
      log.error('登记客户端失败:', err);
    }

    // 托盘按 clientId 去重计数：重连替换与 Host 重连后的 resync 快照都不会重复累加
    trayClientJoined(payload.clientId);
    if (payload.resync) {
      // Host 重连后的在线客户端快照：只同步本地状态与托盘计数，不重复弹通知
      return;
    }
    notifyWhenUnfocused('RemoteBridge', `新客户端已连接: ${payload.clientLabel || payload.clientId}`);
    // 通知渲染进程
    getMainWindow()?.webContents.send('event:client-joined', payload);
  });
  // --- CLIENT_LEFT: 客户端离开 ---
  client.on(WSMessageType.CLIENT_LEFT, (payload: ClientLeftPayload) => {
    log.debug('客户端离开:', payload);
    // 断开后不会再有分块到达：声明 resumable 的上传暂停并保留临时文件，
    // 其余上传立即释放槽位与临时文件
    if (payload.clientId) {
      abortUploadsFor(
        (transfer) => transfer.clientId === payload.clientId && !transfer.resumable,
        '客户端已断开，上传已取消',
      );
      pauseUploadsFor(
        (transfer) => transfer.clientId === payload.clientId && transfer.resumable,
      );
    }
    trayClientLeft(payload.clientId);
    getMainWindow()?.webContents.send('event:client-left', payload);
  });

  // --- MSG_TEXT: 文本消息 ---
  client.on(WSMessageType.MSG_TEXT, (payload: MsgTextPayload) => {
    // Relay 运行时注入 messageId/sessionId，但 shared 类型中为可选字段 — 此处断言访问
    const msgPayload = payload as MsgTextPayload & {
      messageId?: string;
      sessionId?: string;
      senderId?: string;
      senderLabel?: string;
      clientId?: string;
      seq?: number;
    };
    const messageId = msgPayload.messageId || randomUUID();

    let duplicate = false;
    try {
      const result = db.insertMessage({
        id: messageId,
        sessionId: msgPayload.sessionId || '',
        direction: 'host_to_client',
        content: msgPayload.content || '',
        type: 'text',
        senderId: msgPayload.senderId,
        senderLabel: msgPayload.senderLabel,
      });
      // INSERT OR IGNORE：幂等重投命中已有主键时 changes === 0
      duplicate = (result as { changes?: number } | undefined)?.changes === 0;
    } catch (err) {
      log.error('持久化收到的消息失败:', err);
    }

    // 本地已持久化：回送达确认，发送端据此把状态从「已保存」推进到「已送达」。
    // 持久化失败也照常回执——消息已交给渲染进程展示，重发只会产生重复气泡。
    client.send({
      type: WSMessageType.MSG_DELIVERED,
      payload: {
        messageId,
        deliveredAt: Date.now(),
        ...(msgPayload.clientId ? { clientId: msgPayload.clientId } : {}),
        ...(msgPayload.sessionId ? { sessionId: msgPayload.sessionId } : {}),
      },
    });

    // 通知渲染进程（重复重投不再推送，避免重复气泡/通知）
    if (!duplicate) {
      getMainWindow()?.webContents.send('event:new-message', payload);
    }
  });

  // --- 上传目标目录列表：只暴露 Host 自己配置的分类目录 ---
  client.on(WSMessageType.CMD_LIST_UPLOAD_TARGETS, async (rawPayload: CmdListUploadTargetsPayload) => {
    const { requestId, clientId, sessionId } = rawPayload || {};
    if (typeof requestId !== 'string' || requestId.length === 0) return;

    try {
      const stored = config.getUploadPaths();
      const paths = stored ?? await getDefaultUploadPaths();
      const targets = UPLOAD_TARGET_CATEGORIES
        .filter((category) => typeof paths[category] === 'string' && paths[category].length > 0)
        .map((category) => ({ category, path: paths[category] }));

      client?.send({
        type: WSMessageType.RESP_UPLOAD_TARGETS,
        payload: { requestId, targets, clientId, sessionId },
      });
    } catch (err: any) {
      log.error('读取上传目标目录失败:', err);
      client?.send({
        type: WSMessageType.RESP_UPLOAD_TARGETS,
        payload: {
          requestId,
          targets: [],
          error: err?.message || '读取上传目标目录失败',
          clientId,
          sessionId,
        },
      });
    }
  });

  // --- 上传预检：只检查目标目录是否有同名文件，不创建/占用任何文件 ---
  client.on(WSMessageType.CMD_UPLOAD_PRECHECK, async (rawPayload: CmdUploadPrecheckPayload) => {
    const { requestId, fileName, category, targetCategory, clientId, sessionId } = rawPayload || {};
    if (typeof requestId !== 'string' || requestId.length === 0) return;

    const respondError = (message: string) => {
      client?.send({
        type: WSMessageType.RESP_UPLOAD_PRECHECK,
        payload: {
          requestId,
          fileName: typeof fileName === 'string' ? path.basename(fileName) : '',
          exists: false,
          error: message,
          clientId,
          sessionId,
        },
      });
    };

    if (typeof fileName !== 'string' || fileName.length === 0 || !isUploadCategory(category)) {
      respondError('预检参数无效');
      return;
    }
    if (targetCategory !== undefined && !isUploadCategory(targetCategory)) {
      respondError('无效的上传目标目录');
      return;
    }

    try {
      const safeName = path.basename(fileName);
      const saveDir = await resolveUploadDir(category, targetCategory);
      const exists = await pathExists(path.join(saveDir, safeName));
      client?.send({
        type: WSMessageType.RESP_UPLOAD_PRECHECK,
        payload: {
          requestId,
          fileName: safeName,
          exists,
          suggestedName: exists ? await suggestUniqueFileName(saveDir, safeName) : undefined,
          clientId,
          sessionId,
        },
      });
    } catch (err: any) {
      log.error('上传预检失败:', err);
      respondError(err?.message || '无法检查目标目录');
    }
  });

  // --- V2 UPLOAD_START: begin streaming upload (P1-01) ---
  client.on(WSMessageType.UPLOAD_START, (rawPayload: UploadStartPayload) => {
    // 返回 Promise，保持测试与调用方可等待初始化完成
    return beginUploadTransfer(rawPayload);
  });

  // --- V2 UPLOAD_CHUNK (binary frame): write chunk to temp file ---
  // 返回本帧的队列 promise：ws 侧忽略返回值；测试与未来调用方可 await
  // 等待本帧处理完成
  client.onBinary((data: Buffer): Promise<void> | undefined => {
    let frameTransferId: string;
    try {
      frameTransferId = decodeUploadChunkFrame(data).transferId;
    } catch (err: any) {
      // 帧解码失败无法归属 transfer，独立记录（与原行为一致）
      log.error('处理上传二进制帧失败:', err);
      return undefined;
    }
    const prev = chunkQueues.get(frameTransferId) ?? Promise.resolve();
    const stats = chunkQueueStats.get(frameTransferId) ?? { frames: 0, bytes: 0 };
    // 只在已有积压时限制后续帧：单帧本身已经解码进内存，不能因为一帧很大
    // （例如协议允许的大 chunk 测试）就把它当作队列积压拒绝。
    if (
      stats.frames > 0 &&
      (stats.frames >= MAX_QUEUED_CHUNK_FRAMES ||
        stats.bytes + data.length > MAX_QUEUED_CHUNK_BYTES)
    ) {
      log.warn(`上传分块队列积压超限，终止 uploadId=${frameTransferId}`);
      return abortUploadTransfer(frameTransferId, 'QUOTA_EXCEEDED', '上传分块队列积压超过上限');
    }
    stats.frames += 1;
    stats.bytes += data.length;
    chunkQueueStats.set(frameTransferId, stats);
    const next = prev
      .then(() => processUploadChunkFrame(data))
      .catch((err: any) => log.error('处理上传二进制帧失败:', err))
      .finally(() => {
        const current = chunkQueueStats.get(frameTransferId);
        if (current) {
          current.frames -= 1;
          current.bytes -= data.length;
          if (current.frames <= 0 || current.bytes <= 0) {
            chunkQueueStats.delete(frameTransferId);
          }
        }
        if (chunkQueues.get(frameTransferId) === next) {
          chunkQueues.delete(frameTransferId);
        }
      });
    chunkQueues.set(frameTransferId, next);
    return next;
  });


  // --- V2 UPLOAD_END: finalize streaming upload ---
  client.on(WSMessageType.UPLOAD_END, async (rawPayload: UploadEndPayload) => {
    const { uploadId } = rawPayload || {};
    if (!uploadId) return;
    // UPLOAD_END 是 JSON 帧，分块是二进制帧，两者在 ws 上分属不同的回调路径：
    // 分块被串到 chunkQueues 里异步落盘，而这里不排队。直接 finalize 会在
    // 分块写完之前就比对大小（actual=0 → SIZE_MISMATCH），随后迟到的分块
    // 又写进已销毁的流（ERR_STREAM_DESTROYED）。先等本上传的队列排空。
    const queued = chunkQueues.get(uploadId);
    if (queued) {
      await queued.catch(() => {});
    }
    // UPLOAD_START 仍在初始化：登记完成后的 flushPendingChunks 负责收尾
    if (pendingUploadStarts.has(uploadId)) {
      pendingEnds.add(uploadId);
      return;
    }
    await uploadFinalize(uploadId);
  });

  // --- V2 UPLOAD_CANCEL: cancel streaming upload ---
  client.on(WSMessageType.UPLOAD_CANCEL, async (rawPayload: UploadCancelPayload) => {
    const { uploadId, reason, clientId, sessionId } = rawPayload || {};
    if (!uploadId) return;
    const transfer = uploadTransfers.get(uploadId);
    if (transfer) {
      log.info(`上传已取消: ${uploadId}, reason: ${reason || 'unknown'}`);
      await abortUploadTransfer(uploadId, 'CANCELLED', '上传已取消');
      return;
    }
    // 暂停中的上传也允许取消：删除保留的临时文件，避免占盘到 TTL 到期
    const paused = pausedUploads.get(uploadId);
    if (paused && isSameUploadOwner(paused, clientId, sessionId)) {
      log.info(`已删除暂停的上传: ${uploadId}, reason: ${reason || 'unknown'}`);
      await discardPausedUpload(uploadId);
    }
  });

  // --- CMD_UPLOAD_RESUME: WebSocket 重连后从已写入字节处继续 ---
  client.on(WSMessageType.CMD_UPLOAD_RESUME, async (rawPayload: CmdUploadResumePayload) => {
    const { uploadId, clientId, sessionId } = rawPayload || {};
    const reply = (payload: Record<string, unknown>) => client?.send({
      type: WSMessageType.RESP_UPLOAD_RESUME,
      payload: {
        uploadId,
        receivedBytes: 0,
        nextSeq: 0,
        totalSize: 0,
        clientId,
        sessionId,
        ...payload,
      },
    });

    if (!isValidUploadId(uploadId)) {
      reply({ error: '上传任务 ID 无效' });
      return;
    }

    // 任务已在旧连接上提交完成，只是 ACK 丢在断开的连接里
    const recent = recentUploadResults.get(uploadId);
    if (recent && isSameUploadOwner(recent, clientId, sessionId)) {
      reply({
        status: recent.status,
        savedPath: recent.savedPath,
        receivedBytes: recent.totalSize,
        totalSize: recent.totalSize,
      });
      return;
    }

    const paused = pausedUploads.get(uploadId);
    if (!paused || !isSameUploadOwner(paused, clientId, sessionId)) {
      reply({ error: '上传任务不存在或已过期' });
      return;
    }

    // 同步占位（与 UPLOAD_START 同理）：续传的查重到 uploadTransfers.set 之间
    // 隔着 stat/重建摘要/重开写入流等多个 await，并发 CMD_UPLOAD_RESUME 会双双
    // 通过检查并以两个 append 流写同一临时文件
    if (pendingUploadStarts.has(uploadId)) {
      reply({ error: '上传任务正在恢复中' });
      return;
    }

    // 断线期间槽位可能已被其他上传占用，续传前重新检查配额（含 pending 占位）
    const resumeUsage = countUploadSlots();
    if (resumeUsage.total >= MAX_CONCURRENT_UPLOADS) {
      reply({ error: '上传配额已满，请稍后重试' });
      return;
    }
    const clientUploads = clientId ? (resumeUsage.perClient.get(clientId) ?? 0) : 0;
    const sessionUploads = sessionId ? (resumeUsage.perSession.get(sessionId) ?? 0) : 0;
    if (
      clientUploads >= MAX_CONCURRENT_UPLOADS_PER_CLIENT ||
      sessionUploads >= MAX_CONCURRENT_UPLOADS_PER_SESSION
    ) {
      reply({ error: '该客户端的上传任务已达上限，请稍后重试' });
      return;
    }

    pendingUploadStarts.set(uploadId, { clientId, sessionId });
    try {
      let diskBytes: number;
      try {
        diskBytes = (await stat(paused.tempPath)).size;
      } catch {
        await discardPausedUpload(uploadId);
        reply({ error: '临时文件已不存在，无法续传' });
        return;
      }
      if (diskBytes !== paused.actualBytes) {
        await discardPausedUpload(uploadId);
        reply({ error: '临时文件状态不一致，无法续传' });
        return;
      }

      // 暂停期间 hasher 状态已丢失：重新读取已落盘字节，保证最终摘要覆盖整份文件
      let hasher: Hash | null = null;
      if (paused.integrityDigest) {
        hasher = createHash('sha256');
        try {
          await new Promise<void>((resolve, reject) => {
            const stream = createReadStream(paused.tempPath);
            stream.on('data', (chunk) => hasher!.update(chunk as Buffer));
            stream.on('error', reject);
            stream.on('end', resolve);
          });
        } catch (err) {
          log.error(`续传前重建摘要失败 uploadId=${uploadId}:`, err);
          await discardPausedUpload(uploadId);
          reply({ error: '读取临时文件失败，无法续传' });
          return;
        }
      }

      let writeStream: WriteStream;
      try {
        writeStream = createWriteStream(paused.tempPath, { flags: 'a', mode: 0o600 });
      } catch {
        await discardPausedUpload(uploadId);
        reply({ error: '重新打开临时文件失败，无法续传' });
        return;
      }

      clearTimeout(paused.timer);
      pausedUploads.delete(uploadId);

      const timer = setTimeout(() => {
        const current = uploadTransfers.get(uploadId);
        if (current && !current.completed) {
          log.warn('文件上传超时，丢弃 uploadId:', uploadId);
          abortUploadTransfer(uploadId, 'TIMEOUT', '上传超时').catch(() => {});
        }
      }, 5 * 60 * 1000);

      const attemptId = randomUUID();
      const journal = getTransferJournal();
      // 续传沿用原 transferId：Journal 里已有该任务的 durableOffset，
      // 这里只更新 attempt 并确认临时文件实际大小（以磁盘为准）。
      if (journal?.get(uploadId)) {
        journal.updateProgress(uploadId, {
          state: TransferState.STREAMING,
          receivedOffset: paused.actualBytes,
          nextExpectedSeq: paused.seq,
          lastAttemptId: attemptId,
          errorCode: null,
        });
      } else {
        journal?.begin({
          transferId: uploadId,
          sessionId: paused.sessionId ?? '',
          ownerDeviceId: paused.clientId ?? '',
          direction: 'upload',
          fileName: paused.fileName,
          mimeType: paused.mimeType,
          totalSize: paused.totalSize,
          expectedSha256: paused.integrityDigest,
          sourceFingerprint: `size=${paused.totalSize}`,
          tempPath: paused.tempPath,
          state: TransferState.STREAMING,
          receivedOffset: paused.actualBytes,
          durableOffset: paused.actualBytes,
          nextExpectedSeq: paused.seq,
          lastAttemptId: attemptId,
          expiresAt: Date.now() + UPLOAD_RESUME_TTL_MS,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      const checkpoint = new CheckpointPolicy();
      checkpoint.restore(paused.actualBytes);

      uploadTransfers.set(uploadId, {
        uploadId,
        tempPath: paused.tempPath,
        saveDir: paused.saveDir,
        writeStream,
        fileName: paused.fileName,
        mimeType: paused.mimeType,
        category: paused.category,
        targetCategory: paused.targetCategory,
        conflictPolicy: paused.conflictPolicy,
        totalSize: paused.totalSize,
        actualBytes: paused.actualBytes,
        seq: paused.seq,
        lastProgressAt: 0,
        integrityDigest: paused.integrityDigest,
        hasher,
        resumable: true,
        sidecarPath: paused.sidecarPath,
        clientId: paused.clientId,
        sessionId: paused.sessionId,
        timer,
        completed: false,
        checkpoint,
        durableBytes: paused.actualBytes,
        attemptId,
        peerGeneration: 0,
        journal,
      });

      writeStream.on('error', (err) => {
        log.error(`续传写入流错误 uploadId=${uploadId}:`, err);
        void abortUploadTransfer(uploadId, uploadErrorCode(err), uploadErrorMessage(err, '写入临时文件失败'));
      });

      log.info(`上传续传: ${uploadId} 从 ${paused.actualBytes}/${paused.totalSize} 字节继续，seq=${paused.seq}`);
      reply({
        receivedBytes: paused.actualBytes,
        nextSeq: paused.seq,
        totalSize: paused.totalSize,
      });
    } finally {
      pendingUploadStarts.delete(uploadId);
    }
  });

  // --- MSG_SYSTEM: 系统消息 ---
  client.on(WSMessageType.MSG_SYSTEM, (payload: MsgSystemPayload) => {
    log.debug('系统消息:', payload);
    getMainWindow()?.webContents.send('event:new-message', {
      ...payload,
      timestamp: Date.now(),
    });
  });

  // --- SESSION_REVOKED: 会话被吊销 ---
  client.on(WSMessageType.SESSION_REVOKED, (payload: SessionRevokedPayload) => {
    log.debug('会话被吊销:', payload);
    // 吊销后该会话的上传不能继续写入磁盘，暂停中的临时文件也要删除
    if (payload.sessionId) {
      abortUploadsFor(
        (transfer) => transfer.sessionId === payload.sessionId,
        '会话已吊销，上传已取消',
      );
      void discardPausedUploadsFor(
        (paused) => paused.sessionId === payload.sessionId,
      ).catch((err) => log.error('清理暂停上传失败:', err));
    }
    getMainWindow()?.webContents.send('event:session-revoked', payload);
  });
}

// Test-only: clear all transfer state between tests to prevent cross-test pollution
export function resetUploadTransfersForTests(): void {
  for (const transfer of uploadTransfers.values()) {
    clearTimeout(transfer.timer);
    transfer.writeStream?.destroy();
  }
  uploadTransfers.clear();
  pendingUploadStarts.clear();
  chunkQueues.clear();
  chunkQueueStats.clear();
  pendingChunks.clear();
  pendingEnds.clear();
  for (const paused of pausedUploads.values()) {
    clearTimeout(paused.timer);
  }
  pausedUploads.clear();
  for (const recent of recentUploadResults.values()) {
    clearTimeout(recent.timer);
  }
  recentUploadResults.clear();
}
