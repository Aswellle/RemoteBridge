/**
 * 下载 Source Router
 *
 * 同一份下载数据有两个来源：
 * - `p2p`：rb-file-v1 DataChannel（Host 已验证授权句柄）；
 * - `relay-http`：现有 `/proxy/resource/:resourceId` Relay 代理。
 *
 * 路由规则：
 * 1. 有 P2P 句柄且通道可用时优先 P2P；
 * 2. P2P 启动/传输失败时保留 sink 已确认写入的字节，用 Range + If-Range
 *    继续 HTTP；没有 ETag/Last-Modified 时丢弃已收片段从头下载；
 * 3. P2P 已收满声明字节但只丢了 COMPLETE 控制消息时，按成功处理
 *    （字节已通过首帧 ETag 与总长度校验）；
 * 4. 用户取消不触发回退。
 *
 * 下载管理器负责 store 状态与重新授权；本模块只搬字节并返回实际 transport。
 */
import { TransferSession, TransferState } from '@remotebridge/shared';
import type { P2pDownloadResult } from '../peer/p2p-transfer';
import type { DownloadSink } from './download-sink';

export type DownloadTransport = 'p2p' | 'relay-http';

export interface P2pDownloadSource {
  download(params: {
    transferId: string;
    p2pHandle: string;
    rangeStart?: number;
    expectedEtag?: string;
    expectedSize?: number;
    signal: AbortSignal;
    write: (chunk: Uint8Array) => Promise<void>;
  }): Promise<P2pDownloadResult>;
}

export interface DownloadProgress {
  transferredBytes: number;
  totalBytes: number;
  speed?: number;
}

export interface RunDownloadRequest {
  downloadId: string;
  proxyUrl: string;
  sink: DownloadSink;
  signal: AbortSignal;
  fileSize: number;
  etag?: string;
  lastModified?: string;
  /** 提供时先尝试 P2P；失败后自动回退 HTTP */
  p2p?: {
    handle: string;
    source: P2pDownloadSource;
  };
  onProgress: (progress: DownloadProgress) => void;
  /** P2P 失败、即将改走 Relay HTTP 时通知上层展示 fallback 原因 */
  onFallback?: (reason: string) => void;
  /** 可选：观察统一状态机快照（路径切换、状态与续传点） */
  onSessionUpdate?: (snapshot: ReturnType<TransferSession['snapshot']>) => void;
}

export interface RunDownloadResult {
  transport: DownloadTransport;
  fallbackReason?: string;
  /** 完整文件大小（可能来自 Content-Range/Length） */
  totalBytes: number;
  /** 实际写入 sink 的字节数 */
  receivedBytes: number;
}

const RESOURCE_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

export class DownloadRangeMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DownloadRangeMismatchError';
  }
}

export async function runDownload(request: RunDownloadRequest): Promise<RunDownloadResult> {
  let fallbackReason: string | undefined;

  // 统一状态机：P2P 与 HTTP 回退共用同一份状态与续传点，
  // 任一路径切换都不会丢已确认写入的 offset。
  const session = new TransferSession({
    transferId: request.downloadId,
    direction: 'download',
    path: request.p2p ? 'webrtc-direct' : 'http-range',
    totalBytes: request.fileSize,
  });
  const publish = () => request.onSessionUpdate?.(session.snapshot());
  session.transition(TransferState.ACCEPTED);
  publish();

  if (request.p2p) {
    session.transition(TransferState.STREAMING);
    publish();
    try {
      const result = await downloadViaP2p(request);
      session.recordProgress(result.bytesWritten);
      session.transition(TransferState.COMPLETED);
      publish();
      return {
        transport: 'p2p',
        totalBytes: result.totalBytes || request.fileSize,
        receivedBytes: result.bytesWritten,
      };
    } catch (err) {
      if (request.signal.aborted) {
        session.transition(TransferState.CANCELLED);
        publish();
        throw err;
      }
      fallbackReason = err instanceof Error ? err.message : 'P2P 下载失败';

      // P2P 已把全部字节写入 sink，只是 COMPLETE 控制消息丢失：
      // 首帧 ETag 与总长度已在 P2P 客户端校验过，按成功处理。
      const expected = request.fileSize;
      if (expected > 0 && request.sink.bytesWritten === expected) {
        session.recordProgress(expected);
        session.transition(TransferState.COMPLETED);
        publish();
        return {
          transport: 'p2p',
          totalBytes: expected,
          receivedBytes: expected,
        };
      }

      // 没有文件身份校验器时，已收片段不能与新响应拼接
      if (request.sink.bytesWritten > 0 && !request.etag && !request.lastModified) {
        await request.sink.reset();
      }
      // 回退：保留已确认写入 sink 的字节作为新的续传点。sink 内容就是
      // 后续 Range 续传的依据，因此这里同时作为 durableOffset 记录。
      session.switchPath('http-range', { reason: fallbackReason });
      if (request.sink.bytesWritten > 0) {
        session.recordProgress(request.sink.bytesWritten, request.sink.bytesWritten);
      }
      publish();
      request.onFallback?.(fallbackReason);
    }
  } else {
    session.transition(TransferState.STREAMING);
    publish();
  }

  try {
    const http = await downloadViaHttp(request, fallbackReason);
    session.recordProgress(http.receivedBytes);
    session.transition(TransferState.COMPLETED);
    publish();
    return http;
  } catch (err) {
    if (request.signal.aborted) {
      session.transition(TransferState.CANCELLED);
    } else {
      session.transition(TransferState.FAILED, {
        errorCode: err instanceof Error ? err.name : 'DOWNLOAD_FAILED',
      });
    }
    publish();
    throw err;
  }
}

