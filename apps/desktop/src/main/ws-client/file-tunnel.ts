import fs from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import path from 'path';
import { WSMessageType, encodeFileChunkFrame, validateRangeAgainstSize } from '@remotebridge/shared';
import type { CmdFetchFilePayload, CmdCancelTransferPayload } from '@remotebridge/shared';
import { getRelayClient } from './client';
import { RelayWsTransferTransport } from './relay-ws-transport';
import { streamFileRange } from '../transfer/file-stream';
import db from '../db/client';
import { validatePath, validatePathTOCTOU } from '../security/path-guard';
import { logAccess } from '../security/audit-logger';
import { validateDownloadToken, markTokenUsed } from '../file-server/token-manager';
import { getContentTypeForExt } from '../file-server/server';
import log from '../logger';

// ===== 分块/背压配置 =====
// 256KB 原始数据，二进制帧（P1-12）下加上固定头部直接发送，无 base64 膨胀
const CHUNK_SIZE = 256 * 1024;
// WS 发送缓冲超过 4MB 时暂停读盘，等 Relay 消化
const BACKPRESSURE_HIGH_WATER = 4 * 1024 * 1024;
const BACKPRESSURE_POLL_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ===== P0-02: Per-transfer AbortController registry =====
// Maps transferId -> AbortController so CMD_CANCEL_TRANSFER can stop the disk read.
const transferControllers = new Map<string, AbortController>();

function registerTransferController(transferId: string, controller: AbortController): void {
  transferControllers.set(transferId, controller);
}

function unregisterTransferController(transferId: string): void {
  transferControllers.delete(transferId);
}

function abortTransfer(transferId: string): boolean {
  const controller = transferControllers.get(transferId);
  if (!controller) return false;
  controller.abort();
  transferControllers.delete(transferId);
  return true;
}

