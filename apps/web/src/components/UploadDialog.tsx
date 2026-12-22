'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertTriangle,
  CheckCircle2,
  File as FileIcon,
  FolderOpen,
  Loader2,
  Upload,
  X,
} from 'lucide-react';
import type {
  UploadCategory,
  UploadConflictPolicy,
  UploadTargetInfo,
} from '@remotebridge/shared';
import { formatFileSize } from '@remotebridge/shared';
import { useAppStore } from '@/store/app-store';
import {
  precheckUploadFile,
  requestUploadTargets,
  type UploadPrecheckResult,
} from '@/lib/upload-negotiation';
import {
  CONFLICT_POLICY_LABELS,
  getUploadCategoryForFile,
  UPLOAD_CATEGORY_LABELS,
} from '@/lib/upload-options';
import { buildUploadPlan, type UploadPlan } from '@/lib/upload-plan';

interface UploadDialogProps {
  files: File[];
  onCancel: () => void;
  onConfirm: (plan: UploadPlan) => void;
}

const POLICY_OPTIONS: Array<{
  value: UploadConflictPolicy;
  title: string;
  description: string;
}> = [
  { value: 'rename', title: '自动重命名', description: '同名文件保存为「名称 (1).扩展名」' },
  { value: 'skip', title: '跳过同名文件', description: '目标目录已有同名文件时不上传' },
  { value: 'overwrite', title: '覆盖同名文件', description: '用本次上传替换目标目录中的同名文件' },
];

