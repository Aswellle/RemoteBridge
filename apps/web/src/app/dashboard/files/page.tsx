'use client';

import { useState, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FolderOpen, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import FilePreview from '@/components/previews/FilePreview';
import TransferCenter from '@/components/TransferCenter';
import FileList from '@/components/FileList';
import FileShortcuts from '@/components/FileShortcuts';
import Breadcrumb from '@/components/Breadcrumb';
import NotConnected from '@/components/ui/NotConnected';
import { useAppStore } from '@/store/app-store';
import { useWebSocket } from '@/hooks/useWebSocket';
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
      <div className="px-4 sm:px-6 lg:px-8 py-6 sm:py-8 flex flex-col lg:flex-row gap-4 lg:gap-6 h-full">
        {/* 左侧: 文件浏览 */}
        <div className="flex-1 min-w-0">
          <h2 className="text-xl sm:text-2xl font-semibold mb-4 sm:mb-6">文件浏览</h2>

          {/* 收藏与最近访问 */}
          <FileShortcuts hostId={hostId} currentPath={currentPath} onNavigate={handleDirClick} />

          {/* 面包屑 */}
          <Breadcrumb items={breadcrumbs} onNavigate={handleBreadcrumbClick} />

          {/* 文件列表 */}
          <div className="mt-4 bg-card rounded-lg shadow-lg overflow-hidden">
            {isLoadingDir ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="animate-spin h-8 w-8 text-primary mr-3" />
                <span className="text-muted-foreground">加载中…</span>
              </div>
            ) : (
              <FileList
                key={currentPath ?? '__allowed_root__'}
                entries={dirEntries}
                onDirClick={handleDirClick}
                onFileClick={handleFileClick}
                onBulkDownload={handleBulkDownload}
                isRootView={!currentPath}
              />
            )}
          </div>
        </div>

        {/* 右侧: 传输中心 */}
        <div className="w-full lg:w-96 shrink-0 h-[420px] lg:h-[calc(100dvh-12rem)]">
          <TransferCenter />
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

// ===== 面包屑路径构建 =====
function buildBreadcrumbs(currentPath: string | null): Array<{ name: string; path: string }> {
  if (!currentPath) return [];

  const parts: Array<{ name: string; path: string }> = [];
  const isWindows = currentPath.includes('\\') || /^[A-Z]:/i.test(currentPath);

  if (isWindows) {
    const drive = currentPath.match(/^([A-Z]:)/i)?.[1] || 'C:';
    parts.push({ name: drive, path: `${drive}\\` });
  } else {
    parts.push({ name: '/', path: '/' });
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
