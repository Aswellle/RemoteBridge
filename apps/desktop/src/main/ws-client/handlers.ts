import { createHash, randomUUID, type Hash } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { open as fsOpen, copyFile, mkdir, rename, unlink, readdir, stat } from 'node:fs/promises';
import { WSMessageType, decodeUploadChunkFrame, MAX_UPLOAD_FILE_BYTES } from '@remotebridge/shared';
import type {
  ClientJoinedPayload,
  ClientLeftPayload,
  CmdListUploadTargetsPayload,
  CmdUploadPrecheckPayload,
  MsgTextPayload,
  MsgSystemPayload,
  SessionRevokedPayload,
  UploadStartPayload,
  UploadEndPayload,
  UploadCancelPayload,
  UploadCategory,
  UploadConflictPolicy,
} from '@remotebridge/shared';
import { BrowserWindow, Notification } from 'electron';
import { getRelayClient } from './client';
import { db } from '../db/client';
import { config, getDefaultUploadPaths } from '../config/store';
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
  clientId?: string;
  sessionId?: string;
  timer: NodeJS.Timeout;
  completed: boolean;
}
const uploadTransfers = new Map<string, UploadTransferV2>();

// uploadId 由客户端提供：只允许 URL/UUID 风格字符，避免路径拼接与日志注入
function isValidUploadId(uploadId: unknown): uploadId is string {
  return typeof uploadId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(uploadId);
}

const UPLOAD_PART_PREFIX = '.rb-upload-';
const UPLOAD_PART_SUFFIX = '.part';
const SHA256_HEX = /^[0-9a-f]{64}$/i;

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

// P1-01: Write chunk with backpressure — waits for 'drain' if kernel buffer is full
async function writeUploadChunk(
  transfer: UploadTransferV2,
  chunk: Buffer,
): Promise<void> {
  const ws = transfer.writeStream;
  if (!ws || ws.destroyed) {
    throw new Error('上传写入流不可用');
  }
  if (!ws.write(chunk)) {
    // Backpressure: wait for drain, but don't let it block forever
    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve(); // proceed even if drain times out
        }
      }, 5000);

      const cleanup = () => {
        clearTimeout(timer);
        ws.removeListener('drain', onDrain);
        ws.removeListener('error', onError);
        ws.removeListener('close', onClose);
      };

      const onDrain = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(); // stream closed, proceed
      };

      ws.once('drain', onDrain);
      ws.once('error', onError);
      ws.once('close', onClose);
    });
  }
}

// P1-03: Close write stream and wait for OS handle release before rename
async function closeUploadWriteStream(
  transfer: UploadTransferV2,
): Promise<void> {
  const ws = transfer.writeStream;
  if (!ws || ws.destroyed) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('关闭上传写入流超时'));
      }
    }, 30000);

    const cleanup = () => {
      clearTimeout(timer);
      ws.removeListener('error', onError);
      ws.removeListener('close', onClose);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    ws.once('error', onError);
    ws.once('close', onClose);

    ws.end();
  });

  transfer.writeStream = null;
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

  try {
    await unlink(transfer.tempPath);
  } catch {
    // temp file may already have been renamed/removed
  }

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
      throw new Error('同名路径是文件夹，无法覆盖');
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
    await closeUploadWriteStream(transfer);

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
        try {
          await unlink(transfer.tempPath);
        } catch {
          // already removed
        }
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
        await unlink(transfer.tempPath).catch(() => {});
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

    // Desktop notification
    if (Notification.isSupported()) {
      new Notification({
        title: 'RemoteBridge - 文件已接收',
        body: `${transfer.fileName} 已保存至 ${savePath}`,
      }).show();
    }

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

