import Fastify, { FastifyRequest, FastifyReply } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { open } from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import path from 'path';
import {
  buildFileEtag,
  parseRangeHeader,
  shouldHonorIfRange,
  validateRangeAgainstSize,
} from '@remotebridge/shared';
import { validateDownloadToken, consumeDownloadToken } from './token-manager';
import { validatePath, validatePathTOCTOU } from '../security/path-guard';
import { db } from '../db/client';
import log from '../logger';

// ===== 本地文件服务器 =====
let fileServer: ReturnType<typeof Fastify> | null = null;
let fileServerPort = 0;

// ===== 扩展名 → MIME（HTTP 预览端点与 WS 文件隧道共用） =====
const CONTENT_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  ts: 'application/javascript; charset=utf-8',
  tsx: 'application/javascript; charset=utf-8',
  jsx: 'application/javascript; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  rb: 'text/x-ruby; charset=utf-8',
  go: 'text/x-go; charset=utf-8',
  rs: 'text/x-rust; charset=utf-8',
  java: 'text/x-java; charset=utf-8',
  c: 'text/x-c; charset=utf-8',
  cpp: 'text/x-c++src; charset=utf-8',
  h: 'text/x-c; charset=utf-8',
  sql: 'application/sql; charset=utf-8',
  sh: 'application/x-sh; charset=utf-8',
};

// Node 把重复头解析成数组；If-Range 只接受单个校验器，取第一个即可
function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function getContentTypeForExt(ext: string): string {
  return CONTENT_TYPES[ext.toLowerCase()] || 'application/octet-stream';
}

// ===== 活跃内容隔离（PR-05）=====
// 这些扩展名的文件可能包含可执行内容（HTML/SVG），必须强制下载，不得内联预览
const ACTIVE_CONTENT_EXTS: Record<string, true> = {
  html: true,
  htm: true,
  xhtml: true,
  svg: true,
};

