'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { formatFileSize } from '@remotebridge/shared';
import { useAppStore, hasPendingUpload } from '@/store/app-store';
import {
  loadPersistedUploads,
  removePersistedUpload,
  type PersistedUpload,
} from '@/lib/upload-resume-store';
import { RotateCcw, Upload, X } from 'lucide-react';

/**
 * 页面刷新后的上传恢复入口。
 *
 * 刷新会丢掉 File 对象，但 Host 仍保留临时文件；这里列出刷新前的上传，
 * 用户重新选择同一文件后交给正常续传流程（Host 会校验偏移与 SHA-256）。
 */
export function ResumeUploadsPrompt() {
  const sessionId = useAppStore((state) => state.sessionId);
  const [records, setRecords] = useState<PersistedUpload[]>([]);

  useEffect(() => {
    if (!sessionId) {
      setRecords([]);
      return;
    }
    setRecords(loadPersistedUploads(sessionId).filter((r) => !hasPendingUpload(r.uploadId)));
  }, [sessionId]);

  if (records.length === 0) return null;

  const handleSelect = (record: PersistedUpload, file: File | null) => {
    if (!file) return;
    const result = useAppStore.getState().resumePersistedUpload(record.uploadId, file);
    if (!result.ok) {
      toast.error('无法恢复上传', { description: result.reason });
      return;
    }
    setRecords((prev) => prev.filter((r) => r.uploadId !== record.uploadId));
  };

  const handleDismiss = (record: PersistedUpload) => {
    removePersistedUpload(record.uploadId);
    setRecords((prev) => prev.filter((r) => r.uploadId !== record.uploadId));
  };

  return (
    <div className="border-b border-border bg-amber-50/60 dark:bg-amber-950/20 px-4 py-3">
      <div className="flex items-start gap-2">
        <RotateCcw className="w-4 h-4 mt-0.5 text-amber-600 shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-foreground">
            有 {records.length} 个上传等待恢复
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">
            页面刷新后需要重新选择同一文件；Host 会从已接收的位置继续。
          </p>
          <ul className="mt-2 space-y-1.5">
            {records.map((record) => (
              <li key={record.uploadId} className="flex items-center justify-between gap-2">
                <span className="text-xs text-foreground truncate" title={record.fileName}>
                  {record.fileName}
                  <span className="text-muted-foreground ml-1">
                    ({formatFileSize(record.fileSize)})
                  </span>
                </span>
                <label className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-border bg-secondary hover:bg-secondary/70 cursor-pointer transition-colors shrink-0">
                  <Upload className="w-3.5 h-3.5" />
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
                <button
                  onClick={() => handleDismiss(record)}
                  className="p-1 rounded text-muted-foreground hover:bg-secondary hover:text-foreground transition-colors shrink-0"
                  title="忽略此记录"
                  aria-label={`忽略 ${record.fileName}`}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
