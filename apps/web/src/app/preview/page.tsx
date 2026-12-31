'use client';

import { useEffect, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { useFileStream } from '@/hooks/useFileStream';
import { useRangePreview } from '@/hooks/useRangePreview';
import { getFileCategory } from '@remotebridge/shared';
import ImageViewer from '@/components/previews/ImageViewer';
import VideoViewer from '@/components/previews/VideoViewer';
import SheetViewer from '@/components/previews/SheetViewer';
import DocViewer from '@/components/previews/DocViewer';
import PdfViewer from '@/components/previews/PdfViewer';
import { Loader2, AlertTriangle } from 'lucide-react';

function PreviewBody() {
  const params = useSearchParams();
  const filePath = params.get('path');
  const fileName = params.get('name') || 'file';
  const fileExt = params.get('ext') || '';
  // 独立预览页不读取仪表盘 store：按 fail-closed 处理，仅当打开方明确标记
  // download=1（可下载目录）时才提供下载/导出入口，只读目录的新标签页预览不显示
  const downloadAllowed = params.get('download') === '1';
  const category = getFileCategory(fileExt);
  // 视频与 PDF 由浏览器原生控件按需拉区间：只要代理透传 Range 就不必把整份
  // 文件读进内存。探测失败（或类型不适用）时退回完整下载到 Blob 的旧路径。
  const streamable = category === 'video' || category === 'pdf';
  const range = useRangePreview(streamable ? filePath : null, streamable ? fileExt : null);
  // 内容与扩展名不符（如伪装成 .pdf 的 HTML）时不下载整份文件：直接交给
  // PdfViewer 的拒绝态，避免为一份不会被渲染的内容白跑一次传输
  const contentRejected = range.contentVerified === false;
  const shouldDownloadWhole = !contentRejected && (!streamable || range.mode === 'fallback');
  const { blobUrl, loading, error, progress, fetchFile } = useFileStream(
    shouldDownloadWhole ? filePath : null,
  );

  useEffect(() => {
    if (filePath && shouldDownloadWhole) fetchFile();
  }, [filePath, fetchFile, shouldDownloadWhole]);

  if (!filePath) {
    return (
      <div className="flex items-center justify-center h-dvh bg-background">
        <div className="text-center text-muted-foreground">
          <AlertTriangle className="w-12 h-12 mx-auto mb-3" aria-hidden="true" />
          <p role="alert">缺少文件路径参数</p>
        </div>
      </div>
    );
  }

  // 流式路径：探测中或已确认支持 Range 时，直接把代理 URL 交给原生控件
  if (streamable && range.mode === 'stream' && range.streamUrl) {
    if (category === 'video') {
      return <VideoViewer url={range.streamUrl} fileName={fileName} />;
    }
    return <PdfViewer url={range.streamUrl} fileName={fileName} verified downloadAllowed={downloadAllowed} />;
  }

  // 内容确认失败：不下载、不内联渲染，直接给出拒绝态与下载入口
  if (contentRejected && range.streamUrl) {
    return <PdfViewer url={range.streamUrl} fileName={fileName} verified={false} downloadAllowed={downloadAllowed} />;
  }

  if (streamable && range.mode === 'probing') {
    return (
      <div className="flex items-center justify-center h-dvh bg-background">
        <div className="text-center">
          <Loader2 className="animate-spin h-10 w-10 text-primary mx-auto mb-4" aria-hidden="true" />
          <p role="status" className="text-muted-foreground">正在准备 {fileName}…</p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-dvh bg-background">
        <div className="text-center">
          <Loader2 className="animate-spin h-10 w-10 text-primary mx-auto mb-4" aria-hidden="true" />
          <p role="status" className="text-muted-foreground">正在加载 {fileName}…</p>
          {progress > 0 && (
            <div className="mt-3 w-48 mx-auto">
              <div
                role="progressbar"
                aria-label="文件加载进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.min(Math.max(Math.round(progress), 0), 100)}
                className="h-1.5 bg-secondary rounded-full overflow-hidden"
              >
                <div className="h-full bg-primary transition-[width]" style={{ width: `${progress}%` }} />
              </div>
              <p className="text-xs text-muted-foreground mt-1 tabular-nums">{progress}%</p>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-dvh bg-background">
        <div className="text-center text-danger-text">
          <AlertTriangle className="w-12 h-12 mx-auto mb-3" aria-hidden="true" />
          <p role="alert" className="text-lg">{error}</p>
          <p className="text-sm text-muted-foreground mt-2 break-all">{fileName}</p>
        </div>
      </div>
    );
  }

  if (!blobUrl) {
    return null;
  }

  // 根据类别渲染对应查看器
  switch (category) {
    case 'image':
      return <ImageViewer url={blobUrl} fileName={fileName} fullscreen />;
    case 'video':
      return <VideoViewer url={blobUrl} fileName={fileName} />;
    case 'spreadsheet':
      return <SheetViewer url={blobUrl} fileName={fileName} fileExt={fileExt} downloadAllowed={downloadAllowed} />;
    case 'text':
    case 'document':
      return <DocViewer url={blobUrl} fileName={fileName} fileExt={fileExt} />;
    case 'pdf':
      // 回退路径拿到的是 blob URL：组件会自行确认内容，blob 读取不计入代理限流
      return <PdfViewer url={blobUrl} fileName={fileName} downloadAllowed={downloadAllowed} />;
    default:
      return (
        <div className="flex items-center justify-center h-dvh bg-background">
          <div className="text-center text-muted-foreground">
            <AlertTriangle className="w-12 h-12 mx-auto mb-3" aria-hidden="true" />
            <p>不支持预览此文件类型</p>
            <p className="text-sm mt-1 break-all">{fileName}</p>
            {downloadAllowed ? (
              <a href={blobUrl} download={fileName}
                className="mt-4 inline-block px-6 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90">
                下载文件
              </a>
            ) : (
              <p className="mt-4 text-sm text-muted-foreground">该文件所在的共享目录为只读权限，仅支持在线预览，无法下载。</p>
            )}
          </div>
        </div>
      );
  }
}

/**
 * 独立预览页没有仪表盘侧栏提供页面地标：补上 main 与仅读屏可见的标题，
 * 并给出确定高度让 PdfViewer 等 h-full 布局铺满视口。
 */
function PreviewContent() {
  const params = useSearchParams();
  const fileName = params.get('name');
  return (
    <main className="h-dvh">
      <h1 className="sr-only">{fileName ? `文件预览：${fileName}` : '文件预览'}</h1>
      <PreviewBody />
    </main>
  );
}

export default function PreviewPage() {
  return (
    <Suspense fallback={
      <div className="flex items-center justify-center h-dvh bg-background">
        <Loader2 className="animate-spin h-10 w-10 text-primary" aria-hidden="true" />
      </div>
    }>
      <PreviewContent />
    </Suspense>
  );
}
