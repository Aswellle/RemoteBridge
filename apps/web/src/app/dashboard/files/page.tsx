'use client';

import { useState, useEffect, useRef, useCallback, useMemo, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FolderOpen, Loader2, HardDrive, ChevronUp } from 'lucide-react';
import { toast } from 'sonner';
import FilePreview from '@/components/previews/FilePreview';
import TransferCenter from '@/components/TransferCenter';
import FileList from '@/components/FileList';
import FileShortcuts from '@/components/FileShortcuts';
import Breadcrumb from '@/components/Breadcrumb';
import NotConnected from '@/components/ui/NotConnected';
import { useDialogA11y } from '@/components/ui/Dialog';
import { useAppStore } from '@/store/app-store';
import { useWebSocket } from '@/hooks/useWebSocket';
import { buildTransferRows, isActiveTransfer } from '@/lib/transfer-view';
import { FileEntry } from '@remotebridge/shared';

export default function FilesPage() {
  const { connectionStatus, sessionId, hostId, currentPath, dirEntries, isLoadingDir, listDir, listAllowed, requestDownload } = useAppStore(
    useShallow((s) => ({
      connectionStatus: s.connectionStatus,
      sessionId: s.sessionId,
      hostId: s.hostInfo?.hostId ?? '',
      currentPath: s.currentPath,
      dirEntries: s.dirEntries,
      isLoadingDir: s.isLoadingDir,
      listDir: s.listDir,
      listAllowed: s.listAllowed,
      requestDownload: s.requestDownload,
    })),
  );
  const { connect } = useWebSocket();
  const [previewFile, setPreviewFile] = useState<{
    path: string;
    name: string;
    extension: string;
  } | null>(null);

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
    for (const entry of entries) {
      requestDownload(entry.path, { promptSaveTarget: false });
    }
    toast.success('已加入下载队列', { description: `${entries.length} 个文件` });
  };

  // 行内下载：用户明确点了某一个文件，保留保存位置选择器；
  // 只有批量下载才跳过（连续弹窗会被浏览器拦截）
  const handleDownload = (entry: FileEntry) => {
    requestDownload(entry.path);
  };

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
        {/* 左侧: 文件浏览（自身的滚动区） */}
        <section
          aria-label="文件浏览"
          className="min-w-0 px-4 pb-24 pt-6 sm:px-6 sm:pt-8 xl:h-full xl:min-h-0 xl:flex-1 xl:overflow-y-auto xl:overscroll-contain xl:px-8 xl:pb-8 xl:pt-6"
          inert={transferOpen}
        >
          {/* 标题仅供读屏与标题层级，不再占用首屏一行空间 */}
          <h1 className="sr-only text-2xl font-semibold">文件浏览</h1>

          {/* 收藏与最近访问 */}
          <FileShortcuts hostId={hostId} currentPath={currentPath} onNavigate={handleDirClick} />

          {/* 面包屑 */}
          <Breadcrumb items={breadcrumbs} onNavigate={handleBreadcrumbClick} />

          {/* 文件列表：用扁平边框建立边界，不再使用悬浮阴影卡片 */}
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
        className="xl:hidden fixed inset-x-0 bottom-0 z-30 border-t border-border bg-card px-4 py-2 shadow-lg"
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
          className="absolute inset-x-0 bottom-0 flex h-[min(75dvh,560px)] flex-col overflow-hidden rounded-t-2xl border-t border-border bg-card shadow-2xl focus:outline-hidden"
        >
          <TransferCenter onClose={closeTransferSheet} />
        </div>
      </div>

      {/* 预览弹窗 */}
      {previewFile && (
        <FilePreview
          filePath={previewFile.path}
          fileName={previewFile.name}
          fileExtension={previewFile.extension}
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
      className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-foreground transition-colors hover:bg-secondary/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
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
