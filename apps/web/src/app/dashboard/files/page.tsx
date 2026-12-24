'use client';

import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  type ChangeEvent,
  type DragEvent as ReactDragEvent,
  type RefObject,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FolderOpen, Loader2, HardDrive, ChevronUp, UploadCloud, Eye, Download } from 'lucide-react';
import { toast } from 'sonner';
import FilePreview from '@/components/previews/FilePreview';
import TransferCenter from '@/components/TransferCenter';
import FileList from '@/components/FileList';
import FileShortcuts from '@/components/FileShortcuts';
import Breadcrumb from '@/components/Breadcrumb';
import UploadDialog from '@/components/UploadDialog';
import NotConnected from '@/components/ui/NotConnected';
import { useDialogA11y } from '@/components/ui/Dialog';
import { useAppStore } from '@/store/app-store';
import { useWebSocket } from '@/hooks/useWebSocket';
import { buildTransferRows, isActiveTransfer } from '@/lib/transfer-view';
import type { UploadPlan } from '@/lib/upload-plan';
import { filesFromDataTransfer } from '@/lib/upload/dropped-files';
import { pickUploadFiles } from '@/lib/upload/pick-files';
import { logger } from '@/lib/logger';
import { FileEntry } from '@remotebridge/shared';
import { canDownloadFile, resolveBrowsePermission } from '@/lib/file-permission';

/** 拖拽/投放事件只处理携带文件的拖拽，拖动选中的文本不应触发上传 */
function carriesFiles(dataTransfer: DataTransfer | null): boolean {
  return dataTransfer !== null && Array.from(dataTransfer.types).includes('Files');
}

