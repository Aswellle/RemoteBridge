'use client';

import { toast } from 'sonner';
import type { RespDownloadReadyPayload, RespDownloadErrorPayload } from '@remotebridge/shared';
import { useAppStore } from '@/store/app-store';
import { RELAY_API_URL as RELAY_API_BASE } from './env';
import { logger } from './logger';

/**
 * 下载响应的全局唯一处理器，由 useWebSocket 的共享消息循环调用。
 *
 * RESP_DOWNLOAD_* 必须且只能在这里消费：多处监听会导致同一响应触发多次下载，
 * 且 Host 返回的 downloadUrl 是它本机文件服务器的 127.0.0.1 地址，
 * 任何绕过代理改写直接使用该地址的路径在远程访问时都会失败。
 * 链路：store.requestDownload 发请求 → 这里消费响应并回写进度 → DownloadPanel 纯展示。
 */

// ===== 下载中止控制器 =====
// 每个进行中的流式下载对应一个 AbortController，便于取消（用户离开页面/关闭预览时中止 fetch）。
const downloadControllers = new Map<string, AbortController>();

/**
 * 一次下载在多次 HTTP 请求之间的累计状态。
 *
 * 下载资源是一次性授权：连接中断后必须重新走 CMD_REQUEST_DOWNLOAD 换取新的
 * resourceId，才能用 Range 接着下载。这里保存已收到的字节和文件身份校验器，
 * 只有 ETag 未变化时才允许拼接旧数据。
 */
interface ResumeState {
  chunks: Uint8Array[];
  received: number;
  /** 最新响应声明的完整文件大小（Content-Range / Content-Length） */
  expectedSize: number;
  etag?: string;
  lastModified?: string;
  /** 已经发起过的续传次数 */
  attempts: number;
  /** 同一 requestId 的响应正在处理中，避免重复 Ready 并发消费 */
  handling: boolean;
  watchdog?: ReturnType<typeof setTimeout>;
}

const resumeStates = new Map<string, ResumeState>();
// 已取消/已失败并被清理的下载：迟到的 RESP_DOWNLOAD_READY 不能把它重新启动
const settledDownloads = new Set<string>();
const MAX_RESUME_ATTEMPTS = 2;
const RESUME_TIMEOUT_MS = 15_000;
// Relay 生成的资源句柄；只接受 URL 安全字符，避免把不受信任的字符串拼进请求 URL
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function clearResumeState(downloadId: string): void {
  const state = resumeStates.get(downloadId);
  if (state?.watchdog) {
    clearTimeout(state.watchdog);
  }
  resumeStates.delete(downloadId);
}

/** 中止指定下载（由 DownloadPanel/预览组件在卸载时调用）。已完成的下载为 no-op。 */
export function cancelDownload(downloadId: string): void {
  const ctrl = downloadControllers.get(downloadId);
  const download = useAppStore.getState().activeDownloads.find((d) => d.id === downloadId);
  const needsClose = !ctrl && download !== undefined && download.status !== 'completed';
  if (ctrl) {
    ctrl.abort();
    downloadControllers.delete(downloadId);
  }
  clearResumeState(downloadId);
  settledDownloads.add(downloadId);
  // 等待 Ready/续传授权期间没有在途 fetch，abort 不会触发 catch，需要直接收尾
  if (needsClose) {
    useAppStore.getState().updateDownload(downloadId, { status: 'error', error: '下载已取消' });
  }
}

/** 中止所有进行中的下载（全局清理时使用）。 */
export function cancelAllDownloads(): void {
  downloadControllers.forEach((ctrl, id) => {
    ctrl.abort();
    clearResumeState(id);
  });
  downloadControllers.clear();
  for (const id of [...resumeStates.keys()]) {
    clearResumeState(id);
    settledDownloads.add(id);
    useAppStore.getState().updateDownload(id, { status: 'error', error: '下载已取消' });
  }
}

function failDownload(downloadId: string, message: string): void {
  clearResumeState(downloadId);
  settledDownloads.add(downloadId);
  const ctrl = downloadControllers.get(downloadId);
  if (ctrl) {
    ctrl.abort();
    downloadControllers.delete(downloadId);
  }
  const store = useAppStore.getState();
  const download = store.activeDownloads.find((d) => d.id === downloadId);
  store.updateDownload(downloadId, { status: 'error', error: message });
  if (download) {
    toast.error(`下载失败: ${download.fileName}`, { description: message });
  }
}

