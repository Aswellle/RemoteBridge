'use client';

import { useEffect, useCallback, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { motion, AnimatePresence } from 'framer-motion';
import { Download, X, Loader2, AlertTriangle, Image, FileText, FileType, Film, FolderOpen, ExternalLink, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import { getFileCategory } from '@remotebridge/shared';
import { requiresFullPagePreview } from '@/lib/preview-render-mode';
import { usePreview } from '@/hooks/usePreview';
import { useRangePreview } from '@/hooks/useRangePreview';
import { useFileStream } from '@/hooks/useFileStream';
import { useAppStore } from '@/store/app-store';
import { canDownloadFile } from '@/lib/file-permission';
import { canShareFile, mimeTypeForExtension, shareFileData } from '@/lib/share-file';
import { logger } from '@/lib/logger';
import { useDialogA11y } from '@/components/ui/Dialog';

// 按需加载预览组件：同一时间只会渲染其中一个，拆分后非激活类型不进入主 bundle
const ImageViewer = dynamic(() => import('@/components/previews/ImageViewer'), { ssr: false });
const TextViewer = dynamic(() => import('@/components/previews/TextViewer'), { ssr: false });
const VideoViewer = dynamic(() => import('@/components/previews/VideoViewer'), { ssr: false });
const UnsupportedViewer = dynamic(() => import('@/components/previews/UnsupportedViewer'), { ssr: false });

// ===== 预览页面 Props =====
interface FilePreviewPageProps {
  filePath: string;
  fileName: string;
  fileExtension: string;
  onClose: () => void;
  /** 显式指定是否允许下载；不传时按 sharedRoots 自动推算 */
  canDownload?: boolean;
}

export default function FilePreview({ filePath, fileName, fileExtension, onClose, canDownload }: FilePreviewPageProps) {
  const sharedRoots = useAppStore((s) => s.sharedRoots);
  const downloadAllowed = canDownload ?? canDownloadFile({ path: filePath, type: 'file' }, sharedRoots);
  const { previewUrl, rawBytes, category, loading, error, isPartial, fileSize, requestPreview, clearPreview } = usePreview();
  const [sharing, setSharing] = useState(false);

  // 判断文件类别（usePreview 返回的 category 来自服务器，本地兜底）
  const localCategory = getFileCategory(fileExtension);
  const effectiveCategory = category !== 'unknown' ? category : localCategory;

  // PR-05: 活跃内容（HTML/SVG）出于安全原因禁止内联预览，强制下载
  const ACTIVE_CONTENT_EXTS: Record<string, true> = {
    html: true,
    htm: true,
    xhtml: true,
    svg: true,
  };
  const isPreviewBlocked = ACTIVE_CONTENT_EXTS[fileExtension.toLowerCase()] === true;
  const isVideo = localCategory === 'video' && !isPreviewBlocked;

  // 视频在弹窗内直接播放：沿用独立预览页的 Range 流式路径，不把整份文件
  // 读进内存；代理不支持 Range 时退回完整下载到 Blob。视频不走 WS 预览请求，
  // 避免同时发生一次多余的整体下载。
  const videoRange = useRangePreview(isVideo ? filePath : null, isVideo ? fileExtension : null);
  const videoNeedsWhole = isVideo && videoRange.mode === 'fallback';
  const {
    blobUrl: videoBlobUrl,
    error: videoFetchError,
    progress: videoProgress,
    fetchFile: fetchVideoFile,
  } = useFileStream(videoNeedsWhole ? filePath : null);
  useEffect(() => {
    if (videoNeedsWhole) fetchVideoFile();
  }, [videoNeedsWhole, fetchVideoFile]);

  const videoSourceUrl = isVideo
    ? videoRange.mode === 'stream'
      ? videoRange.streamUrl
      : videoBlobUrl
    : null;
  const videoLoading = isVideo && (
    videoRange.mode === 'probing' ||
    (videoRange.mode === 'fallback' && !videoBlobUrl && !videoFetchError)
  );
  const videoError = isVideo && videoRange.mode === 'fallback' ? videoFetchError : null;
  const videoReady = isVideo && !!videoSourceUrl && !videoLoading && !videoError;

  // PDF 用新标签打开（Chrome 内置 PDF 阅读器全屏体验），防止 StrictMode 双触发
  const pdfOpenedRef = useRef(false);
  useEffect(() => {
    if (effectiveCategory === 'pdf' && previewUrl && !pdfOpenedRef.current) {
      pdfOpenedRef.current = true;
      window.open(previewUrl, '_blank', 'noopener');
      onClose();
    }
  }, [effectiveCategory, previewUrl, onClose]);

  // 请求预览（未知类型无需网络请求，直接展示 UnsupportedViewer；
  // 视频由上面的 Range 流式/回退路径自行取内容）
  const skipPreviewRequest = localCategory === 'unknown' || isPreviewBlocked || localCategory === 'video';
  useEffect(() => {
    if (skipPreviewRequest) {
      return () => { clearPreview(); };
    }
    requestPreview(filePath);
    return () => {
      clearPreview();
    };
  }, [filePath, requestPreview, clearPreview, skipPreviewRequest]);
  // 统一焦点圈定 + ESC 关闭 + 关闭后焦点归还给触发元素
  const modalRef = useRef<HTMLDivElement>(null);
  useDialogA11y({
    open: true,
    containerRef: modalRef,
    onClose,
  });

  // 下载文件
  const handleDownload = useCallback(() => {
    try {
      const { requestDownload } = useAppStore.getState();
      requestDownload(filePath, { permission: downloadAllowed ? 'download' : 'readonly' });
    } catch (err) {
      logger.error('下载请求失败:', err);
    }
  }, [filePath, downloadAllowed]);

  // 在新标签页全屏打开文件 — 跳转到独立预览页
  const handleOpenNewTab = useCallback(() => {
    try {
      const params = new URLSearchParams({
        path: filePath,
        name: fileName,
        ext: fileExtension,
        // 独立预览页按 fail-closed 处理：只有明确标记 download=1 才显示下载/导出入口
        download: downloadAllowed ? '1' : '0',
      });
      window.open(`/preview?${params.toString()}`, '_blank', 'noopener');
    } catch (err) {
      logger.error('新标签页打开失败:', err);
    }
  }, [filePath, fileName, fileExtension, downloadAllowed]);

  // 分享只针对用户当前明确打开、且允许下载原文件的文件（只读目录只能在线预览，
  // 不能把完整内容经系统分享导出）；同时要求内容已完整加载且大小受限
  const shareable = downloadAllowed
    && !isPreviewBlocked
    && localCategory !== 'unknown'
    && (isVideo
      ? videoReady && canShareFile(videoRange.totalBytes ?? 0, false, downloadAllowed)
      : !loading && !error && canShareFile(fileSize, isPartial, downloadAllowed));

  const handleShare = useCallback(async () => {
    if (sharing || !downloadAllowed) return;
    setSharing(true);
    try {
      let data: ArrayBuffer | null = null;
      if (rawBytes) {
        data = rawBytes.slice().buffer;
      } else if (previewUrl) {
        data = await (await fetch(previewUrl)).arrayBuffer();
      } else if (videoSourceUrl) {
        data = await (await fetch(videoSourceUrl, { credentials: 'include' })).arrayBuffer();
      }
      if (!data) return;

      const shared = await shareFileData({
        fileName,
        mimeType: mimeTypeForExtension(fileExtension),
        data,
      });
      if (!shared) {
        toast.info('无法分享文件', { description: '当前浏览器不支持系统分享文件' });
      }
    } catch (err) {
      logger.error('分享文件失败:', err);
      toast.error('分享失败', { description: '请稍后重试或改用下载' });
    } finally {
      setSharing(false);
    }
  }, [sharing, downloadAllowed, rawBytes, previewUrl, videoSourceUrl, fileName, fileExtension]);

  const CategoryIcon = effectiveCategory === 'image' ? Image
    : effectiveCategory === 'video' ? Film
    : effectiveCategory === 'text' ? FileText
    : effectiveCategory === 'pdf' ? FileType
    : FolderOpen;

  return (
    <AnimatePresence>
      {/* 遮罩层：不绑定 onClick，只有 × 按钮和 ESC 键可关闭 */}
      <motion.div
        className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
      >
        {/* 模态框：阻止冒泡，防止内容区点击透传到遮罩 */}
        <motion.div
          className={`bg-background rounded-2xl shadow-2xl w-full max-w-5xl flex flex-col overflow-hidden ${
            isVideo
              ? 'h-[min(80dvh,760px)] max-h-[calc(100dvh-2rem)]'
              : 'max-h-[90dvh]'
          }`}
          role="dialog"
          aria-modal="true"
          aria-labelledby="file-preview-title"
          tabIndex={-1}
          ref={modalRef}
          initial={{ opacity: 0, scale: 0.9, y: 20 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.9, y: 20 }}
          transition={{ type: 'spring', stiffness: 350, damping: 30 }}
          onClick={(e: React.MouseEvent) => e.stopPropagation()}
        >
          {/* 标题栏 */}
          <div className="flex shrink-0 items-center justify-between px-4 py-3 sm:px-6 sm:py-4 border-b border-border">
            <div className="flex items-center min-w-0">
              <CategoryIcon className="w-5 h-5 mr-2 sm:mr-3 text-muted-foreground shrink-0" aria-hidden="true" />
              <h2 id="file-preview-title" className="text-base sm:text-lg font-semibold text-foreground truncate">{fileName}</h2>
              {!downloadAllowed && (
                <span className="ml-2 inline-flex shrink-0 items-center rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-foreground">
                  只读
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 sm:gap-3 shrink-0 ml-2 sm:ml-4">
              <button
                onClick={handleOpenNewTab}
                className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] flex items-center justify-center gap-1.5 p-2 sm:px-4 sm:py-2 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded-lg transition-colors"
                title="在新标签页全屏打开"
                aria-label="新标签页打开"
              >
                <ExternalLink className="w-4 h-4" aria-hidden="true" />
                <span className="hidden sm:inline">新标签页打开</span>
              </button>
              {shareable && (
                <button
                  onClick={handleShare}
                  disabled={sharing}
                  className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] flex items-center justify-center gap-1.5 p-2 sm:px-4 sm:py-2 bg-secondary hover:bg-secondary/80 disabled:opacity-60 text-foreground text-sm rounded-lg transition-colors"
                  title="分享文件"
                  aria-label="分享文件"
                >
                  {sharing ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Share2 className="w-4 h-4" aria-hidden="true" />}
                  <span className="hidden sm:inline">分享</span>
                </button>
              )}
              {downloadAllowed && (
                <button
                  onClick={handleDownload}
                  className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] flex items-center justify-center gap-1.5 p-2 sm:px-4 sm:py-2 bg-primary hover:bg-primary/90 text-primary-foreground text-sm rounded-lg transition-colors"
                  aria-label="下载文件"
                >
                  <Download className="w-4 h-4" aria-hidden="true" />
                  <span className="hidden sm:inline">下载</span>
                </button>
              )}
              <button
                onClick={onClose}
                className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] flex items-center justify-center gap-1.5 p-2 sm:px-4 sm:py-2 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded-lg transition-colors"
                aria-label="关闭预览"
              >
                <X className="w-4 h-4" aria-hidden="true" />
                <span className="hidden sm:inline">关闭</span>
              </button>
            </div>
          </div>

          {/* 预览内容区
              模态框只有 max-h 约束、高度由内容撑开，所以这里不能依赖百分比高度：
              子层用 flex-1 + min-h-0 才拿得到确定高度，否则查看器的滚动容器会退化成
              内容高度，窗口化失效（二十万行文本会整份进 DOM） */}
          <div className="flex-1 min-h-0 flex flex-col overflow-auto">
            {isPreviewBlocked ? (
              <div className="flex items-center justify-center h-96">
                <div className="text-center">
                  <AlertTriangle className="w-10 h-10 mx-auto mb-4 text-muted-foreground" aria-hidden="true" />
                  <p className="text-lg text-foreground mb-2">无法预览此文件类型</p>
                  <p className="text-sm text-muted-foreground mb-4">出于安全原因，HTML/SVG 等活跃内容文件不支持预览</p>
                  {downloadAllowed && (
                    <button
                      onClick={handleDownload}
                      className="px-6 py-2 bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg transition-colors pointer-coarse:min-h-[44px]"
                    >
                      下载文件
                    </button>
                  )}
                </div>
              </div>
            ) : localCategory === 'unknown' ? (
              <UnsupportedViewer fileName={fileName} onDownload={downloadAllowed ? handleDownload : undefined} />
            ) : isVideo ? (
              videoLoading ? (
                <div className="flex flex-1 min-h-0 flex-col items-center justify-center gap-3 p-4">
                  <Loader2 className="h-10 w-10 animate-spin text-primary" aria-hidden="true" />
                  <p role="status" className="text-muted-foreground">
                    {videoRange.mode === 'fallback' ? '正在加载视频…' : '正在准备视频…'}
                  </p>
                  {videoRange.mode === 'fallback' && videoProgress > 0 && (
                    <div className="w-48">
                      <div
                        role="progressbar"
                        aria-label="视频加载进度"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.min(Math.max(Math.round(videoProgress), 0), 100)}
                        className="h-1.5 overflow-hidden rounded-full bg-secondary"
                      >
                        <div className="h-full bg-primary transition-[width]" style={{ width: `${videoProgress}%` }} />
                      </div>
                      <p className="mt-1 text-xs tabular-nums text-muted-foreground">{Math.round(videoProgress)}%</p>
                    </div>
                  )}
                </div>
              ) : videoError ? (
                <div className="flex flex-1 min-h-0 flex-col items-center justify-center p-4 text-center text-danger-text">
                  <AlertTriangle className="mb-4 h-10 w-10" aria-hidden="true" />
                  <p role="alert" className="text-lg">视频加载失败：{videoError}</p>
                  {downloadAllowed ? (
                    <button
                      onClick={handleDownload}
                      className="mt-4 px-6 py-2 bg-secondary hover:bg-secondary/80 text-foreground rounded-lg transition-colors pointer-coarse:min-h-[44px]"
                    >
                      直接下载文件
                    </button>
                  ) : (
                    <p className="mt-4 text-sm text-muted-foreground">该文件所在的共享目录为只读权限，仅支持在线预览，无法下载。</p>
                  )}
                </div>
              ) : videoSourceUrl ? (
                <VideoViewer url={videoSourceUrl} fileName={fileName} embedded />
              ) : null
            ) : loading ? (
              <div className="flex items-center justify-center h-96">
                <div className="text-center">
                  <Loader2 className="animate-spin h-10 w-10 text-primary mx-auto mb-4" aria-hidden="true" />
                  <p role="status" className="text-muted-foreground">正在加载预览…</p>
                </div>
              </div>
            ) : error ? (
              <div className="flex items-center justify-center h-96">
                <div className="text-center text-danger-text">
                  <AlertTriangle className="w-10 h-10 mx-auto mb-4" aria-hidden="true" />
                  <p role="alert" className="text-lg">{error}</p>
                  {downloadAllowed ? (
                    <button
                      onClick={handleDownload}
                      className="mt-4 px-6 py-2 bg-secondary hover:bg-secondary/80 text-foreground rounded-lg transition-colors pointer-coarse:min-h-[44px]"
                    >
                      直接下载文件
                    </button>
                  ) : (
                    <p className="mt-4 text-sm text-muted-foreground">该文件所在的共享目录为只读权限，仅支持在线预览，无法下载。</p>
                  )}
                </div>
              </div>
            ) : (previewUrl || rawBytes) ? (
              <div className="flex-1 min-h-0 flex flex-col">
                {effectiveCategory === 'image' && previewUrl && <ImageViewer url={previewUrl} fileName={fileName} />}
                {effectiveCategory === 'text' && rawBytes && <TextViewer rawBytes={rawBytes} fileName={fileName} isPartial={isPartial} onDownload={downloadAllowed ? handleDownload : undefined} />}
                {/* 表格/文档只在独立预览页渲染（分页查看器占用整页），
                    弹窗内不重复实现一份，给出明确的入口而不是留一块空白 */}
                {requiresFullPagePreview(effectiveCategory) && effectiveCategory !== 'pdf' && (
                  <div className="flex items-center justify-center h-96">
                    <div className="text-center">
                      <CategoryIcon className="w-12 h-12 mx-auto mb-4 text-muted-foreground" aria-hidden="true" />
                      <p className="text-lg text-foreground mb-2">请在独立页面中预览</p>
                      <p className="text-sm text-muted-foreground mb-6">
                        此类型的查看器需要整页空间
                      </p>
                      <div className="flex items-center justify-center gap-3">
                        <button
                          onClick={handleOpenNewTab}
                          className="px-6 py-2 bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg transition-colors pointer-coarse:min-h-[44px]"
                        >
                          在新标签页打开
                        </button>
                        {downloadAllowed && (
                          <button
                            onClick={handleDownload}
                            className="px-6 py-2 bg-secondary hover:bg-secondary/80 text-foreground rounded-lg transition-colors pointer-coarse:min-h-[44px]"
                          >
                            下载文件
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}