export default function FilesPage() {
  const { connectionStatus, sessionId, hostId, currentPath, dirEntries, sharedRoots, isLoadingDir, listDir, listAllowed, requestDownload, sendFile } = useAppStore(
    useShallow((s) => ({
      connectionStatus: s.connectionStatus,
      sessionId: s.sessionId,
      hostId: s.hostInfo?.hostId ?? '',
      currentPath: s.currentPath,
      dirEntries: s.dirEntries,
      sharedRoots: s.sharedRoots,
      isLoadingDir: s.isLoadingDir,
      listDir: s.listDir,
      listAllowed: s.listAllowed,
      requestDownload: s.requestDownload,
      sendFile: s.sendFile,
    })),
  );
  const { connect } = useWebSocket();
  const [previewFile, setPreviewFile] = useState<{
    path: string;
    name: string;
    extension: string;
  } | null>(null);

  // 上传：拖拽投放与按钮选择都先进入确认框，由用户确认保存位置与同名策略
  const [pendingFiles, setPendingFiles] = useState<File[] | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 移动端传输面板：桌面端固定侧栏保持不变，小屏改为底部摘要条 + 可展开面板
  const [transferOpen, setTransferOpen] = useState(false);
  const transferTriggerRef = useRef<HTMLButtonElement | null>(null);
  const transferSheetRef = useRef<HTMLDivElement | null>(null);
  const closeTransferSheet = useCallback(() => setTransferOpen(false), []);

  // 面板打开时焦点移入面板、Tab/Shift+Tab 在面板内循环、Escape 关闭并归还焦点
  useDialogA11y({
    open: transferOpen,
    containerRef: transferSheetRef,
    onClose: closeTransferSheet,
    returnFocusRef: transferTriggerRef,
    focusContainer: true,
  });

  // 面板打开时窗口放大到桌面断点（xl，与右侧传输侧栏的显示断点一致）：
  // 桌面已有固定传输侧栏，关闭面板并解除主内容 inert
  useEffect(() => {
    if (!transferOpen) return;
    const desktopQuery = window.matchMedia('(min-width: 1280px)');
    const onDesktopChange = (event: MediaQueryListEvent) => {
      if (event.matches) setTransferOpen(false);
    };
    desktopQuery.addEventListener('change', onDesktopChange);
    return () => desktopQuery.removeEventListener('change', onDesktopChange);
  }, [transferOpen]);

  // 初始化 WebSocket 连接 + 加载共享目录白名单
  // 注意：不能瞎猜 Host 的根目录（之前用浏览器自身的 navigator.platform 猜 C:\ 或 /，
  // 既猜错平台又必然不在白名单内）。入口必须是 Host 共享的目录列表。
  useEffect(() => {
    if (connectionStatus === 'connected' && sessionId) {
      connect();
      if (!currentPath && dirEntries.length === 0) {
        listAllowed();
      }
    }
  }, [connectionStatus, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // 点击目录
  const handleDirClick = (path: string) => {
    listDir(path);
  };

  // 点击文件 → 始终打开预览模态；不支持预览的类型由 UnsupportedViewer 展示下载按钮，
  // 统一保证"只有用户主动点击下载按钮才触发下载"
  const handleFileClick = (entry: FileEntry) => {
    setPreviewFile({
      path: entry.path,
      name: entry.name,
      extension: entry.extension,
    });
  };

  // 批量下载：每个文件各走一次真实下载授权请求，进度统一进入传输中心。
  // 不逐文件弹出保存位置对话框（连续弹窗会被浏览器拦截，也无法逐个确认）；
  // 数据先进 OPFS 暂存，完成时统一由浏览器保存。
  const handleBulkDownload = (entries: FileEntry[]) => {
    const allowed = entries.filter((entry) => canDownloadFile(entry, sharedRoots));
    const skipped = entries.length - allowed.length;
    for (const entry of allowed) {
      requestDownload(entry.path, { promptSaveTarget: false });
    }
    if (allowed.length > 0) {
      toast.success('已加入下载队列', {
        description: skipped > 0
          ? `${allowed.length} 个文件（已排除 ${skipped} 个只读目录内的文件）`
          : `${allowed.length} 个文件`,
      });
    } else {
      toast.warning('所选文件均不可下载', { description: '只读共享目录中的文件仅支持在线预览' });
    }
  };

  // 行内下载：用户明确点了某一个文件，保留保存位置选择器；
  // 只有批量下载才跳过（连续弹窗会被浏览器拦截）
  const handleDownload = (entry: FileEntry) => {
    requestDownload(entry.path);
  };

  // 选中文件后先进入确认框：拖拽投放与按钮选择共用同一条流程
  const queueUpload = useCallback((files: File[]) => {
    if (files.length === 0) return;
    setPendingFiles(files);
  }, []);

  const handlePickFiles = async () => {
    const result = await pickUploadFiles();
    if (result.status === 'picked') {
      queueUpload(result.files);
      return;
    }
    // 用户取消时不退回 input，否则取消后会立刻弹出第二个选择器
    if (result.status === 'unsupported') fileInputRef.current?.click();
  };

  const handleFileSelect = (event: ChangeEvent<HTMLInputElement>) => {
    // 必须先复制 files：置空 input.value 会同步清空 FileList
    const selected = Array.from(event.target.files ?? []);
    event.target.value = '';
    queueUpload(selected);
  };

  const handleUploadConfirm = async (plan: UploadPlan) => {
    setPendingFiles(null);
    if (plan.skipped.length > 0) {
      toast.info('已跳过同名文件', {
        description: `${plan.skipped.length} 个文件在目标目录中已存在`,
      });
    }
    for (const file of plan.files) {
      try {
        await sendFile(file, {
          targetCategory: plan.targetCategory,
          conflictPolicy: plan.conflictPolicy,
        });
      } catch (err) {
        logger.error('上传文件失败:', err);
      }
    }
  };

  // 计数而不是布尔值：在子元素之间移动时 dragenter/dragleave 成对触发，
  // 只用布尔值会闪屏；离开整个区域时计数归零才收起投放提示
  const handleDragEnter = (event: ReactDragEvent<HTMLElement>) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  };
  const handleDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (!carriesFiles(event.dataTransfer)) return;
    // 必须阻止默认行为，否则浏览器会拒绝 drop 并直接打开文件
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  // dragleave 的 dataTransfer.types 在部分浏览器里已经清空，不能再用 carriesFiles 过滤，
  // 否则计数减不下来，投放提示会一直停在屏幕上
  const handleDragLeave = () => {
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };
  const handleDrop = (event: ReactDragEvent<HTMLElement>) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    queueUpload(filesFromDataTransfer(event.dataTransfer));
  };

  // 拖到文件浏览区之外时阻止浏览器默认行为：否则松手会让浏览器直接打开该文件，
  // 当前页面连同进行中的传输状态一起被替换掉
  useEffect(() => {
    const preventFileDrop = (event: DragEvent) => {
      if (event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files')) {
        event.preventDefault();
        // 在文件浏览区之外松手：没有进入 drop 处理，必须在这里把投放状态收掉
        if (event.type === 'drop') {
          dragDepthRef.current = 0;
          setDragActive(false);
        }
      }
    };
    window.addEventListener('dragover', preventFileDrop);
    window.addEventListener('drop', preventFileDrop);
    return () => {
      window.removeEventListener('dragover', preventFileDrop);
      window.removeEventListener('drop', preventFileDrop);
    };
  }, []);

  // 面包屑导航（__ALLOWED_ROOT__ 表示回到共享目录列表）
  const handleBreadcrumbClick = (path: string) => {
    if (path === '__ALLOWED_ROOT__') {
      listAllowed();
    } else {
      listDir(path);
    }
  };

  // 构建面包屑路径：第一级始终是“共享目录”入口，
  // 因为盘符根（C:\ 等）通常不在白名单内，点击必然被拒绝
  const breadcrumbs = [
    { name: '共享目录', path: '__ALLOWED_ROOT__' },
    ...buildBreadcrumbs(currentPath),
  ];

  if (connectionStatus !== 'connected') {
    return <NotConnected icon={FolderOpen} description="连接后可浏览远程主机的共享目录和文件" />;
  }

  return (
    <>
      {/* 桌面端（xl+）：固定双栏，左右各自在自己的区域内滚动，互不带动整页滚动 */}
      <div className="flex flex-col xl:h-full xl:min-h-0 xl:flex-row">
        {/* 左侧: 文件浏览（自身的滚动区）；投放只作用于这一区域，不影响右侧传输中心 */}
        <section
          aria-label="文件浏览"
          className="relative min-w-0 px-4 pb-24 pt-6 sm:px-6 sm:pt-8 xl:h-full xl:min-h-0 xl:flex-1 xl:overflow-y-auto xl:overscroll-contain xl:px-8 xl:pb-8 xl:pt-6"
          inert={transferOpen}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {/* 标题仅供读屏与标题层级，不再占用首屏一行空间 */}
          <h1 className="sr-only text-2xl font-semibold">文件浏览</h1>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={handleFileSelect}
            aria-label="选择要上传的文件"
          />

          {/* 拖拽投放提示：覆盖文件浏览区，不拦截指针事件，因此不会打断 dragenter 计数 */}
          {dragActive && (
            <div
              className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-background/80 backdrop-blur-sm"
              aria-hidden="true"
            >
              <div className="flex flex-col items-center gap-1.5 rounded-xl border-2 border-dashed border-primary/60 bg-card px-8 py-10 text-center">
                <UploadCloud className="h-8 w-8 text-primary" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">松开即可上传</p>
                <p className="text-xs text-muted-foreground">文件将发送到主机配置的上传目录</p>
              </div>
            </div>
          )}

          {/* 收藏与最近访问 */}
          <FileShortcuts hostId={hostId} currentPath={currentPath} onNavigate={handleDirClick} />

          {/* 面包屑与上传入口：拖拽之外保留键盘与触屏可达的入口 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Breadcrumb items={breadcrumbs} onNavigate={handleBreadcrumbClick} />
            <button
              type="button"
              onClick={handlePickFiles}
              className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-border px-3 text-sm text-foreground transition-colors hover:bg-secondary pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              <UploadCloud className="h-4 w-4" aria-hidden="true" />
              上传文件
            </button>
          </div>

          {/* 文件列表：用扁平边框建立边界，不再使用悬浮阴影卡片 */}
          {/* 目录权限透明：进入子目录后 FileEntry.permission 为空，这里根据共享白名单根常显权限 */}
          {currentPath && (
            <div
              className={`mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-3 py-2 text-xs ${
                resolveBrowsePermission(currentPath, sharedRoots) === 'readonly'
                  ? 'bg-secondary text-foreground'
                  : 'bg-secondary/50 text-muted-foreground'
              }`}
            >
              {resolveBrowsePermission(currentPath, sharedRoots) === 'readonly' ? (
                <>
                  <Eye className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="font-medium">只读目录</span>
                  <span className="text-muted-foreground">可浏览与在线预览，不支持下载原文件</span>
                </>
              ) : resolveBrowsePermission(currentPath, sharedRoots) === 'download' ? (
                <>
                  <Download className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="font-medium text-foreground">可下载目录</span>
                  <span className="text-muted-foreground">文件支持预览与下载</span>
                </>
              ) : null}
            </div>
          )}

          <div className="mt-4 overflow-hidden rounded-lg border border-border bg-card">
            {isLoadingDir ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="animate-spin h-8 w-8 text-primary mr-3" aria-hidden="true" />
                <span role="status" className="text-muted-foreground">加载中…</span>
              </div>
            ) : (
              <FileList
                key={currentPath ?? '__allowed_root__'}
                entries={dirEntries}
                onDirClick={handleDirClick}
                onFileClick={handleFileClick}
                onBulkDownload={handleBulkDownload}
                onDownload={handleDownload}
                isRootView={!currentPath}
                sharedRoots={sharedRoots}
                onRefreshRoots={listAllowed}
              />
            )}
          </div>
        </section>

        {/* 右侧: 桌面端固定传输中心，贴齐视口边缘，用竖向分隔线与左侧划界 */}
        <aside
          aria-label="传输中心"
          className="hidden xl:flex xl:h-full xl:min-h-0 xl:w-96 xl:shrink-0 xl:flex-col xl:border-l xl:border-border xl:bg-card"
        >
          <TransferCenter />
        </aside>
      </div>

      {/* 移动端: 传输摘要条（固定底部，不占用文件浏览首屏） */}
      <div
        className="xl:hidden fixed inset-x-0 bottom-0 z-30 border-t border-border bg-card px-4 pt-2 pb-[calc(0.5rem_+_env(safe-area-inset-bottom))] shadow-lg"
        inert={transferOpen}
      >
        <MobileTransferSummary
          open={transferOpen}
          onOpen={() => setTransferOpen(true)}
          buttonRef={transferTriggerRef}
        />
      </div>

      {/* 移动端: 传输面板（保持挂载以保留面板内标签选择，关闭时仅隐藏） */}
      <div className={transferOpen ? 'xl:hidden fixed inset-0 z-50' : 'hidden'}>
        <div
          className="absolute inset-0 bg-black/60"
          onClick={closeTransferSheet}
          aria-hidden="true"
        />
        <div
          ref={transferSheetRef}
          id="mobile-transfer-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="传输中心"
          tabIndex={-1}
          className="absolute inset-x-0 bottom-0 flex h-[min(75dvh,560px)] flex-col overflow-hidden rounded-t-2xl border-t border-border bg-card pb-[env(safe-area-inset-bottom)] shadow-2xl focus:outline-hidden"
        >
          <TransferCenter onClose={closeTransferSheet} />
        </div>
      </div>

      {/* 上传确认：选择保存位置与同名策略后再开始发送 */}
      {pendingFiles && (
        <UploadDialog
          files={pendingFiles}
          onCancel={() => setPendingFiles(null)}
          onConfirm={handleUploadConfirm}
        />
      )}

      {/* 预览弹窗 */}
      {previewFile && (
        <FilePreview
          filePath={previewFile.path}
          fileName={previewFile.name}
          fileExtension={previewFile.extension}
          canDownload={canDownloadFile({ path: previewFile.path, type: 'file' }, sharedRoots)}
          onClose={() => setPreviewFile(null)}
        />
      )}
    </>
  );
}