// ===== CMD_FETCH_FILE: Relay 代理请求经 WS 隧道拉取文件 =====
// Host 的文件服务器只监听 127.0.0.1，Relay（跨 NAT）无法 HTTP 直连，
// 文件内容必须借道这条出站 WS 连接分块回传。
// 令牌沿用下载/预览令牌：单次使用语义由这里的 markTokenUsed 保证。
export function setupFileTunnelHandler(): void {
  const client = getRelayClient();
  if (!client) return;

  client.on(WSMessageType.CMD_FETCH_FILE, async (rawPayload: unknown) => {
    const payload = rawPayload as CmdFetchFilePayload;
    const { transferId, token, rangeStart, rangeEnd } = payload;

    const sendError = (code: string, message: string) => {
      client.send({
        type: WSMessageType.RESP_FILE_ERROR,
        payload: { transferId, code, message },
        timestamp: Date.now(),
      });
    };

    // P0-02: Create AbortController for this transfer
    const abortController = new AbortController();
    registerTransferController(transferId, abortController);

    // 文件数据统一经 TransferTransport 发送；Legacy Relay 适配器共享控制连接，
    // close() 只解除订阅，不会断开 RelayClient。
    const transport = new RelayWsTransferTransport(client, { sessionId: '' });

    // TOCTOU: 句柄在读取流结束后关闭；早退/异常路径由 cleanup 兜底关闭
    let handle: FileHandle | null = null;
    const cleanup = () => {
      unregisterTransferController(transferId);
      void transport.close('file tunnel finished');
      if (handle) {
        const toClose = handle;
        handle = null;
        void toClose.close().catch(() => {});
      }
    };

    try {
      // 1. 验证令牌（单次使用、30 分钟过期；clientId 由 Relay 注入，校验令牌绑定）
      const validation = validateDownloadToken(token, payload.clientId);
      if (!validation.valid || !validation.token) {
        sendError('INVALID_TOKEN', validation.reason || '令牌无效或已过期');
        cleanup();
        return;
      }
      const { filePath, clientId } = validation.token;

      // 2. 二次安全校验（与 HTTP 文件服务器相同：防伪造令牌指向白名单外路径）
      const allowedDirs = db.getAllowedDirectories();
      const pathValidation = validatePath(filePath, allowedDirs as any);
      if (!pathValidation.allowed) {
        sendError('PATH_FORBIDDEN', '路径不在白名单中');
        cleanup();
        return;
      }

      // 3. 消费令牌
      markTokenUsed(token);

      // 4. 打开文件并做句柄级校验（TOCTOU）：校验与读取必须使用同一句柄，
      //    不能在 open 之后重新按路径打开。
      let openedHandle: FileHandle;
      try {
        openedHandle = await fs.open(filePath, 'r');
        handle = openedHandle;
      } catch {
        sendError('FS_ERROR', '文件系统访问失败');
        cleanup();
        return;
      }

      if (!(await validatePathTOCTOU(openedHandle.fd, allowedDirs as any))) {
        sendError('PATH_FORBIDDEN', '路径不在白名单中');
        cleanup();
        return;
      }

      // 5. 计算字节范围（含端点）
      const stat = await openedHandle.stat();
      if (!stat.isFile()) {
        sendError('PATH_FORBIDDEN', '不是常规文件');
        cleanup();
        return;
      }
      const totalSize = stat.size;

      // Range 校验统一复用 shared，与 Relay 代理/本地文件服务器保持同一组边界语义
      if (rangeStart != null || rangeEnd != null) {
        const range = { start: rangeStart ?? 0, end: rangeEnd };
        if (range.start < 0 || (range.end != null && range.end < range.start)) {
          sendError('INVALID_RANGE', 'Range end < start');
          cleanup();
          return;
        }
        if (validateRangeAgainstSize(range, totalSize)) {
          sendError('INVALID_RANGE', 'Range 超出文件大小');
          cleanup();
          return;
        }
      }

      const start = rangeStart != null ? rangeStart : 0;
      // RFC 9110 §14.1.2：end 超界按「到末尾」截断
      const end = rangeEnd != null ? Math.min(rangeEnd, totalSize - 1) : totalSize - 1;

      const ext = path.extname(filePath).slice(1).toLowerCase();
      const contentType = getContentTypeForExt(ext);
      const fileName = path.basename(filePath);

      await logAccess({ clientId, action: 'TUNNEL_FETCH', path: filePath, status: 'OK' });

      // 5. 空文件：单帧 eof
      if (totalSize === 0) {
        const frame = encodeFileChunkFrame(
          { transferId, seq: 0, eof: true, totalSize: 0, rangeStart: 0, rangeEnd: 0, contentType, fileName },
          Buffer.alloc(0),
        );
        await transport.sendFrame(frame).catch(() => {});
        cleanup();
        return;
      }

      // 6. 流式读取并分块回传（读取循环与具体传输解耦，供后续 DataChannel 复用）
      const rangeLength = end - start + 1;
      const result = await streamFileRange({
        handle: openedHandle,
        start,
        end,
        chunkSize: CHUNK_SIZE,
        signal: abortController.signal,
        beforeChunk: async () => {
          // 背压：等待发送缓冲降到水位线下，避免大文件全堆在内存里
          while (transport.getBufferedAmount() > BACKPRESSURE_HIGH_WATER) {
            if (!transport.isOpen() || abortController.signal.aborted) {
              return false;
            }
            await sleep(BACKPRESSURE_POLL_MS);
          }
          return !abortController.signal.aborted;
        },
        sendChunk: async (chunk, meta) => {
          const frame = encodeFileChunkFrame(
            {
              transferId,
              seq: meta.seq,
              eof: meta.eof,
              ...(meta.seq === 0
                ? { totalSize, rangeStart: start, rangeEnd: end, contentType, fileName }
                : {}),
            },
            chunk,
          );
          try {
            await transport.sendFrame(frame);
            return true;
          } catch {
            return false;
          }
        },
      });

      // 文件比声明短（传输中被截断等）：流已耗尽但 eof 帧未发出，对端会一直
      // 等待剩余分块直至超时——发 RESP_FILE_ERROR 让代理侧立即失败
      // （二进制 codec 没有 error 位，JSON 错误消息是既有的错误通道）
      // 发送端已不可用（断开/取消）时不发，避免向已关闭连接写错误消息。
      if (!result.sendFailed && result.sentBytes < rangeLength) {
        log.warn(`文件隧道流提前结束: transferId=${transferId}, sent=${result.sentBytes}/${rangeLength}`);
        client.send({
          type: WSMessageType.RESP_FILE_ERROR,
          payload: { transferId, code: 'TRUNCATED', message: `文件在传输中被截断（已发送 ${result.sentBytes}/${rangeLength} 字节）` },
          timestamp: Date.now(),
        });
      }

      cleanup();
    } catch (err) {
      // P0-02: Don't log as error if this was an intentional cancel
      if (abortController.signal.aborted) {
        log.info('文件隧道传输已取消:', transferId);
      } else {
        log.error('文件隧道读取失败:', err);
        sendError('FS_ERROR', '文件系统访问失败');
      }
      cleanup();
    }
  });

  // P0-02: CMD_CANCEL_TRANSFER handler
  client.on(WSMessageType.CMD_CANCEL_TRANSFER, (rawPayload: unknown) => {
    const payload = rawPayload as CmdCancelTransferPayload;
    if (!payload.transferId) return;
    const aborted = abortTransfer(payload.transferId);
    if (aborted) {
      log.info('传输已取消:', payload.transferId, payload.reason || '');
    }
  });
}

// For tests / observability
export function activeTransferControllerCount(): number {
  return transferControllers.size;
}