export default function UploadDialog({ files, onCancel, onConfirm }: UploadDialogProps) {
  const modalRef = useRef<HTMLDivElement>(null);
  const [targets, setTargets] = useState<UploadTargetInfo[]>([]);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [targetChoice, setTargetChoice] = useState<'auto' | UploadCategory>('auto');
  const [policy, setPolicy] = useState<UploadConflictPolicy>('rename');
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [prechecks, setPrechecks] = useState<Array<UploadPrecheckResult | null>>(
    () => files.map(() => null),
  );
  const [checking, setChecking] = useState(true);
  const [precheckError, setPrecheckError] = useState<string | null>(null);

  const totalSize = useMemo(() => files.reduce((sum, file) => sum + file.size, 0), [files]);
  const conflictIndexes = useMemo(
    () => files.map((_, index) => (prechecks[index]?.exists ? index : -1)).filter((index) => index >= 0),
    [files, prechecks],
  );
  const conflictCount = conflictIndexes.length;
  const plan = useMemo(
    () => buildUploadPlan(
      files,
      prechecks,
      policy,
      targetChoice === 'auto' ? undefined : targetChoice,
    ),
    [files, prechecks, policy, targetChoice],
  );
  const skippedFiles = plan.skipped;
  const filesToSend = plan.files;
  const allSkipped = files.length > 0 && filesToSend.length === 0 && skippedFiles.length === files.length;
  const canStart = !checking
    && (filesToSend.length > 0 || allSkipped)
    && (policy !== 'overwrite' || overwriteConfirmed);

  // 打开时向 Host 查询真实配置的上传目录
  useEffect(() => {
    let cancelled = false;
    const ws = useAppStore.getState().wsInstance;
    if (!ws) {
      setTargetsError('未连接到远程主机');
      return;
    }
    requestUploadTargets(ws, useAppStore.getState().sessionId)
      .then((result) => {
        if (cancelled) return;
        setTargets(result.targets);
        setTargetsError(result.error ?? null);
      })
      .catch((err: Error) => {
        if (!cancelled) setTargetsError(err.message || '获取上传位置失败');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 目标目录变化时重新预检：目标不同，同名冲突的结论也不同
  useEffect(() => {
    let cancelled = false;
    const ws = useAppStore.getState().wsInstance;
    setChecking(true);
    setPrechecks(files.map(() => null));
    setPrecheckError(null);

    if (!ws) {
      setChecking(false);
      setPrecheckError('未连接到远程主机，无法检查同名文件');
      return;
    }

    const targetCategory = targetChoice === 'auto' ? undefined : targetChoice;
    void Promise.all(
      files.map((file, index) =>
        precheckUploadFile(
          ws,
          {
            fileName: file.name,
            category: getUploadCategoryForFile(file.type, file.name),
            targetCategory,
          },
          useAppStore.getState().sessionId,
        )
          .then((result) => ({ index, result }))
          .catch((err: Error) => ({
            index,
            result: { exists: false, error: err.message || '检查失败' } as UploadPrecheckResult,
          })),
      ),
    ).then((results) => {
      if (cancelled) return;
      const next: Array<UploadPrecheckResult | null> = files.map(() => null);
      let failed = false;
      for (const { index, result } of results) {
        next[index] = result;
        if (result.error) failed = true;
      }
      setPrechecks(next);
      setPrecheckError(
        failed ? '部分文件无法检查同名冲突，将由 Host 按所选策略处理' : null,
      );
      setChecking(false);
    });

    return () => {
      cancelled = true;
    };
  }, [targetChoice, files]);

  // 策略或目标变化后，覆盖确认必须重新勾选
  useEffect(() => {
    setOverwriteConfirmed(false);
  }, [policy, targetChoice]);

  // 焦点圈定 + ESC 关闭
  useEffect(() => {
    const trigger = (document.activeElement as HTMLElement) ?? null;
    const focusables = () =>
      Array.from(
        modalRef.current?.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((el) => !el.hasAttribute('disabled') && el.offsetParent !== null);

    focusables()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      trigger?.focus();
    };
  }, [onCancel]);

  const handleStart = () => {
    onConfirm(plan);
  };

  const renderFileStatus = (index: number) => {
    const result = prechecks[index];
    if (checking && !result) {
      return <span className="text-xs text-muted-foreground">检查中…</span>;
    }
    if (result?.error) {
      return <span className="text-xs text-muted-foreground">无法预检</span>;
    }
    if (result?.exists) {
      const label = policy === 'skip'
        ? '将跳过'
        : policy === 'overwrite'
          ? '将覆盖'
          : `将重命名为 ${result.suggestedName ?? '新名称'}`;
      return (
        <span className={`text-xs ${policy === 'rename' ? 'text-accent-text' : 'text-destructive'}`}>
          {label}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-xs text-success">
        <CheckCircle2 className="w-3 h-3" />
        无冲突
      </span>
    );
  };

  return (
    <AnimatePresence>
      <motion.div
        className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
      >
        <motion.div
          ref={modalRef}
          role="dialog"
          aria-modal="true"
          aria-label="发送文件"
          className="bg-background rounded-2xl shadow-2xl w-full max-w-lg max-h-[90dvh] flex flex-col overflow-hidden"
          initial={{ opacity: 0, scale: 0.95, y: 16 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95, y: 16 }}
          transition={{ type: 'spring', stiffness: 350, damping: 30 }}
        >
          {/* 标题 */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-border">
            <div className="flex items-center min-w-0">
              <Upload className="w-5 h-5 mr-3 text-primary shrink-0" />
              <div className="min-w-0">
                <h2 className="text-lg font-semibold text-foreground">发送文件</h2>
                <p className="text-xs text-muted-foreground">
                  {files.length} 个文件 · {formatFileSize(totalSize)}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onCancel}
              className="p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors"
              aria-label="关闭"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="px-6 py-4 space-y-5 overflow-y-auto">
            {/* 目标目录 */}
            <section className="space-y-2">
              <label htmlFor="upload-target" className="flex items-center gap-2 text-sm font-medium text-foreground">
                <FolderOpen className="w-4 h-4 text-muted-foreground" />
                保存位置
              </label>
              <select
                id="upload-target"
                value={targetChoice}
                onChange={(event) => setTargetChoice(event.target.value as 'auto' | UploadCategory)}
                className="w-full px-3 py-2 bg-card border border-border rounded-lg text-base sm:text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="auto">按文件类型自动分类</option>
                {targets.map((target) => (
                  <option key={target.category} value={target.category}>
                    {UPLOAD_CATEGORY_LABELS[target.category]} · {target.path}
                  </option>
                ))}
              </select>
              {targetChoice === 'auto' ? (
                <p className="text-xs text-muted-foreground">
                  图片 / 视频 / 文档 / 压缩包 / Markdown 分别保存到 Host 配置的对应目录
                </p>
              ) : (
                <p className="text-xs text-muted-foreground break-all" title={
                  targets.find((target) => target.category === targetChoice)?.path
                }>
                  {targets.find((target) => target.category === targetChoice)?.path}
                </p>
              )}
              {targetsError && (
                <p className="flex items-start gap-1.5 text-xs text-destructive">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  无法获取 Host 的上传位置：{targetsError}
                </p>
              )}
            </section>

            {/* 文件与冲突预检结果 */}
            <section className="space-y-2">
              <p className="text-sm font-medium text-foreground">文件</p>
              <ul className="max-h-40 overflow-y-auto [&>*+*]:border-t [&>*+*]:border-border border border-border rounded-lg">
                {files.map((file, index) => (
                  <li key={`${file.name}-${file.size}-${file.lastModified}-${index}`} className="flex items-center gap-3 px-3 py-2">
                    <FileIcon className="w-4 h-4 text-muted-foreground shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-foreground truncate" title={file.name}>{file.name}</p>
                      <p className="text-xs text-muted-foreground">{formatFileSize(file.size)}</p>
                    </div>
                    <div className="shrink-0 text-right">{renderFileStatus(index)}</div>
                  </li>
                ))}
              </ul>
            </section>

            {/* 同名文件策略 */}
            <section className="space-y-2">
              <p className="text-sm font-medium text-foreground">
                同名文件处理
                {checking && (
                  <span className="ml-2 inline-flex items-center gap-1 text-xs font-normal text-muted-foreground">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    正在检查目标目录
                  </span>
                )}
              </p>
              <div className="grid gap-2">
                {POLICY_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setPolicy(option.value)}
                    aria-pressed={policy === option.value}
                    className={`text-left px-3 py-2.5 rounded-lg border transition-colors ${
                      policy === option.value
                        ? 'border-primary bg-primary/10'
                        : 'border-border bg-card hover:bg-secondary/50'
                    }`}
                  >
                    <p className="text-sm font-medium text-foreground">
                      {CONFLICT_POLICY_LABELS[option.value]}
                    </p>
                    <p className="text-xs text-muted-foreground">{option.description}</p>
                  </button>
                ))}
              </div>
            </section>

            {/* 覆盖二次确认 */}
            {policy === 'overwrite' && (
              <label className="flex items-start gap-2 px-3 py-2.5 rounded-lg border border-destructive/40 bg-destructive/5 text-sm">
                <input
                  type="checkbox"
                  checked={overwriteConfirmed}
                  onChange={(event) => setOverwriteConfirmed(event.target.checked)}
                  className="mt-0.5 accent-destructive"
                />
                <span className="text-foreground">
                  {conflictCount > 0
                    ? `我确认覆盖 ${conflictCount} 个同名文件，覆盖后无法恢复`
                    : '我确认：若目标目录存在同名文件将被覆盖'}
                </span>
              </label>
            )}

            {precheckError && (
              <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                {precheckError}
              </p>
            )}
          </div>

          {/* 底部操作 */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 sm:py-4 border-t border-border">
            <p className="text-xs text-muted-foreground">
              {skippedFiles.length > 0
                ? `跳过 ${skippedFiles.length} 个，发送 ${filesToSend.length} 个`
                : `共 ${filesToSend.length} 个文件`}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onCancel}
                className="px-4 py-2 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded-lg transition-colors"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleStart}
                disabled={!canStart}
                className="flex items-center gap-1.5 px-4 py-2 bg-primary hover:bg-primary/90 disabled:bg-secondary disabled:cursor-not-allowed text-white text-sm font-medium rounded-lg transition-colors"
              >
                <Upload className="w-4 h-4" />
                {checking ? '检查中…' : allSkipped ? '全部跳过' : `发送 ${filesToSend.length} 个`}
              </button>
            </div>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}
