import { useEffect, useRef, useState, useCallback } from 'react';
import { AlertCircle, Check, Copy, FolderOpen, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Badge, Button, EmptyState, IconButton, Input, PageHeader, Skeleton, showToast } from '../components/ui';

// 目录在界面上的显示名：优先别名，其次路径最后一段，避免把整条路径当标题
function getDirectoryDisplayName(dir: { label?: string; path?: string }): string {
  const label = typeof dir?.label === 'string' ? dir.label.trim() : '';
  if (label) return label;
  const path = typeof dir?.path === 'string' ? dir.path : '';
  const segments = path.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] || path || '未命名目录';
}

/**
 * 共享目录页（原 App.tsx 内联视图）。
 *
 * 目录列表与增删改/别名/权限操作都在本组件内完成；不注册任何 IPC 事件监听器，
 * 仅按用户操作调用主进程接口并依据真实返回值反馈。`isLoading` 来自 AppShell 的
 * 系统信息加载态，与首次目录拉取共同决定骨架屏。
 */
export default function DirectoriesPage({ isLoading }: { isLoading: boolean }) {
  const [isLoadingDirs, setIsLoadingDirs] = useState(true);
  const [directories, setDirectories] = useState<any[]>([]);
  const [editingAlias, setEditingAlias] = useState<number | null>(null);
  const [aliasValue, setAliasValue] = useState('');
  const [aliasError, setAliasError] = useState('');
  const [savingAliasId, setSavingAliasId] = useState<number | null>(null);
  const [pendingRemoveId, setPendingRemoveId] = useState<number | null>(null);
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [showClearAllConfirm, setShowClearAllConfirm] = useState(false);
  const [isClearingAll, setIsClearingAll] = useState(false);
  const [updatingPermissionId, setUpdatingPermissionId] = useState<number | null>(null);
  const [directoryError, setDirectoryError] = useState<{ dirId: number | null; message: string } | null>(null);
  const removeTriggerRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const clearAllTriggerRef = useRef<HTMLButtonElement>(null);

  const handleClearAllDirectories = async () => {
    if (isClearingAll) return;
    setDirectoryError(null);
    setIsClearingAll(true);
    try {
      const result = await window.electronAPI.clearAllDirectories();
      if (!result?.success) {
        setDirectoryError({ dirId: null, message: '清空共享目录失败，请重试。' });
        return;
      }
      setDirectories([]);
      setShowClearAllConfirm(false);
      setPendingRemoveId(null);
      setEditingAlias(null);
      showToast('success', '已清空全部共享目录');
    } catch (err: any) {
      setDirectoryError({
        dirId: null,
        message: `清空共享目录失败：${err?.message || '请稍后重试'}`,
      });
    } finally {
      setIsClearingAll(false);
    }
  };

  // 复用同一份目录列表刷新逻辑，保存/移除后以主进程返回为准
  const reloadDirectories = useCallback(async () => {
    const dirs = await window.electronAPI.listDirectories();
    setDirectories(dirs);
  }, []);

  // 添加目录
  const handleAddDirectory = async () => {
    setDirectoryError(null);
    try {
      const path = await window.electronAPI.selectDirectory();
      if (!path) return;
      const result = await window.electronAPI.addDirectory(path);
      if (result && result.success === false) {
        setDirectoryError({
          dirId: null,
          message: `添加目录失败：${result.error || '请重试'}`,
        });
        return;
      }
      await reloadDirectories();
      showToast('success', '已添加共享目录');
    } catch (err: any) {
      setDirectoryError({
        dirId: null,
        message: `添加目录失败：${err?.message || '请稍后重试'}`,
      });
    }
  };

  // 移除单个目录：先由行内确认区确认，再执行并反馈结果
  const handleRemoveDirectory = async (dir: any) => {
    if (removingId !== null) return;
    setDirectoryError(null);
    setRemovingId(dir.id);
    const name = getDirectoryDisplayName(dir);
    try {
      const result = await window.electronAPI.removeDirectory(dir.id);
      if (result && result.success === false) {
        setDirectoryError({
          dirId: dir.id,
          message: `移除「${name}」失败，请重试。`,
        });
        return;
      }
      await reloadDirectories();
      setPendingRemoveId(null);
      showToast('success', `已移除共享目录「${name}」`);
    } catch (err: any) {
      setDirectoryError({
        dirId: dir.id,
        message: `移除「${name}」失败：${err?.message || '请稍后重试'}`,
      });
    } finally {
      setRemovingId(null);
    }
  };

  // 修改远端权限：以主进程返回结果为准，失败时保留原权限并显示原因
  const handleUpdatePermission = async (dir: any, permission: string) => {
    if (updatingPermissionId !== null) return;
    setDirectoryError(null);
    setUpdatingPermissionId(dir.id);
    const name = getDirectoryDisplayName(dir);
    try {
      const result = (await window.electronAPI.updatePermission(dir.id, permission)) as
        | { success?: boolean; error?: string }
        | undefined;
      if (result && result.success === false) {
        setDirectoryError({
          dirId: dir.id,
          message: `「${name}」权限保存失败：${result.error || '请重试'}`,
        });
        return;
      }
      await reloadDirectories();
      showToast('success', '目录权限已更新');
    } catch (err: any) {
      setDirectoryError({
        dirId: dir.id,
        message: `「${name}」权限保存失败：${err?.message || '请稍后重试'}`,
      });
    } finally {
      setUpdatingPermissionId(null);
    }
  };

  // 编辑别名
  const handleEditAlias = (dir: any) => {
    setDirectoryError(null);
    setEditingAlias(dir.id);
    setAliasValue(dir.label || '');
    setAliasError('');
    setPendingRemoveId(null);
  };

  const handleCancelAliasEdit = () => {
    setEditingAlias(null);
    setAliasError('');
  };

  // 保存别名：失败时保留草稿与编辑态，直到用户修改或取消
  const handleSaveAlias = async (dirId: number) => {
    if (savingAliasId !== null) return;
    setAliasError('');
    setSavingAliasId(dirId);
    try {
      const result = await window.electronAPI.saveAlias(dirId, aliasValue);
      if (result && result.success === false) {
        setAliasError(`保存别名失败：${result.error || '请重试'}`);
        return;
      }
      setDirectories(prev =>
        prev.map(d => (d.id === dirId ? { ...d, label: aliasValue } : d))
      );
      setEditingAlias(null);
      showToast('success', '别名已保存');
    } catch (err: any) {
      setAliasError(`保存别名失败：${err?.message || '请稍后重试'}`);
    } finally {
      setSavingAliasId(null);
    }
  };

  // 复制目录完整路径
  const handleCopyDirectoryPath = async (dir: any) => {
    try {
      await navigator.clipboard.writeText(dir.path || '');
      showToast('success', '目录路径已复制');
    } catch {
      showToast('error', '复制路径失败', '请选中路径文本手动复制');
    }
  };

  // 加载目录列表：首次加载完成前显示骨架屏，避免闪现空状态
  useEffect(() => {
    async function loadDirs() {
      try {
        const dirs = await window.electronAPI.listDirectories();
        setDirectories(dirs);
      } catch (err) {
        console.error('加载目录失败:', err);
        setDirectoryError({ dirId: null, message: '读取共享目录列表失败。请检查本地数据库后点击下方「重新加载」。' });
      } finally {
        setIsLoadingDirs(false);
      }
    }
    loadDirs();
  }, []);

  const showSkeleton = isLoading || isLoadingDirs;

  return (
  <div className="p-8">
    <PageHeader
      title="共享目录"
      subtitle="管理远程设备可访问的目录。只读权限可浏览与预览，允许下载权限可下载原文件。新添加的目录默认允许下载，可在列表中改为只读。"
      actions={
        !showSkeleton && directories.length > 0 ? (
          <Button
            variant="primary"
            size="md"
            onClick={handleAddDirectory}
          >
            <Plus className="size-4" aria-hidden="true" />
            添加目录
          </Button>
        ) : undefined
      }
    />

    {directoryError && directoryError.dirId === null && (
      <div
        role="alert"
        className="mb-4 flex items-start gap-2 rounded-lg border border-destructive/40 bg-surface-danger/10 px-3 py-2 text-sm text-danger-text"
      >
        <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span className="flex-1">{directoryError.message}</span>
        {directoryError.message.startsWith('读取共享目录列表失败') && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setIsLoadingDirs(true);
              reloadDirectories()
                .then(() => setDirectoryError(null))
                .catch(() => {})
                .finally(() => setIsLoadingDirs(false));
            }}
          >
            重新加载
          </Button>
        )}
      </div>
    )}

    {showSkeleton ? (
      // 目录列表骨架屏
      <div className="space-y-3">
        {[...Array(3)].map((_, i) => (
          <div key={i} className="bg-surface-raised rounded-xl p-5 flex items-center justify-between">
            <div className="flex items-center gap-3 flex-1">
              <Skeleton className="w-10 h-10 rounded-lg" />
              <div className="space-y-2 flex-1">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            </div>
            <div className="flex gap-2">
              <Skeleton className="h-8 w-16" />
              <Skeleton className="h-8 w-16" />
            </div>
          </div>
        ))}
      </div>
    ) : directories.length === 0 ? (
      <div className="rounded-xl border border-border/60 bg-surface-raised">
        <EmptyState
          icon={<FolderOpen aria-hidden="true" />}
          title="尚未添加共享目录"
          description="添加一个本机目录后，远程设备才能浏览其中的文件。只读权限仅可浏览与预览，允许下载权限可下载原文件。"
          action={
            <Button variant="primary" size="md" onClick={handleAddDirectory}>
              <Plus className="size-4" aria-hidden="true" />
              添加共享目录
            </Button>
          }
        />
      </div>
    ) : (
      <>
        <div className="space-y-3">
          {directories.map((dir: any) => {
            const displayName = getDirectoryDisplayName(dir);
            const isDownload = dir.permission === 'download';
            const isEditing = editingAlias === dir.id;
            const isConfirmingRemove = pendingRemoveId === dir.id;
            const isRemoving = removingId === dir.id;
            const isUpdatingPermission = updatingPermissionId === dir.id;
            const isSavingAlias = savingAliasId === dir.id;
            const rowError = directoryError && directoryError.dirId === dir.id
              ? directoryError.message
              : null;
            return (
              <div key={dir.id} className="bg-surface-raised rounded-lg p-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-start gap-4 min-w-0 flex-1">
                    {/* 目录图标 */}
                    <div className="size-10 rounded-lg bg-surface-subtle flex items-center justify-center shrink-0">
                      <FolderOpen className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p
                          className="text-sm font-medium text-foreground truncate max-w-full"
                          title={displayName}
                        >
                          {displayName}
                        </p>
                        <Badge tone={isDownload ? 'info' : 'neutral'}>
                          {isDownload ? '允许下载' : '只读'}
                        </Badge>
                      </div>
                      {isEditing ? (
                        <div className="mt-2">
                          <div className="flex items-center gap-2">
                            <Input
                              type="text"
                              value={aliasValue}
                              maxLength={64}
                              onChange={(e) => {
                                setAliasValue(e.target.value);
                                if (aliasError) setAliasError('');
                              }}
                              placeholder="输入别名（最多 64 个字符）…"
                              aria-label={`「${displayName}」的别名`}
                              className="h-8 w-full max-w-64 text-xs"
                              autoFocus
                              disabled={isSavingAlias}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleSaveAlias(dir.id);
                                }
                                if (e.key === 'Escape') {
                                  e.preventDefault();
                                  handleCancelAliasEdit();
                                }
                              }}
                            />
                            <IconButton
                              icon={<Check className="w-4 h-4" aria-hidden="true" />}
                              label={isSavingAlias ? '保存中…' : '保存别名'}
                              disabled={isSavingAlias}
                              onClick={() => handleSaveAlias(dir.id)}
                            />
                            <IconButton
                              icon={<X className="w-4 h-4" aria-hidden="true" />}
                              label="取消编辑别名"
                              disabled={isSavingAlias}
                              onClick={handleCancelAliasEdit}
                            />
                          </div>
                          {aliasError && (
                            <p role="alert" className="mt-1 text-xs text-danger-text">
                              {aliasError}
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="mt-1 flex items-center gap-1 min-w-0">
                          <p
                            className="font-mono text-xs text-muted-foreground truncate"
                            title={dir.path}
                          >
                            {dir.path}
                          </p>
                          <IconButton
                            icon={<Copy className="w-4 h-4" aria-hidden="true" />}
                            label={`复制「${displayName}」的完整路径`}
                            className="size-7"
                            onClick={() => handleCopyDirectoryPath(dir)}
                          />
                        </div>
                      )}
                      {rowError && (
                        <p role="alert" className="mt-2 text-xs text-danger-text">
                          {rowError}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 ml-4">
                    {isConfirmingRemove ? (
                      <div
                        role="group"
                        aria-label={`确认移除「${displayName}」`}
                        className="flex flex-wrap items-center justify-end gap-2"
                        onKeyDown={(e) => {
                          if (e.key === 'Escape' && !isRemoving) {
                            e.stopPropagation();
                            setPendingRemoveId(null);
                            setTimeout(() => removeTriggerRefs.current.get(dir.id)?.focus(), 0);
                          }
                        }}
                      >
                        <p className="text-xs text-danger-text max-w-64">
                          移除后，远端设备下一次访问将无法继续读取该目录。
                        </p>
                        <Button
                          variant="ghost"
                          size="sm"
                          autoFocus
                          disabled={isRemoving}
                          onClick={() => {
                            setPendingRemoveId(null);
                            setTimeout(() => removeTriggerRefs.current.get(dir.id)?.focus(), 0);
                          }}
                        >
                          取消
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={isRemoving}
                          onClick={() => handleRemoveDirectory(dir)}
                        >
                          {isRemoving ? '移除中…' : '确认移除'}
                        </Button>
                      </div>
                    ) : (
                      <>
                        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span>权限</span>
                          <select
                            value={dir.permission}
                            aria-label={`更改「${displayName}」的远端权限`}
                            disabled={isUpdatingPermission}
                            onChange={(e) => handleUpdatePermission(dir, e.target.value)}
                            className="h-8 px-3 bg-surface-subtle border border-transparent rounded-sm text-sm text-foreground disabled:opacity-60 focus:border-accent-border/30 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
                          >
                            <option value="readonly">只读</option>
                            <option value="download">允许下载</option>
                          </select>
                        </label>
                        {isUpdatingPermission && (
                          <span role="status" className="text-xs text-muted-foreground">
                            保存中…
                          </span>
                        )}
                        <IconButton
                          icon={<Pencil className="w-4 h-4" aria-hidden="true" />}
                          label={`编辑「${displayName}」的别名`}
                          disabled={isUpdatingPermission}
                          onClick={() => handleEditAlias(dir)}
                        />
                        <IconButton
                          icon={<Trash2 className="w-4 h-4" aria-hidden="true" />}
                          tone="danger"
                          label={`移除「${displayName}」`}
                          disabled={isUpdatingPermission}
                          ref={(el) => {
                            if (el) removeTriggerRefs.current.set(dir.id, el);
                            else removeTriggerRefs.current.delete(dir.id);
                          }}
                          onClick={() => {
                            setPendingRemoveId(dir.id);
                            setEditingAlias(null);
                          }}
                        />
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* 低频危险操作与主操作分离，避免误触 */}
        <section
          aria-labelledby="dirs-danger-zone-heading"
          className="mt-8 rounded-xl border border-destructive/30 bg-surface-raised p-5"
        >
          <h2 id="dirs-danger-zone-heading" className="text-sm font-semibold text-foreground">
            危险操作
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            清空全部共享目录后，远端设备将无法再访问这些目录。此操作不可撤销。
          </p>
          {showClearAllConfirm ? (
            <div
              role="group"
              aria-label="确认清空全部共享目录"
              className="mt-3 flex flex-wrap items-center gap-2"
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !isClearingAll) {
                  e.stopPropagation();
                  setShowClearAllConfirm(false);
                  setTimeout(() => clearAllTriggerRef.current?.focus(), 0);
                }
              }}
            >
              <p className="text-sm text-danger-text">
                确认清空全部 {directories.length} 个共享目录？
              </p>
              <Button
                variant="ghost"
                size="sm"
                autoFocus
                disabled={isClearingAll}
                onClick={() => {
                  setShowClearAllConfirm(false);
                  setTimeout(() => clearAllTriggerRef.current?.focus(), 0);
                }}
              >
                取消
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={isClearingAll}
                onClick={handleClearAllDirectories}
              >
                {isClearingAll ? '清空中…' : '确认清空全部目录'}
              </Button>
            </div>
          ) : (
            <Button
              ref={clearAllTriggerRef}
              variant="danger"
              size="sm"
              className="mt-3"
              onClick={() => setShowClearAllConfirm(true)}
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" />
              清空全部目录
            </Button>
          )}
        </section>
      </>
    )}
  </div>
  );
}
