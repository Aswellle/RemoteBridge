import { WSMessage, WSMessageType } from '@remotebridge/shared';
import { canDownloadFile } from '@/lib/file-permission';
import {
  loadPersistedDownloads,
  removePersistedDownload,
} from '@/lib/download/download-resume-store';
import {
  beginSaveTargetPick,
  clearSaveTargetCancellation,
} from '@/lib/download/save-target-store';
import { showErrorToast } from '../feedback';
import { getOrCreateClientId } from '../identity';
import type { AppState } from '../app-store';
import type { StoreSliceContext } from './context';

type DownloadActions = Pick<
  AppState,
  | 'addDownload'
  | 'updateDownload'
  | 'clearCompletedDownloads'
  | 'requestDownload'
  | 'requestDownloadResume'
  | 'restorePersistedDownloads'
>;

export function createDownloadSlice({ set, get }: StoreSliceContext): DownloadActions {
  return {
    // 添加下载
    addDownload: (download) =>
      set((state) => ({
        activeDownloads: [...state.activeDownloads, download],
      })),

    // 更新下载状态
    updateDownload: (id, updates) =>
      set((state) => ({
        activeDownloads: state.activeDownloads.map((d) =>
          d.id === id ? { ...d, ...updates } : d
        ),
      })),

    // 清空已完成的下载
    clearCompletedDownloads: () =>
      set((state) => ({
        activeDownloads: state.activeDownloads.filter((d) => d.status !== 'completed'),
      })),

    // 请求下载（V2: P1-04 — relay 签发 opaque resourceId，URL 中不再出现 filePath）
    requestDownload: (filePath, options) => {
      const { wsInstance, sessionId, sharedRoots } = get();
      if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) {
        showErrorToast('下载失败', '未连接到远程主机');
        return;
      }
      // 权限闸门：只读目录下的文件不发出注定被 Host 拒绝的请求（对任意入口统一兜底）。
      // 条目携带的 Host 权限优先；既无权限又无根白名单时 fail-closed，避免误放行。
      const entryPermission = options?.permission;
      if (!canDownloadFile({ path: filePath, type: 'file', permission: entryPermission }, sharedRoots)) {
        showErrorToast(
          '无法下载此文件',
          sharedRoots.length === 0 && !entryPermission
            ? '尚未获取共享目录权限，请稍后重试'
            : '该文件所在的共享目录为只读权限，仅支持在线预览',
        );
        return;
      }

      const downloadId = crypto.randomUUID();
      const fileName = filePath.split(/[\/\\]/).pop() || 'unknown';

      get().addDownload({
        id: downloadId,
        fileName,
        filePath,
        fileSize: 0,
        progress: 0,
        status: 'pending',
        startedAt: Date.now(),
      });

      // 保存位置选择必须在用户点击的同步调用栈里发起，不能等到 READY 到达
      if (options?.promptSaveTarget !== false) {
        clearSaveTargetCancellation(downloadId);
        beginSaveTargetPick(downloadId, fileName);
      }

      const message: WSMessage = {
        id: crypto.randomUUID(),
        type: WSMessageType.CMD_REQUEST_DOWNLOAD,
        payload: {
          filePath,
          requestId: downloadId,
          clientId: getOrCreateClientId(),
          sessionId: sessionId || undefined,
        },
        timestamp: Date.now(),
        sessionId: sessionId || undefined,
      };

      wsInstance.send(JSON.stringify(message));
    },

    // 断点续传：复用原 downloadId 作为 requestId，新的 RESP_DOWNLOAD_READY
    // 仍由同一下载记录消费；文件路径只取自已记录的状态，不接受外部覆盖
    requestDownloadResume: (downloadId) => {
      const { wsInstance, sessionId, activeDownloads } = get();
      const download = activeDownloads.find((d) => d.id === downloadId);
      if (!download) return false;
      if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return false;

      const message: WSMessage = {
        id: crypto.randomUUID(),
        type: WSMessageType.CMD_REQUEST_DOWNLOAD,
        payload: {
          filePath: download.filePath,
          requestId: downloadId,
          clientId: getOrCreateClientId(),
          sessionId: sessionId || undefined,
        },
        timestamp: Date.now(),
        sessionId: sessionId || undefined,
      };

      wsInstance.send(JSON.stringify(message));
      return true;
    },

    /**
     * 页面刷新后恢复未完成的下载。
     *
     * 数据仍在 OPFS 暂存里，这里只把下载条目放回列表并用原 downloadId
     * 重新申请授权；Host 按 Range 从暂存已写入的位置继续。
     * 返回恢复的条数。
     */
    restorePersistedDownloads: () => {
      const { sessionId, wsInstance, activeDownloads } = get();
      if (!sessionId) return 0;
      if (!wsInstance || wsInstance.readyState !== WebSocket.OPEN) return 0;

      const known = new Set(activeDownloads.map((d) => d.id));
      let restored = 0;
      for (const record of loadPersistedDownloads(sessionId)) {
        if (known.has(record.downloadId)) continue;
        get().addDownload({
          id: record.downloadId,
          fileName: record.fileName,
          filePath: record.filePath,
          fileSize: record.fileSize,
          progress: 0,
          status: 'pending',
          resumed: true,
          startedAt: Date.now(),
        });
        if (get().requestDownloadResume(record.downloadId)) {
          restored++;
        } else {
          // 无法重新申请授权：标记失败并清掉记录，避免每次刷新都重试
          removePersistedDownload(record.downloadId);
          get().updateDownload(record.downloadId, {
            status: 'error',
            error: '刷新后无法恢复下载，请重新下载',
          });
        }
      }
      return restored;
    },
  };
}