// ===== 移动端传输摘要条 =====
function MobileTransferSummary({
  open,
  onOpen,
  buttonRef,
}: {
  open: boolean;
  onOpen: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  const activeDownloads = useAppStore((s) => s.activeDownloads);
  const messages = useAppStore((s) => s.messages);
  const rows = useMemo(
    () => buildTransferRows(activeDownloads, messages),
    [activeDownloads, messages],
  );
  const activeRows = rows.filter(isActiveTransfer);
  const summaryRow = activeRows[0] ?? rows[0];
  const summaryLabel = !summaryRow
    ? '暂无传输任务'
    : `${summaryRow.fileName}${activeRows.length > 0 ? ` · ${summaryRow.progress}%` : ''}`;

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onOpen}
      aria-expanded={open}
      aria-controls="mobile-transfer-sheet"
      className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-foreground transition-colors hover:bg-secondary/60 pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      <HardDrive className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
      <span className="shrink-0 font-medium">传输中心</span>
      {activeRows.length > 0 ? (
        <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
          {activeRows.length} 进行中
        </span>
      ) : (
        <span className="shrink-0 text-xs text-muted-foreground">空闲</span>
      )}
      <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground">{summaryLabel}</span>
      <ChevronUp className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  );
}

// ===== 面包屑路径构建 =====
function buildBreadcrumbs(currentPath: string | null): Array<{ name: string; path: string }> {
  if (!currentPath) return [];

  const parts: Array<{ name: string; path: string }> = [];
  const isWindows = currentPath.includes('\\') || /^[A-Z]:/i.test(currentPath);

  if (isWindows) {
    const drive = currentPath.match(/^([A-Z]:)/i)?.[1] || 'C:';
    parts.push({ name: drive, path: `${drive}\\` });
  } else {
    // 根级片段用可读名称：仅一个 "/" 的按钮目标太小，也说不清目的地
    parts.push({ name: '根目录', path: '/' });
  }

  const segments = currentPath
    .replace(/^[A-Z]:\\?/i, '')
    .replace(/^\//, '')
    .split(/[/\\]/)
    .filter(Boolean);

  let accumulated = isWindows ? parts[0].path : '/';

  for (const segment of segments) {
    accumulated = isWindows
      ? `${accumulated}${accumulated.endsWith('\\') ? '' : '\\'}${segment}`
      : `${accumulated}${accumulated === '/' ? '' : '/'}${segment}`;

    parts.push({ name: segment, path: accumulated });
  }

  return parts;
}
