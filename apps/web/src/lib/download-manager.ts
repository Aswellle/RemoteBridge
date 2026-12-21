'use client';

import { toast } from 'sonner';
import type { RespDownloadReadyPayload, RespDownloadErrorPayload } from '@remotebridge/shared';
import { useAppStore } from '@/store/app-store';
import { RELAY_API_URL as RELAY_API_BASE } from './env';
import { anchorDownload, createDownloadSink, type DownloadSink } from './download/download-sink';
import {
  clearPersistedDownloads,
  persistDownload,
  removePersistedDownload,
} from './download/download-resume-store';
import {
  clearAllStaging,
  createIndexedDbStagingStore,
  getOpfsRoot,
  getStagingUsage,
  isOpfsAvailable,
  openStaging,
  pruneStaging,
  type StagingEnv,
  type StagingUsage,
} from './download/opfs-staging';
import {
  clearAllSaveTargets,
  clearSaveTargetCancellation,
  isSaveTargetCancelled,
  loadSaveTarget,
  pruneSaveTargets,
  removeSaveTarget,
  takePendingSaveTarget,
} from './download/save-target-store';
import { runDownload } from './download/source-router';
import { logger } from './logger';
import { getWebPeerSession } from './peer/session';

/**
 * 下载响应的全局唯一处理器，由 useWebSocket 的共享消息循环调用。
 *
 * RESP_DOWNLOAD_* 必须且只能在这里消费：多处监听会导致同一响应触发多次下载，
 * 且 Host 返回的 downloadUrl 是它本机文件服务器的 127.0.0.1 地址，
 * 任何绕过代理改写直接使用该地址的路径在远程访问时都会失败。
 * 链路：store.requestDownload 发请求 → Source Router（P2P 优先，Relay HTTP
 * 回退）→ DownloadSink（流式磁盘或 Blob）→ TransferCenter 展示。
 */

// ===== 下载中止控制器 =====
// 每个进行中的下载对应一个 AbortController，便于取消（用户离开页面/关闭预览时中止 fetch）。
const downloadControllers = new Map<string, AbortController>();

/**
 * 一次下载在多次授权之间的累计状态。
 *
 * 下载资源是一次性授权：连接中断后必须重新走 CMD_REQUEST_DOWNLOAD 换取新的
 * resourceId，才能用 Range 接着下载。已确认写入的字节保存在 DownloadSink 中，
 * 只有 ETag/Last-Modified 未变化时才允许与新响应拼接。
 */