// ===== 设置消息处理器 =====
export function setupMessageHandlers(mainWindow: BrowserWindow | null): void {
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

    // 发送桌面通知
    if (Notification.isSupported()) {
      new Notification({
        title: 'RemoteBridge',
        body: `新客户端已连接: ${payload.clientLabel || payload.clientId}`,
      }).show();
    }

    // 通知渲染进程
    mainWindow?.webContents.send('event:client-joined', payload);
  });
  // --- CLIENT_LEFT: 客户端离开 ---
  client.on(WSMessageType.CLIENT_LEFT, (payload: ClientLeftPayload) => {
    log.debug('客户端离开:', payload);
    // 断开后不会再有分块到达，立即释放该客户端的上传槽位与临时文件
    if (payload.clientId) {
      abortUploadsFor(
        (transfer) => transfer.clientId === payload.clientId,
        '客户端已断开，上传已取消',
      );
    }
    mainWindow?.webContents.send('event:client-left', payload);
  });

  // --- MSG_TEXT: 文本消息 ---
  client.on(WSMessageType.MSG_TEXT, (payload: MsgTextPayload) => {
    // Relay 运行时注入 messageId/sessionId，但 shared 类型中为可选字段 — 此处断言访问
    const msgPayload = payload as MsgTextPayload & { messageId?: string; sessionId?: string; senderId?: string; senderLabel?: string };

    try {
      db.insertMessage({
        id: msgPayload.messageId || randomUUID(),
        sessionId: msgPayload.sessionId || '',
        direction: 'host_to_client',
        content: msgPayload.content || '',
        type: 'text',
        senderId: msgPayload.senderId,
        senderLabel: msgPayload.senderLabel,
      });
    } catch (err) {
      log.error('持久化收到的消息失败:', err);
    }

    // 通知渲染进程
    mainWindow?.webContents.send('event:new-message', payload);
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
  client.on(WSMessageType.UPLOAD_START, async (rawPayload: UploadStartPayload) => {
    const {
      uploadId,
      fileName,
      mimeType,
      category,
      totalSize,
      targetCategory,
      conflictPolicy,
      integrity,
      clientId,
      sessionId,
    } = rawPayload || {};

    // uploadId 会参与映射键与临时文件命名，先按安全字符集校验
    if (!isValidUploadId(uploadId)) {
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'INVALID_UPLOAD_ID', message: '上传任务 ID 无效', clientId, sessionId },
      });
      return;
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
      return;
    }

    // SL4: 校验 category 合法性
    if (!isUploadCategory(category)) {
      log.warn('上传：非法分类:', category);
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'INVALID_CATEGORY', message: `无效的文件分类: ${category}`, clientId, sessionId },
      });
      return;
    }

    // 目标目录只能从 Host 自己配置的分类目录中选择，不接受任意路径
    if (targetCategory !== undefined && !isUploadCategory(targetCategory)) {
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'INVALID_TARGET_CATEGORY', message: '无效的上传目标目录', clientId, sessionId },
      });
      return;
    }

    const effectivePolicy: UploadConflictPolicy = conflictPolicy === undefined ? 'rename' : conflictPolicy;
    if (!isConflictPolicy(effectivePolicy)) {
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'INVALID_CONFLICT_POLICY', message: '无效的同名文件处理策略', clientId, sessionId },
      });
      return;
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
        return;
      }
      integrityDigest = integrity.digest.toLowerCase();
    }

    // PH1: 并发上传数量检查
    if (uploadTransfers.size >= MAX_CONCURRENT_UPLOADS) {
      log.warn('上传配额已满，拒绝 uploadId:', uploadId);
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'QUOTA_EXCEEDED', message: '上传配额已满，请稍后重试', clientId, sessionId },
      });
      return;
    }

    // Guard: reject duplicate uploadId
    if (uploadTransfers.has(uploadId)) {
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'DUPLICATE_UPLOAD_ID', message: '上传任务 ID 已存在', clientId, sessionId },
      });
      return;
    }

    // 单个 Client/Session 的并发上限：全局槽位还没满也要限制，
    // 防止一个客户端把其他客户端的上传名额挤占掉
    let clientUploads = 0;
    let sessionUploads = 0;
    for (const transfer of uploadTransfers.values()) {
      if (clientId && transfer.clientId === clientId) clientUploads++;
      if (sessionId && transfer.sessionId === sessionId) sessionUploads++;
    }
    if (
      (clientId && clientUploads >= MAX_CONCURRENT_UPLOADS_PER_CLIENT) ||
      (sessionId && sessionUploads >= MAX_CONCURRENT_UPLOADS_PER_SESSION)
    ) {
      log.warn(`上传配额已满（客户端/会话），拒绝 uploadId: ${uploadId}`);
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'QUOTA_EXCEEDED', message: '该客户端的上传任务已达上限，请稍后重试', clientId, sessionId },
      });
      return;
    }

    try {
      const saveDir = await resolveUploadDir(category, targetCategory);

      // skip 策略在开始阶段就快速失败，避免把整个文件传完才发现同名
      if (
        effectivePolicy === 'skip' &&
        await pathExists(path.join(saveDir, path.basename(fileName)))
      ) {
        client?.send({
          type: WSMessageType.RESP_UPLOAD_ERROR,
          payload: { uploadId, code: 'UPLOAD_SKIPPED', message: '同名文件已存在，已跳过', clientId, sessionId },
        });
        return;
      }

      // 临时文件放在最终保存目录内：保证 rename 处于同一文件系统且原子提交；
      // 文件名完全由 Host 生成，不使用客户端提供的 uploadId 拼接路径。
      await mkdir(saveDir, { recursive: true });
      const tempPath = path.join(
        saveDir,
        `${UPLOAD_PART_PREFIX}${randomUUID()}${UPLOAD_PART_SUFFIX}`,
      );

      // Create write stream to temp file
      const writeStream = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });

      const timer = setTimeout(() => {
        const t = uploadTransfers.get(uploadId);
        if (t && !t.completed) {
          log.warn('文件上传超时，丢弃 uploadId:', uploadId);
          abortUploadTransfer(uploadId, 'TIMEOUT', '上传超时').catch(() => {});
        }
      }, 5 * 60 * 1000);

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
        clientId,
        sessionId,
        timer,
        completed: false,
      });

      // 写入流错误必须显式收尾，避免未处理的 'error' 事件导致进程崩溃
      writeStream.on('error', (err) => {
        log.error(`上传写入流错误 uploadId=${uploadId}:`, err);
        void abortUploadTransfer(uploadId, uploadErrorCode(err), uploadErrorMessage(err, '写入临时文件失败'));
      });
    } catch (err: any) {
      log.error('初始化上传失败:', err);
      client?.send({
        type: WSMessageType.RESP_UPLOAD_ERROR,
        payload: { uploadId, code: 'INIT_ERROR', message: err.message || '初始化上传失败', clientId, sessionId },
      });
    }
  });

  // --- V2 UPLOAD_CHUNK (binary frame): write chunk to temp file ---
  client.onBinary(async (data: Buffer) => {
    try {
      const frame = decodeUploadChunkFrame(data);
      const { transferId, seq, eof, data: chunkData } = frame;

      const transfer = uploadTransfers.get(transferId);
      if (!transfer || transfer.completed) {
        // Unknown or completed transfer — discard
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
      await writeUploadChunk(transfer, chunkData);
      // 摘要只覆盖真正写入磁盘、且按序到达的字节
      transfer.hasher?.update(chunkData);
      transfer.actualBytes += chunkData.length;
      transfer.seq++;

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
      log.error('处理上传二进制帧失败:', err);
    }
  });

  // --- V2 UPLOAD_END: finalize streaming upload ---
  client.on(WSMessageType.UPLOAD_END, async (rawPayload: UploadEndPayload) => {
    const { uploadId } = rawPayload || {};
    if (!uploadId) return;
    await uploadFinalize(uploadId);
  });

  // --- V2 UPLOAD_CANCEL: cancel streaming upload ---
  client.on(WSMessageType.UPLOAD_CANCEL, async (rawPayload: UploadCancelPayload) => {
    const { uploadId, reason } = rawPayload || {};
    if (!uploadId) return;
    const transfer = uploadTransfers.get(uploadId);
    if (transfer) {
      log.info(`上传已取消: ${uploadId}, reason: ${reason || 'unknown'}`);
      await abortUploadTransfer(uploadId, 'CANCELLED', '上传已取消');
    }
  });

  // --- MSG_SYSTEM: 系统消息 ---
  client.on(WSMessageType.MSG_SYSTEM, (payload: MsgSystemPayload) => {
    log.debug('系统消息:', payload);
    mainWindow?.webContents.send('event:new-message', {
      ...payload,
      timestamp: Date.now(),
    });
  });

  // --- SESSION_REVOKED: 会话被吊销 ---
  client.on(WSMessageType.SESSION_REVOKED, (payload: SessionRevokedPayload) => {
    log.debug('会话被吊销:', payload);
    // 吊销后该会话的上传不能继续写入磁盘
    if (payload.sessionId) {
      abortUploadsFor(
        (transfer) => transfer.sessionId === payload.sessionId,
        '会话已吊销，上传已取消',
      );
    }
    mainWindow?.webContents.send('event:session-revoked', payload);
  });
}

// Test-only: clear all transfer state between tests to prevent cross-test pollution
export function resetUploadTransfersForTests(): void {
  for (const transfer of uploadTransfers.values()) {
    clearTimeout(transfer.timer);
    transfer.writeStream?.destroy();
  }
  uploadTransfers.clear();
}
