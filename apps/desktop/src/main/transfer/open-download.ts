/**
 * Host 下载文件授权与打开（transport-neutral）
 *
 * Legacy WS 文件隧道与 P2P DataChannel 下载共用同一安全链路：
 * DownloadToken（单次、clientId 绑定）→ 白名单 → 消费令牌 → open →
 * 句柄级 TOCTOU → 常规文件检查 → Range 校验。
 *
 * 返回的 FileHandle 由调用方负责读取和关闭；本模块不做任何网络发送。
 */
import fs from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import path from 'path';
import { buildFileEtag, validateRangeAgainstSize } from '@remotebridge/shared';
import db from '../db/client';
import { validatePath, validatePathTOCTOU } from '../security/path-guard';
import { logAccess } from '../security/audit-logger';
import { validateDownloadToken, consumeDownloadToken } from '../file-server/token-manager';
import { getContentTypeForExt } from '../file-server/server';

export type OpenDownloadAction = 'TUNNEL_FETCH' | 'P2P_FETCH';

export interface OpenDownloadParams {
  token: string;
  clientId?: string;
  rangeStart?: number;
  rangeEnd?: number;
  action: OpenDownloadAction;
}

export type OpenDownloadResult =
  | {
    ok: true;
    handle: FileHandle;
    filePath: string;
    clientId: string;
    totalSize: number;
    start: number;
    end: number;
    contentType: string;
    fileName: string;
    /** 与 RESP_DOWNLOAD_READY / HTTP 文件服务一致的强 ETag */
    etag: string;
  }
  | {
    ok: false;
    code: string;
    message: string;
  };

export async function openAuthorizedDownload(
  params: OpenDownloadParams,
): Promise<OpenDownloadResult> {
  const validation = validateDownloadToken(params.token, params.clientId);
  if (!validation.valid || !validation.token) {
    return { ok: false, code: 'INVALID_TOKEN', message: validation.reason || '令牌无效或已过期' };
  }
  const { filePath, clientId } = validation.token;

  const allowedDirs = db.getAllowedDirectories();
  const pathValidation = validatePath(filePath, allowedDirs as any);
  if (!pathValidation.allowed) {
    return { ok: false, code: 'PATH_FORBIDDEN', message: '路径不在白名单中' };
  }

  // 原子单次消费：并发两请求（例如隧道与 P2P 同时打开同一令牌）只有一个能通过
  if (!consumeDownloadToken(params.token, clientId)) {
    return { ok: false, code: 'TOKEN_USED', message: '令牌已被使用' };
  }

  let handle: FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch {
    return { ok: false, code: 'FS_ERROR', message: '文件系统访问失败' };
  }

  const closeOnError = async (): Promise<void> => {
    await handle.close().catch(() => {});
  };

  if (!(await validatePathTOCTOU(handle.fd, allowedDirs as any))) {
    await closeOnError();
    return { ok: false, code: 'PATH_FORBIDDEN', message: '路径不在白名单中' };
  }

  let stat;
  try {
    stat = await handle.stat();
  } catch {
    await closeOnError();
    return { ok: false, code: 'FS_ERROR', message: '文件系统访问失败' };
  }
  if (!stat.isFile()) {
    await closeOnError();
    return { ok: false, code: 'PATH_FORBIDDEN', message: '不是常规文件' };
  }
  const totalSize = stat.size;

  const { rangeStart, rangeEnd } = params;
  if (rangeStart != null || rangeEnd != null) {
    const range = { start: rangeStart ?? 0, end: rangeEnd };
    if (range.start < 0 || (range.end != null && range.end < range.start)) {
      await closeOnError();
      return { ok: false, code: 'INVALID_RANGE', message: 'Range end < start' };
    }
    if (validateRangeAgainstSize(range, totalSize)) {
      await closeOnError();
      return { ok: false, code: 'INVALID_RANGE', message: 'Range 超出文件大小' };
    }
  }

  const start = rangeStart != null ? rangeStart : 0;
  // RFC 9110 §14.1.2：end 超界按「到末尾」截断
  const end = rangeEnd != null ? Math.min(rangeEnd, totalSize - 1) : totalSize - 1;

  const ext = path.extname(filePath).slice(1).toLowerCase();
  const contentType = getContentTypeForExt(ext);
  const fileName = path.basename(filePath);
  const etag = buildFileEtag(stat.size, stat.mtimeMs);

  // 访问日志是 fire-and-forget：Relay 审计上报最长 5s 超时，不能阻塞下载/隧道启动
  void logAccess({ clientId, action: params.action, path: filePath, status: 'OK' }).catch(() => {});

  return {
    ok: true,
    handle,
    filePath,
    clientId,
    totalSize,
    start,
    end,
    contentType,
    fileName,
    etag,
  };
}