// ===== RESP_DOWNLOAD_READY =====
export async function handleDownloadReady(payload: RespDownloadReadyPayload): Promise<void> {
  const store = useAppStore.getState();
  const download = store.activeDownloads.find((d) => d.id === payload.requestId);
  // 不是本标签页发起的请求（或已被清理）——忽略；已完成的下载不再重复消费迟到响应
  if (!download || download.status === 'completed' || settledDownloads.has(download.id)) return;

  const existing = resumeStates.get(download.id);
  if (existing?.handling) {
    // 同一 requestId 的重复 Ready：不并发消费同一份状态
    return;
  }

  const fileName = payload.fileName || download.fileName;
  store.updateDownload(download.id, {
    fileName,
    fileSize: payload.fileSize || existing?.expectedSize || 0,
    status: 'downloading',
  });

  // Host 返回的是它本机文件服务器的地址（127.0.0.1）。浏览器与 Host 不在同一台
  // 机器时该地址不可达，必须改走 Relay 代理（代理会向 Host 转发并流式传回）。
  const isHostLocalUrl = /127\.0\.0\.1|localhost/.test(payload.downloadUrl);

  if (!isHostLocalUrl) {
    // 直连可达的 URL（同机部署等场景）：交给浏览器原生下载，无法在此做完整性校验
    store.updateDownload(download.id, { downloadUrl: payload.downloadUrl });
    if (!anchorDownload(payload.downloadUrl, fileName)) {
      failDownload(download.id, '服务器返回的下载地址不是合法的 http(s) 链接');
      return;
    }
    useAppStore.getState().updateDownload(download.id, {
      status: 'completed',
      progress: 100,
      eta: 0,
    });
    return;
  }

  if (!payload.resourceId || !RESOURCE_ID_PATTERN.test(payload.resourceId)) {
    failDownload(download.id, '服务器响应缺少有效的 resourceId');
    return;
  }

  const controller = new AbortController();
  downloadControllers.set(download.id, controller);

  const state: ResumeState = existing ?? {
    chunks: [],
    received: 0,
    expectedSize: payload.fileSize || 0,
    attempts: 0,
    handling: false,
  };
  state.handling = true;
  if (state.watchdog) {
    clearTimeout(state.watchdog);
    state.watchdog = undefined;
  }

  // 新的一次授权带回了文件当前身份：文件大小或 ETag 变化时，
  // 之前收到的片段不能与新文件拼接，必须从头下载
  const identityChanged =
    state.received > 0 &&
    ((payload.etag !== undefined && state.etag !== undefined && payload.etag !== state.etag) ||
      (payload.fileSize > 0 && state.expectedSize > 0 && payload.fileSize !== state.expectedSize));
  if (identityChanged) {
    state.chunks = [];
    state.received = 0;
  }
  // 没有可用校验器就无法安全续传：丢弃已有片段，改发完整请求
  if (state.received > 0 && !payload.etag && !payload.lastModified) {
    state.chunks = [];
    state.received = 0;
  }
  state.expectedSize = payload.fileSize || state.expectedSize;
  state.etag = payload.etag;
  state.lastModified = payload.lastModified;
  resumeStates.set(download.id, state);

  const proxyUrl = `${RELAY_API_BASE}/proxy/resource/${encodeURIComponent(payload.resourceId)}`;

  try {
    await streamDownload(proxyUrl, state, download.id, controller.signal);

    // 完整性校验：收到的字节必须与服务器声明的完整大小一致，
    // 否则不保存文件——截断的连接不能伪装成下载成功
    if (state.expectedSize > 0 && state.received !== state.expectedSize) {
      throw new IncompleteDownloadError(state.received, state.expectedSize);
    }

    saveBlob(new Blob(state.chunks as BlobPart[]), fileName);
    clearResumeState(download.id);
    useAppStore.getState().updateDownload(download.id, {
      status: 'completed',
      progress: 100,
      eta: 0,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      // 用户主动取消 —— 不弹错误提示，仅标记取消状态
      clearResumeState(download.id);
      useAppStore.getState().updateDownload(download.id, { status: 'error', error: '下载已取消' });
      return;
    }

    // 网络中断 / 连接被重置：已收到部分数据且文件身份可用时，换新授权续传
    const canResume =
      state.received > 0 &&
      (state.etag !== undefined || state.lastModified !== undefined) &&
      state.attempts < MAX_RESUME_ATTEMPTS &&
      !(err instanceof IncompleteDownloadError && state.received >= state.expectedSize);
    if (canResume) {
      state.attempts += 1;
      state.handling = false;
      const dispatched = useAppStore.getState().requestDownloadResume(download.id);
      if (dispatched) {
        useAppStore.getState().updateDownload(download.id, {
          status: 'downloading',
          error: undefined,
        });
        // 续传授权迟迟不回来（Host 掉线/命令丢失）时给出确定结果
        state.watchdog = setTimeout(() => {
          failDownload(download.id, '续传超时，请重新下载');
        }, RESUME_TIMEOUT_MS);
        return;
      }
      // WS 已断开，无法重新申请授权，按失败处理
    }

    const message = err instanceof Error ? err.message : String(err);
    failDownload(download.id, message);
    return;
  } finally {
    state.handling = false;
    downloadControllers.delete(download.id);
  }
}

// ===== RESP_DOWNLOAD_ERROR =====
export function handleDownloadError(payload: RespDownloadErrorPayload): void {
  const store = useAppStore.getState();
  const download = store.activeDownloads.find((d) => d.id === payload.requestId);
  if (!download) return;

  const message = payload.message || '下载请求失败';
  clearResumeState(download.id);
  settledDownloads.add(download.id);
  store.updateDownload(download.id, { status: 'error', error: message });
  toast.error(`下载失败: ${download.fileName}`, { description: message });
}

class IncompleteDownloadError extends Error {
  constructor(received: number, expected: number) {
    super(`下载不完整: received=${received}, expected=${expected}`);
    this.name = 'IncompleteDownloadError';
  }
}

// ===== 流式下载（带进度统计与条件 Range 续传） =====
async function streamDownload(
  url: string,
  state: ResumeState,
  downloadId: string,
  signal: AbortSignal,
): Promise<void> {
  const headers: Record<string, string> = {};
  const validator = state.etag ?? state.lastModified;
  if (state.received > 0 && validator) {
    headers['Range'] = `bytes=${state.received}-`;
    // If-Range 让服务器在文件已变化时返回完整 200，而不是新文件的错误区间
    headers['If-Range'] = validator;
  }

  // httpOnly cookie 认证（02a-S11）：credentials:'include' 自动携带 rb_access cookie
  const response = await fetch(url, { credentials: 'include', signal, headers });

  if (response.status === 416) {
    // 起点已到文件末尾：只有在本地恰好收满时才视为完成
    if (state.received > 0 && state.received === state.expectedSize) {
      return;
    }
    throw new Error('HTTP 416');
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const contentRange = response.headers.get('content-range');
  if (response.status === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange ?? '');
    const start = match ? parseInt(match[1], 10) : NaN;
    if (!match || !Number.isFinite(start) || start !== state.received) {
      // 服务器给的区间与本地累计不一致，拼接会产生错误文件
      throw new Error('服务端返回的 Range 与已下载内容不匹配');
    }
    if (match[3] !== '*') {
      state.expectedSize = parseInt(match[3], 10) || state.expectedSize;
    }
  } else {
    // 200：完整响应（首次下载，或 If-Range 不匹配导致服务器忽略 Range）
    state.chunks = [];
    state.received = 0;
    const declared = Number(response.headers.get('content-length'));
    if (declared > 0) {
      state.expectedSize = declared;
    }
  }

  const totalSize = state.expectedSize;
  if (totalSize > 0) {
    useAppStore.getState().updateDownload(downloadId, { fileSize: totalSize });
  }

  // 无 body reader（极旧浏览器）时退化为一次性 blob
  if (!response.body) {
    const blob = await response.blob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    state.chunks = [bytes];
    state.received = bytes.length;
    if (state.expectedSize === 0) state.expectedSize = bytes.length;
    return;
  }

  const reader = response.body.getReader();
  const initialReceived = state.received;
  const startedAt = performance.now();
  let lastUpdate = 0;

  for (;;) {
    // 每次读取前检查是否已中止，避免无谓等待
    if (signal.aborted) {
      throw new DOMException('下载已取消', 'AbortError');
    }
    const { done, value } = await reader.read();
    if (done) break;
    state.chunks.push(value);
    state.received += value.length;

    // 节流：每 200ms 回写一次进度，避免高频 setState
    const now = performance.now();
    if (now - lastUpdate > 200) {
      lastUpdate = now;
      const elapsed = (now - startedAt) / 1000;
      const speed = elapsed > 0 ? (state.received - initialReceived) / elapsed : 0;
      const progress = totalSize > 0 ? Math.min(99, Math.round((state.received / totalSize) * 100)) : 0;
      const eta = speed > 0 && totalSize > state.received ? Math.ceil((totalSize - state.received) / speed) : 0;
      useAppStore.getState().updateDownload(downloadId, { progress, speed, eta });
    }
  }
}

// ===== 触发浏览器保存 =====
function saveBlob(blob: Blob, fileName: string): void {
  const blobUrl = URL.createObjectURL(blob);
  anchorDownload(blobUrl, fileName);
  // 延迟释放，给浏览器留出启动保存的时间
  setTimeout(() => URL.revokeObjectURL(blobUrl), 300000);
}

function anchorDownload(url: string, fileName: string): boolean {
  // url 可能来自 WS 响应（RESP_DOWNLOAD_READY.downloadUrl）。a.href 会原样执行
  // javascript: 等任意 scheme，这里 fail-closed 只放行 http(s) 与本地 blob:
  let parsed: URL;
  try {
    parsed = new URL(url, window.location.href);
  } catch {
    logger.error('忽略无法解析的下载地址');
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'blob:') {
    logger.error('拒绝非 http(s)/blob 的下载地址', { protocol: parsed.protocol });
    return false;
  }
  const a = document.createElement('a');
  a.href = parsed.href;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
  }, 1000);
  return true;
}