interface ResumeState {
  sink: DownloadSink;
  fileName: string;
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

/** 并发 Ready 去重：File System Access 的保存对话框是异步的 */
const sinkCreations = new Map<string, Promise<DownloadSink>>();

async function openSink(downloadId: string, fileName: string): Promise<DownloadSink> {
  const existing = sinkCreations.get(downloadId);
  if (existing) return existing;
  const creation = createDownloadSink({ fileName });
  sinkCreations.set(downloadId, creation);
  try {
    return await creation;
  } finally {
    sinkCreations.delete(downloadId);
  }
}

/**
 * 打开带 OPFS 暂存的下载 Sink。
 *
 * OPFS 不可用（Safari 旧版、隐私模式）时退回原来的 File System Access /
 * Blob 路径——暂存是增强，不是前提。身份信息（ETag/大小）用于让刷新后的
 * 续传能判断暂存是否仍属于同一份文件。
 */
async function openStagedSink(
  downloadId: string,
  fileName: string,
  identity: { totalBytes: number; etag?: string; lastModified?: string },
  sessionId?: string,
): Promise<DownloadSink> {
  // 目标句柄优先取本次点击时选好的；没有则尝试刷新前持久化的那份
  const saveTarget = takePendingSaveTarget(downloadId) ?? (await loadSaveTarget(downloadId))?.handle;
  try {
    if (!(await isOpfsAvailable())) {
      // 没有 OPFS 时目标句柄也用不上（数据无法跨刷新保留），退回常规 Sink
      if (saveTarget) await removeSaveTarget(downloadId);
      return openSink(downloadId, fileName);
    }
    const root = await getOpfsRoot();
    const store = await createIndexedDbStagingStore();
    // sessionId 参与身份校验：跨会话残留的暂存不能续传
    const staging = await openStaging({ root, store }, downloadId, {
      fileName,
      totalBytes: identity.totalBytes,
      ...(identity.etag ? { etag: identity.etag } : {}),
      ...(identity.lastModified ? { lastModified: identity.lastModified } : {}),
    }, sessionId);
    return createDownloadSink({
      fileName,
      opfsStaging: staging,
      ...(saveTarget ? { saveTarget } : {}),
    });
  } catch (err) {
    logger.info('OPFS 暂存不可用，使用常规下载 Sink', err);
    return openSink(downloadId, fileName);
  }
}

function clearResumeState(downloadId: string): void {
  const state = resumeStates.get(downloadId);
  if (state?.watchdog) {
    clearTimeout(state.watchdog);
  }
  resumeStates.delete(downloadId);
}

/** 中止指定下载（由 TransferCenter/预览组件调用）。已完成的下载为 no-op。 */
export function cancelDownload(downloadId: string): void {
  const ctrl = downloadControllers.get(downloadId);
  const download = useAppStore.getState().activeDownloads.find((d) => d.id === downloadId);
  const needsClose = !ctrl && download !== undefined && download.status !== 'completed';
  if (ctrl) {
    ctrl.abort();
    downloadControllers.delete(downloadId);
  }
  const state = resumeStates.get(downloadId);
  if (state) {
    void state.sink.abort('cancelled').catch(() => {});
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
    const state = resumeStates.get(id);
    if (state) void state.sink.abort('cancelled').catch(() => {});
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
  const state = resumeStates.get(downloadId);
  if (state) void state.sink.abort(message).catch(() => {});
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

  // 用户在保存位置对话框点了取消：视为取消本次下载，不开始拉数据
  if (isSaveTargetCancelled(download.id)) {
    clearSaveTargetCancellation(download.id);
    settledDownloads.add(download.id);
    useAppStore.getState().updateDownload(download.id, { status: 'error', error: '下载已取消' });
    return;
  }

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

  // 记录恢复元数据：刷新后要能按原 downloadId 重新申请授权继续下载
  const sessionId = store.sessionId;
  if (sessionId) {
    persistDownload({
      downloadId: download.id,
      fileName,
      filePath: download.filePath,
      fileSize: payload.fileSize || existing?.expectedSize || 0,
      ...(payload.etag ? { etag: payload.etag } : {}),
      ...(payload.lastModified ? { lastModified: payload.lastModified } : {}),
      sessionId,
    });
  }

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

  let state = existing;
  if (!state) {
    let sink: DownloadSink;
    // 说明：openSink 内部有并发去重；拿到 sink 后再检查一次，防止两个
    // READY 在 await 期间都进入本函数并用同一 sink 并发写。
    // （检查在下方 try/catch 之后立即执行）
    try {
      sink = await openStagedSink(download.id, fileName, {
        totalBytes: payload.fileSize || 0,
        ...(payload.etag ? { etag: payload.etag } : {}),
        ...(payload.lastModified ? { lastModified: payload.lastModified } : {}),
      }, useAppStore.getState().sessionId ?? undefined);
      // 暂存里已有的字节数就是本次续传的起点；0 表示从头下载
      if (sink.bytesWritten > 0) {
        useAppStore.getState().updateDownload(download.id, { resumeFrom: sink.bytesWritten });
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        // 用户在保存对话框中取消
        settledDownloads.add(download.id);
        useAppStore.getState().updateDownload(download.id, {
          status: 'error',
          error: '下载已取消',
        });
        return;
      }
      failDownload(download.id, err instanceof Error ? err.message : '创建下载文件失败');
      return;
    }
    // 创建 sink 期间可能已有取消/失败
    const live = useAppStore.getState().activeDownloads.find((d) => d.id === download.id);
    if (!live || live.status === 'completed' || settledDownloads.has(download.id)) {
      void sink.abort('stale');
      return;
    }
    // 并发的重复 READY 已先一步建立状态：交给它处理
    const raced = resumeStates.get(download.id);
    if (raced) {
      if (raced.sink !== sink) void sink.abort('duplicate ready');
      if (raced.handling) return;
      state = raced;
    }
    if (!state) {
      state = {
        sink,
        fileName,
        expectedSize: payload.fileSize || 0,
        attempts: 0,
        handling: false,
      };
      resumeStates.set(download.id, state);
    }
  }

  state.handling = true;
  if (state.watchdog) {
    clearTimeout(state.watchdog);
    state.watchdog = undefined;
  }

  // 新的一次授权带回了文件当前身份：文件大小或 ETag 变化时，
  // 之前收到的片段不能与新文件拼接，必须从头下载
  const identityChanged =
    state.sink.bytesWritten > 0 &&
    ((payload.etag !== undefined && state.etag !== undefined && payload.etag !== state.etag) ||
      (payload.fileSize > 0 && state.expectedSize > 0 && payload.fileSize !== state.expectedSize));
  if (identityChanged) {
    await state.sink.reset();
  }
  // 没有可用校验器就无法安全续传：丢弃已有片段，改发完整请求
  if (state.sink.bytesWritten > 0 && !payload.etag && !payload.lastModified) {
    await state.sink.reset();
  }
  state.expectedSize = payload.fileSize || state.expectedSize;
  state.etag = payload.etag;
  state.lastModified = payload.lastModified;

  const controller = new AbortController();
  downloadControllers.set(download.id, controller);

  const proxyUrl = `${RELAY_API_BASE}/proxy/resource/${encodeURIComponent(payload.resourceId)}`;
  const peerSession = getWebPeerSession();
  const p2pAvailable = Boolean(payload.p2pHandle) && !!peerSession && peerSession.isChannelOpen();
  if (p2pAvailable) {
    useAppStore.getState().updateDownload(download.id, {
      transport: 'p2p',
      ...(peerSession!.getPath() ? { peerPath: peerSession!.getPath()! } : {}),
    });
  }
  const unsubscribeProgress = p2pAvailable
    ? peerSession!.onProgress((info) => {
      if (info.transferId !== download.id) return;
      const total = info.totalBytes ?? state!.expectedSize;
      const progress = total > 0 ? Math.min(99, Math.round((info.transferredBytes / total) * 100)) : 0;
      useAppStore.getState().updateDownload(download.id, {
        progress,
        ...(total > 0 ? { fileSize: total } : {}),
      });
    })
    : undefined;

  try {
    const result = await runDownload({
      downloadId: download.id,
      proxyUrl,
      sink: state.sink,
      signal: controller.signal,
      fileSize: state.expectedSize,
      etag: state.etag,
      lastModified: state.lastModified,
      ...(p2pAvailable
        ? {
          p2p: {
            handle: payload.p2pHandle!,
            source: peerSession!.getP2pTransferClient(),
          },
        }
        : {}),
      onFallback: (reason) => {
        useAppStore.getState().updateDownload(download.id, {
          transport: 'relay-http',
          fallbackReason: reason,
        });
      },
      onProgress: ({ transferredBytes, totalBytes, speed }) => {
        if (totalBytes > 0) state!.expectedSize = totalBytes;
        const progress = totalBytes > 0
          ? Math.min(99, Math.round((transferredBytes / totalBytes) * 100))
          : 0;
        const eta = speed && speed > 0 && totalBytes > transferredBytes
          ? Math.ceil((totalBytes - transferredBytes) / speed)
          : 0;
        useAppStore.getState().updateDownload(download.id, {
          progress,
          ...(totalBytes > 0 ? { fileSize: totalBytes } : {}),
          ...(speed !== undefined ? { speed } : {}),
          ...(eta > 0 ? { eta } : {}),
        });
      },
    });

    // 完整性校验：收到的字节必须与服务器声明的完整大小一致，
    // 否则不保存文件——截断的连接不能伪装成下载成功
    if (state.expectedSize > 0 && state.sink.bytesWritten !== state.expectedSize) {
      throw new IncompleteDownloadError(state.sink.bytesWritten, state.expectedSize);
    }

    await state.sink.finish();
    clearResumeState(download.id);
    removePersistedDownload(download.id);
    void removeSaveTarget(download.id);
    useAppStore.getState().updateDownload(download.id, {
      status: 'completed',
      progress: 100,
      eta: 0,
      transport: result.transport,
      ...(result.transport === 'p2p' && peerSession?.getPath()
        ? { peerPath: peerSession.getPath()! }
        : {}),
      ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      // 用户主动取消 —— 不弹错误提示，仅标记取消状态
      void state.sink.abort('cancelled').catch(() => {});
      clearResumeState(download.id);
      removePersistedDownload(download.id);
      useAppStore.getState().updateDownload(download.id, { status: 'error', error: '下载已取消' });
      return;
    }

    // 网络中断 / 连接被重置：已写入部分数据且文件身份可用时，换新授权续传
    const canResume =
      state.sink.bytesWritten > 0 &&
      (state.etag !== undefined || state.lastModified !== undefined) &&
      state.attempts < MAX_RESUME_ATTEMPTS &&
      !(err instanceof IncompleteDownloadError && state.sink.bytesWritten >= state.expectedSize);
    if (canResume) {
      state.attempts += 1;
      state.handling = false;
      const dispatched = useAppStore.getState().requestDownloadResume(download.id);
      if (dispatched) {
        useAppStore.getState().updateDownload(download.id, {
          status: 'downloading',
          error: undefined,
          // 会话内续传：续传起点取断流那一刻已写入的字节，是固定值，
          // 不随后续进度增长（页面刷新恢复的路径在建立状态时已设置）
          resumeFrom: state.sink.bytesWritten,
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
    unsubscribeProgress?.();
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
  const state = resumeStates.get(download.id);
  if (state) void state.sink.abort(message).catch(() => {});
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

// ===== 暂存容量与清理 =====

/** 打开浏览器默认的暂存环境；OPFS 不可用时返回 null */
async function openDefaultStagingEnv(): Promise<StagingEnv | null> {
  if (!(await isOpfsAvailable())) return null;
  const root = await getOpfsRoot();
  const store = await createIndexedDbStagingStore();
  return { root, store };
}

/**
 * 启动时的暂存清理。
 *
 * 只清理超过 TTL 的记录：未过期的暂存可能对应刷新后仍可恢复的下载，
 * 删除会让恢复彻底失败。返回清理条数，失败时静默返回 0（清理不是前提）。
 */
export async function pruneExpiredStaging(now: number = Date.now()): Promise<number> {
  try {
    const env = await openDefaultStagingEnv();
    if (!env) return 0;
    const removed = await pruneStaging(env, now);
    await pruneSaveTargets(now).catch(() => 0);
    return removed;
  } catch (err) {
    logger.info('清理过期下载暂存失败', err);
    return 0;
  }
}

/** 当前下载暂存占用；OPFS 不可用时返回 null */
export async function getDownloadStagingUsage(): Promise<StagingUsage | null> {
  try {
    const env = await openDefaultStagingEnv();
    if (!env) return null;
    return await getStagingUsage(env);
  } catch (err) {
    logger.info('读取下载暂存占用失败', err);
    return null;
  }
}

/**
 * 清空全部下载暂存与恢复记录。
 *
 * 这是用户显式操作（设置页按钮）：进行中的下载会被取消，因为它们的
 * Sink 指向的暂存已被删除。
 */
export async function clearDownloadStaging(): Promise<number> {
  for (const id of [...resumeStates.keys()]) {
    cancelDownload(id);
  }
  const env = await openDefaultStagingEnv();
  let removed = 0;
  if (env) {
    removed = await clearAllStaging(env);
  }
  clearPersistedDownloads();
  await clearAllSaveTargets().catch(() => 0);
  return removed;
}
