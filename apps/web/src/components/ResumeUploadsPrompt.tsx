'use client';

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { formatFileSize } from '@remotebridge/shared';
import { useAppStore } from '@/store/app-store';
import {
  getPersistedUploadsRevision,
  loadPersistedUploads,
  removePersistedUpload,
  subscribePersistedUploads,
  type PersistedUpload,
} from '@/lib/upload-resume-store';
import {
  loadSourceHandle,
  removeSourceHandle,
  requestSourcePermission,
  type SourceHandleRecord,
} from '@/lib/upload/source-handle-store';
import { RotateCcw, Upload, X, FileKey } from 'lucide-react';

/**
 * 页面刷新后的上传恢复入口。
 *
 * 刷新会丢掉 File 对象，但 Host 仍保留临时文件；这里列出刷新前的上传，
 * 用户重新选择同一文件后交给正常续传流程（Host 会校验偏移与 SHA-256）。
 * 若该上传来自 File System Access（有持久化句柄），额外提供一键续传：
 * 浏览器重启后权限会退回 prompt，必须在这个点击手势里重新申请。
 */
export function ResumeUploadsPrompt() {
  const sessionId = useAppStore((state) => state.sessionId);
  const pendingUploadIds = useAppStore((state) => state.pendingUploadIds);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [handles, setHandles] = useState<Map<string, SourceHandleRecord>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);

  // sessionStorage 没有变更事件：用模块内的版本号订阅记录集的变化。
  // 上传完成会删除记录，面板必须跟着收缩，不能停在挂载时的快照上。
  const revision = useSyncExternalStore(
    subscribePersistedUploads,
    getPersistedUploadsRevision,
    getPersistedUploadsRevision,
  );
  const persisted = useMemo(() => {
    if (!sessionId) return [];
    // revision 只在记录集变化时递增，读进依赖数组是为了让这份快照跟着失效
    void revision;
    return loadPersistedUploads(sessionId);
  }, [sessionId, revision]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const found = new Map<string, SourceHandleRecord>();
      for (const record of persisted) {
        const handle = await loadSourceHandle(record.uploadId);
        if (handle) found.set(record.uploadId, handle);
      }
      if (!cancelled) setHandles(found);
    })();
    return () => {
      cancelled = true;
    };
  }, [persisted]);

  // 在途集合是响应式的：自动续传接管后（onopen 的 restoreUploadSources）这条
  // 记录要从面板里消失，否则用户会看到「等待恢复」却什么都不用做。
  const records = useMemo(() => {
    const inFlight = new Set(pendingUploadIds);
    return persisted.filter((r) => !inFlight.has(r.uploadId) && !dismissed.has(r.uploadId));
  }, [persisted, pendingUploadIds, dismissed]);

  if (records.length === 0) return null;

  const handleSelect = (record: PersistedUpload, file: File | null) => {
    if (!file) return;
    const result = useAppStore.getState().resumePersistedUpload(record.uploadId, file);
    if (!result.ok) {
      toast.error('无法恢复上传', { description: result.reason });
      return;
    }
    // 恢复成功后记录进入 pendingUploadIds，records 由 useMemo 自动收敛
  };

  /** 用持久化句柄自动恢复：必须在点击手势内申请权限 */
  const handleRestoreFromHandle = async (record: PersistedUpload) => {
    const stored = handles.get(record.uploadId);
    if (!stored) return;
    setBusy(record.uploadId);
    try {
      const granted = await requestSourcePermission(stored.handle);
      if (!granted) {
        toast.error('无法恢复上传', { description: '浏览器未授予该文件的读取权限，请重新选择文件' });
        return;
      }
      const file = await stored.handle.getFile();
      if (file.name !== record.fileName || file.size !== record.fileSize) {
        await removeSourceHandle(record.uploadId);
        toast.error('无法恢复上传', { description: '文件已被修改，请重新选择' });
        return;
      }
      const result = useAppStore.getState().resumePersistedUpload(record.uploadId, file);
      if (!result.ok) {
        toast.error('无法恢复上传', { description: result.reason });
        return;
      }
    } catch {
      toast.error('无法恢复上传', { description: '读取文件失败，请重新选择' });
    } finally {
      setBusy(null);
    }
  };

  const handleDismiss = (record: PersistedUpload) => {
    removePersistedUpload(record.uploadId);
    void removeSourceHandle(record.uploadId);
    setDismissed((prev) => new Set(prev).add(record.uploadId));
  };

  return (
    <div className="border-b border-border bg-warning/10 px-4 py-3">
      <div className="flex items-start gap-2">
        <RotateCcw className="w-4 h-4 mt-0.5 text-warning shrink-0" aria-hidden="true" />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-foreground">
            有 {records.length} 个上传等待恢复
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">
            页面刷新后需要重新选择同一文件；Host 会从已接收的位置继续。
          </p>
          <ul className="mt-2 space-y-1.5">
            {records.map((record) => {
              const hasHandle = handles.has(record.uploadId);
              return (
                <li key={record.uploadId} className="flex items-center justify-between gap-2">
                  <span className="text-xs text-foreground truncate" title={record.fileName}>
                    {record.fileName}
                    <span className="text-muted-foreground ml-1">
                      ({formatFileSize(record.fileSize)})
                    </span>
                  </span>
                  <span className="flex items-center gap-1 shrink-0">
                    {hasHandle && (
                      <button
                        type="button"
                        onClick={() => void handleRestoreFromHandle(record)}
                        disabled={busy === record.uploadId}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-accent-border/40 bg-accent-surface/10 hover:bg-accent-surface/20 text-accent-text disabled:opacity-50 transition-colors pointer-coarse:min-h-[44px]"
                      >
                        <FileKey className="w-3.5 h-3.5" aria-hidden="true" />
                        {busy === record.uploadId ? '恢复中…' : '自动续传'}
                      </button>
                    )}
                    <label className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-border bg-secondary hover:bg-secondary/70 cursor-pointer transition-colors pointer-coarse:min-h-[44px]">
                      <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                      选择文件继续
                      {/* sr-only 而非 hidden：display:none 的输入不可聚焦，
                          键盘用户将无法执行恢复上传的唯一入口 */}
                      <input
                        type="file"
                        className="sr-only"
                        onChange={(event) => {
                          const file = event.target.files?.[0] ?? null;
                          event.target.value = '';
                          handleSelect(record, file);
                        }}
                      />
                    </label>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleDismiss(record)}
                    className="p-1 rounded text-muted-foreground hover:bg-secondary hover:text-foreground transition-colors shrink-0 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                    title="忽略此记录"
                    aria-label={`忽略 ${record.fileName}`}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