// ===== 启动文件服务器 =====
export async function startFileServer(): Promise<number> {
  if (fileServer) {
    return fileServerPort;
  }

  fileServer = Fastify({
    logger: false, // 安静模式
  });

  // 本机回环文件服务器同样限制请求频率：令牌校验与文件访问此前没有任何上限。
  await fileServer.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    errorResponseBuilder: () => ({ statusCode: 429, error: 'Too many requests' }),
  });

  // --- GET /download ---
  // 文件下载端点
  fileServer.get('/download', async (request: FastifyRequest, reply: FastifyReply) => {
    const { token } = request.query as { token: string };

    if (!token) {
      return reply.code(400).send({ error: 'Missing token' });
    }

    // 1. 验证 token
    const validation = validateDownloadToken(token);
    if (!validation.valid || !validation.token) {
      return reply.code(401).send({ error: validation.reason });
    }

    const { filePath, clientId } = validation.token;

    // 2. 二次安全校验（防止 token 被伪造）
    const allowedDirs = db.getAllowedDirectories();
    const pathValidation = validatePath(filePath, allowedDirs as any);

    if (!pathValidation.allowed) {
      return reply.code(403).send({ error: 'Access denied' });
    }

    // 3. 打开文件后再做最终校验：路径检查无法覆盖 open 与 read 之间的替换窗口，
    //    因此对已打开的句柄做 TOCTOU 校验，并始终使用同一个句柄读取。
    let handle: FileHandle;
    try {
      handle = await open(filePath, 'r');
    } catch {
      return reply.code(404).send({ error: 'File not found' });
    }

    try {
      if (!(await validatePathTOCTOU(handle.fd, allowedDirs as any))) {
        await handle.close();
        return reply.code(403).send({ error: 'Access denied' });
      }

      let stat: Awaited<ReturnType<FileHandle['stat']>>;
      try {
        stat = await handle.stat();
      } catch {
        await handle.close();
        return reply.code(404).send({ error: 'File not found' });
      }
      if (!stat.isFile()) {
        await handle.close();
        return reply.code(403).send({ error: 'Not a regular file' });
      }

      // 4. 文件已确认存在且通过句柄校验，再消耗 token（SEC-M1 + PERF-M1）。
      //    原子条件更新：并发请求只有一方能消费成功，另一方拒绝
      if (!consumeDownloadToken(token)) {
        await handle.close();
        return reply.code(401).send({ error: 'TOKEN_USED' });
      }

      // 5. 写访问日志
      db.insertAccessLog({
        clientId,
        action: 'DOWNLOAD',
        path: filePath,
        status: 'OK',
      });

      const fileName = path.basename(filePath);
      const rangeHeader = request.headers.range;

      // 6. 设置响应头（ETag/Last-Modified 同时用作 If-Range 校验基准）
      const etag = buildFileEtag(stat.size, stat.mtimeMs);
      const lastModified = stat.mtime.toUTCString();
      reply.header('ETag', etag);
      reply.header('Last-Modified', lastModified);
      reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      reply.header('Accept-Ranges', 'bytes');
      // 文件在两次请求之间发生变化时忽略 Range，改为完整 200 响应，
      // 避免把两个版本的片段拼成“看似完整”的文件
      const effectiveRangeHeader = shouldHonorIfRange(
        singleHeader(request.headers['if-range']),
        etag,
        lastModified,
      )
        ? rangeHeader
        : undefined;
      if (effectiveRangeHeader) {
        // Range 请求（断点续传）：统一使用 shared 解析，语义与 Relay 代理一致
        const range = parseRangeHeader(effectiveRangeHeader);
        if (!range || validateRangeAgainstSize(range, stat.size)) {
          await handle.close();
          reply.code(416);
          reply.header('Content-Range', `bytes */${stat.size}`);
          return reply.send({ error: 'Invalid Range header' });
        }
        const start = range.start;
        // RFC 9110 §14.1.2：end 超界按「到末尾」截断
        const end = Math.min(range.end ?? stat.size - 1, stat.size - 1);
        const chunkSize = end - start + 1;

        reply.code(206);
        reply.header('Content-Type', 'application/octet-stream');
        reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        reply.header('Content-Length', chunkSize);
        // PR-05: 安全响应头
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Referrer-Policy', 'no-referrer');
        reply.header('Content-Security-Policy', 'sandbox');

        return reply.send(handle.createReadStream({ start, end, autoClose: true }));
      } else {
        // 完整文件
        // PR-05: 安全响应头
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Referrer-Policy', 'no-referrer');
        reply.header('Content-Security-Policy', 'sandbox');
        reply.header('Content-Length', stat.size);
        return reply.send(handle.createReadStream({ autoClose: true }));
      }
    } catch (err) {
      // 流已交给 Fastify 时由 autoClose 关闭句柄；这里只清理早退/异常路径
      await handle.close().catch(() => {});
      throw err;
    }
  });

  // --- GET /preview ---
  // 文件预览端点
  fileServer.get('/preview', async (request: FastifyRequest, reply: FastifyReply) => {
    const { token } = request.query as { token: string };

    if (!token) {
      return reply.code(400).send({ error: 'Missing token' });
    }

    // 1. 验证 token
    const validation = validateDownloadToken(token);
    if (!validation.valid || !validation.token) {
      return reply.code(401).send({ error: validation.reason });
    }

    const { filePath, clientId } = validation.token;

    // 2. 安全校验
    const allowedDirs = db.getAllowedDirectories();
    const pathValidation = validatePath(filePath, allowedDirs as any);

    if (!pathValidation.allowed) {
      return reply.code(403).send({ error: 'Access denied' });
    }

    // 3. 打开文件后再做最终校验：路径检查无法覆盖 open 与 read 之间的替换窗口，
    //    因此对已打开的句柄做 TOCTOU 校验，并始终使用同一个句柄读取。
    let handle: FileHandle;
    try {
      handle = await open(filePath, 'r');
    } catch {
      return reply.code(404).send({ error: 'File not found' });
    }

    try {
      if (!(await validatePathTOCTOU(handle.fd, allowedDirs as any))) {
        await handle.close();
        return reply.code(403).send({ error: 'Access denied' });
      }

      let stat: Awaited<ReturnType<FileHandle['stat']>>;
      try {
        stat = await handle.stat();
      } catch {
        await handle.close();
        return reply.code(404).send({ error: 'File not found' });
      }
      if (!stat.isFile()) {
        await handle.close();
        return reply.code(403).send({ error: 'Not a regular file' });
      }

      // 4. 文件已确认存在且通过句柄校验，再消耗 token（SEC-M1 + PERF-M1）。
      //    原子条件更新：并发请求只有一方能消费成功，另一方拒绝
      if (!consumeDownloadToken(token)) {
        await handle.close();
        return reply.code(401).send({ error: 'TOKEN_USED' });
      }

      // 5. 写访问日志
      db.insertAccessLog({
        clientId,
        action: 'PREVIEW',
        path: filePath,
        status: 'OK',
      });
      const fileName = path.basename(filePath);
      const ext = path.extname(fileName).slice(1).toLowerCase();
      const rangeHeader = request.headers.range;

      // 6. 校验器先于 Range 解析写入响应头；If-Range 不匹配时按完整响应处理
      const etag = buildFileEtag(stat.size, stat.mtimeMs);
      const lastModified = stat.mtime.toUTCString();
      reply.header('ETag', etag);
      reply.header('Last-Modified', lastModified);
      const effectiveRangeHeader = shouldHonorIfRange(
        singleHeader(request.headers['if-range']),
        etag,
        lastModified,
      )
        ? rangeHeader
        : undefined;

      // 7. 支持 Range 请求（用于大文本文件分段加载）
      if (effectiveRangeHeader) {
        // Range 请求：统一使用 shared 解析，语义与 Relay 代理一致
        const range = parseRangeHeader(effectiveRangeHeader);
        if (!range || validateRangeAgainstSize(range, stat.size)) {
          await handle.close();
          reply.code(416);
          reply.header('Content-Range', `bytes */${stat.size}`);
          return reply.send({ error: 'Invalid Range header' });
        }
        const start = range.start;
        // RFC 9110 §14.1.2：end 超界按「到末尾」截断
        const end = Math.min(range.end ?? stat.size - 1, stat.size - 1);
        const chunkSize = end - start + 1;

        reply.code(206);
        reply.header('Content-Type', ACTIVE_CONTENT_EXTS[ext] === true ? 'application/octet-stream' : getContentTypeForExt(ext));
        reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        reply.header('Content-Length', chunkSize);
        // PR-05: 安全响应头
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Referrer-Policy', 'no-referrer');
        reply.header('Content-Security-Policy', 'sandbox');

        return reply.send(handle.createReadStream({ start, end, autoClose: true }));
      }

      // 8. 设置 Content-Type / Content-Disposition（无 Range）
      if (ACTIVE_CONTENT_EXTS[ext] === true) {
        reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
        reply.header('Content-Type', 'application/octet-stream');
      } else {
        reply.header('Content-Type', getContentTypeForExt(ext));
      }
      reply.header('Accept-Ranges', 'bytes');
      reply.header('Cache-Control', 'no-store'); // 预览内容不缓存
      // PR-05: 安全响应头
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      reply.header('Content-Security-Policy', 'sandbox');
      reply.header('Content-Length', stat.size);
      return reply.send(handle.createReadStream({ autoClose: true }));
    } catch (err) {
      // 流已交给 Fastify 时由 autoClose 关闭句柄；这里只清理早退/异常路径
      await handle.close().catch(() => {});
      throw err;
    }
  });

  // 启动服务器（仅监听本地）
  await fileServer.listen({ host: '127.0.0.1', port: 0 });
  const address = fileServer.server.address();
  fileServerPort = typeof address === 'object' && address ? address.port : 0;

  log.info(`本地文件服务器启动于 http://127.0.0.1:${fileServerPort}`);
  return fileServerPort;
}

// ===== 停止文件服务器 =====
export async function stopFileServer(): Promise<void> {
  if (fileServer) {
    await fileServer.close();
    fileServer = null;
    fileServerPort = 0;
  }
}

// ===== 获取文件服务器端口 =====
// ===== 检查文件服务器是否运行 =====
export function isFileServerRunning(): boolean {
  return fileServer !== null;
}

// ===== 获取文件服务器端口 =====
export function getFileServerPort(): number {
  return fileServerPort;
}