async function downloadViaP2p(request: RunDownloadRequest): Promise<P2pDownloadResult> {
  const p2p = request.p2p!;
  const offset = request.sink.bytesWritten;
  return p2p.source.download({
    transferId: request.downloadId,
    p2pHandle: p2p.handle,
    ...(offset > 0 ? { rangeStart: offset } : {}),
    ...(request.etag ? { expectedEtag: request.etag } : {}),
    ...(request.fileSize > 0 ? { expectedSize: request.fileSize } : {}),
    signal: request.signal,
    write: (chunk) => request.sink.write(chunk),
  });
}

async function downloadViaHttp(
  request: RunDownloadRequest,
  fallbackReason: string | undefined,
): Promise<RunDownloadResult> {
  const { sink, signal } = request;
  const headers: Record<string, string> = {};
  const validator = request.etag ?? request.lastModified;
  const initialWritten = sink.bytesWritten;
  if (initialWritten > 0 && validator) {
    headers['Range'] = `bytes=${initialWritten}-`;
    // If-Range 让服务器在文件已变化时返回完整 200，而不是新文件的错误区间
    headers['If-Range'] = validator;
  }

  // httpOnly cookie 认证（02a-S11）：credentials:'include' 自动携带 rb_access cookie
  const response = await fetch(request.proxyUrl, { credentials: 'include', signal, headers });

  if (response.status === 416) {
    // 起点已到文件末尾：只有在本地恰好收满时才视为完成
    if (initialWritten > 0 && initialWritten === request.fileSize) {
      return {
        transport: 'relay-http',
        ...(fallbackReason ? { fallbackReason } : {}),
        totalBytes: request.fileSize,
        receivedBytes: initialWritten,
      };
    }
    throw new DownloadRangeMismatchError('HTTP 416');
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  let totalBytes = request.fileSize;
  const contentRange = response.headers.get('content-range');
  if (response.status === 206) {
    const match = RESOURCE_RANGE.exec(contentRange ?? '');
    const start = match ? parseInt(match[1], 10) : NaN;
    if (!match || !Number.isFinite(start) || start !== sink.bytesWritten) {
      // 服务器给的区间与本地累计不一致，拼接会产生错误文件
      throw new DownloadRangeMismatchError('服务端返回的 Range 与已下载内容不匹配');
    }
    if (match[3] !== '*') {
      const rangeTotal = parseInt(match[3], 10);
      if (Number.isFinite(rangeTotal) && rangeTotal > 0) {
        // 授权时已知大小是权威值：响应声明的总大小变化说明文件被替换/截断
        if (request.fileSize > 0 && rangeTotal !== request.fileSize) {
          throw new DownloadRangeMismatchError('响应文件大小与授权不一致');
        }
        totalBytes = rangeTotal;
      }
    }
  } else {
    // 200：完整响应（首次下载，或 If-Range 不匹配导致服务器忽略 Range）
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > 0) {
      if (request.fileSize > 0 && declared !== request.fileSize) {
        throw new DownloadRangeMismatchError('响应文件大小与授权不一致');
      }
      totalBytes = declared;
    }
    if (sink.bytesWritten > 0) await sink.reset();
  }

  if (totalBytes > 0) {
    request.onProgress({ transferredBytes: sink.bytesWritten, totalBytes });
  }

  // 无 body reader（极旧浏览器）时退化为一次性 blob
  if (!response.body) {
    const blob = await response.blob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await sink.write(bytes);
    const received = sink.bytesWritten;
    return {
      transport: 'relay-http',
      ...(fallbackReason ? { fallbackReason } : {}),
      totalBytes: totalBytes || received,
      receivedBytes: received,
    };
  }

  const reader = response.body.getReader();
  const startedAt = performance.now();
  let lastUpdate = 0;
  let speed: number | undefined;

  for (;;) {
    if (signal.aborted) {
      throw new DOMException('下载已取消', 'AbortError');
    }
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      await sink.write(value);
    }

    // 节流：每 200ms 回写一次进度，避免高频 setState
    const now = performance.now();
    if (now - lastUpdate > 200) {
      lastUpdate = now;
      const elapsed = (now - startedAt) / 1000;
      speed = elapsed > 0 ? (sink.bytesWritten - initialWritten) / elapsed : 0;
      request.onProgress({
        transferredBytes: sink.bytesWritten,
        totalBytes,
        speed,
      });
    }
  }

  return {
    transport: 'relay-http',
    ...(fallbackReason ? { fallbackReason } : {}),
    totalBytes,
    receivedBytes: sink.bytesWritten,
  };
}
