'use client';

import { useEffect, useCallback, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { motion, AnimatePresence } from 'framer-motion';
import { Download, X, Loader2, AlertTriangle, Image, FileText, FileType, FolderOpen, ExternalLink, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import { getFileCategory } from '@remotebridge/shared';
import { requiresFullPagePreview } from '@/lib/preview-render-mode';
import { usePreview } from '@/hooks/usePreview';
import { useAppStore } from '@/store/app-store';
import { canShareFile, mimeTypeForExtension, shareFileData } from '@/lib/share-file';
import { logger } from '@/lib/logger';

// 按需加载预览组件：同一时间只会渲染其中一个，拆分后非激活类型不进入主 bundle
const ImageViewer = dynamic(() => import('@/components/previews/ImageViewer'), { ssr: false });
const TextViewer = dynamic(() => import('@/components/previews/TextViewer'), { ssr: false });
const UnsupportedViewer = dynamic(() => import('@/components/previews/UnsupportedViewer'), { ssr: false });

// ===== 预览页面 Props =====
interface FilePreviewPageProps {
  filePath: string;
  fileName: string;
  fileExtension: string;
  onClose: () => void;
}

export default function FilePreview({ filePath, fileName, fileExtension, onClose }: FilePreviewPageProps) {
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

  // PDF 用新标签打开（Chrome 内置 PDF 阅读器全屏体验），防止 StrictMode 双触发
  const pdfOpenedRef = useRef(false);
  useEffect(() => {
    if (effectiveCategory === 'pdf' && previewUrl && !pdfOpenedRef.current) {
      pdfOpenedRef.current = true;
      window.open(previewUrl, '_blank', 'noopener');
      onClose();
    }
  }, [effectiveCategory, previewUrl, onClose]);

  // 请求预览（未知类型无需网络请求，直接展示 UnsupportedViewer）
  useEffect(() => {
    if (localCategory === 'unknown' || isPreviewBlocked) {
      return () => { clearPreview(); };
    }
    requestPreview(filePath);
    return () => {
      clearPreview();
    };
  }, [filePath, requestPreview, clearPreview, localCategory, isPreviewBlocked]);
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  // 焦点陷阱：模态打开时把 Tab 循环锁定在模态内，关闭后焦点回到触发元素
  const modalRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    triggerRef.current = (document.activeElement as HTMLElement) ?? null;
    const focusables = () =>
      Array.from(
        modalRef.current?.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        ) ?? []
      ).filter((el) => !el.hasAttribute('disabled') && el.offsetParent !== null);
    // 打开后把焦点移到模态内第一个可聚焦元素
    const first = focusables()[0];
    first?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      if (e.shiftKey && document.activeElement === firstEl) {
        e.preventDefault();
        lastEl.focus();
      } else if (!e.shiftKey && document.activeElement === lastEl) {
        e.preventDefault();
        firstEl.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      // 关闭后焦点回到触发元素
      triggerRef.current?.focus();
    };
  }, []);

  // 下载文件
  const handleDownload = useCallback(() => {
    try {
      const { requestDownload } = useAppStore.getState();
      requestDownload(filePath);
    } catch (err) {
      logger.error('下载请求失败:', err);
    }
  }, [filePath]);

  // 在新标签页全屏打开文件 — 跳转到独立预览页
  const handleOpenNewTab = useCallback(() => {
    try {
      const params = new URLSearchParams({
        path: filePath,
        name: fileName,
        ext: fileExtension,
      });
      window.open(`/preview?${params.toString()}`, '_blank', 'noopener');
    } catch (err) {
      logger.error('新标签页打开失败:', err);
    }
  }, [filePath, fileName, fileExtension]);

  // 分享只针对用户当前明确打开的文件，且仅在内容已完整加载、大小受限时提供
  const shareable = !loading && !error && !isPreviewBlocked
    && localCategory !== 'unknown'
    && canShareFile(fileSize, isPartial);

  const handleShare = useCallback(async () => {
    if (sharing) return;
    setSharing(true);
    try {
      let data: ArrayBuffer | null = null;
      if (rawBytes) {
        data = rawBytes.slice().buffer;
      } else if (previewUrl) {
        data = await (await fetch(previewUrl)).arrayBuffer();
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
  }, [sharing, rawBytes, previewUrl, fileName, fileExtension]);

  const CategoryIcon = effectiveCategory === 'image' ? Image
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
          className="bg-background rounded-2xl shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden"
          role="dialog"
          aria-modal="true"
          aria-labelledby="file-preview-title"
          ref={modalRef}
          initial={{ opacity: 0, scale: 0.9, y: 20 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.9, y: 20 }}
          transition={{ type: 'spring', stiffness: 350, damping: 30 }}
          onClick={(e: React.MouseEvent) => e.stopPropagation()}
        >
          {/* 标题栏 */}
          <div className="flex items-center justify-between px-4 py-3 sm:px-6 sm:py-4 border-b border-border">
            <div className="flex items-center min-w-0">
              <CategoryIcon className="w-5 h-5 mr-2 sm:mr-3 text-muted-foreground shrink-0" />
              <h2 id="file-preview-title" className="text-base sm:text-lg font-semibold text-foreground truncate">{fileName}</h2>
            </div>
            <div className="flex items-center gap-2 sm:gap-3 shrink-0 ml-2 sm:ml-4">
              <button
                onClick={handleOpenNewTab}
                className="flex items-center gap-1.5 p-2 sm:px-4 sm:py-2 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded-lg transition-colors"
                title="在新标签页全屏打开"
                aria-label="在新标签页全屏打开"
              >
                <ExternalLink className="w-4 h-4" />
                <span className="hidden sm:inline">新标签页打开</span>
              </button>
              {shareable && (
                <button
                  onClick={handleShare}
                  disabled={sharing}
                  className="flex items-center gap-1.5 p-2 sm:px-4 sm:py-2 bg-secondary hover:bg-secondary/80 disabled:opacity-60 text-foreground text-sm rounded-lg transition-colors"
                  title="分享文件"
                  aria-label="分享文件"
                >
                  {sharing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Share2 className="w-4 h-4" />}
                  <span className="hidden sm:inline">分享</span>
                </button>
              )}
              <button
                onClick={handleDownload}
                className="flex items-center gap-1.5 p-2 sm:px-4 sm:py-2 bg-primary hover:bg-primary/90 text-white text-sm rounded-lg transition-colors"
                aria-label="下载文件"
              >
                <Download className="w-4 h-4" />
                <span className="hidden sm:inline">下载</span>
              </button>
              <button
                onClick={onClose}
                className="flex items-center gap-1.5 p-2 sm:px-4 sm:py-2 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded-lg transition-colors"
                aria-label="关闭预览"
              >
                <X className="w-4 h-4" />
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
                  <AlertTriangle className="w-10 h-10 mx-auto mb-4 text-muted-foreground" />
                  <p className="text-lg text-foreground mb-2">无法预览此文件类型</p>
                  <p className="text-sm text-muted-foreground mb-4">出于安全原因，HTML/SVG 等活跃内容文件不支持预览</p>
                  <button
                    onClick={handleDownload}
                    className="px-6 py-2 bg-primary hover:bg-primary/90 text-white rounded-lg transition-colors"
                  >
                    下载文件
                  </button>
                </div>
              </div>
            ) : localCategory === 'unknown' ? (
              <UnsupportedViewer fileName={fileName} onDownload={handleDownload} />
            ) : loading ? (
              <div className="flex items-center justify-center h-96">
                <div className="text-center">
                  <Loader2 className="animate-spin h-10 w-10 text-primary mx-auto mb-4" />
                  <p className="text-muted-foreground">正在加载预览...</p>
                </div>
              </div>
            ) : error ? (
              <div className="flex items-center justify-center h-96">
                <div className="text-center text-destructive">
                  <AlertTriangle className="w-10 h-10 mx-auto mb-4" />
                  <p className="text-lg">{error}</p>
                  <button
                    onClick={handleDownload}
                    className="mt-4 px-6 py-2 bg-secondary hover:bg-secondary/80 text-foreground rounded-lg transition-colors"
                  >
                    直接下载文件
                  </button>
                </div>
              </div>
            ) : (previewUrl || rawBytes) ? (
              <div className="flex-1 min-h-0 flex flex-col">
                {effectiveCategory === 'image' && previewUrl && <ImageViewer url={previewUrl} fileName={fileName} />}
                {effectiveCategory === 'text' && rawBytes && <TextViewer rawBytes={rawBytes} fileName={fileName} isPartial={isPartial} onDownload={handleDownload} />}
                {/* 视频/表格/文档只在独立预览页渲染（播放器与分页查看器占用整页），
                    弹窗内不重复实现一份，给出明确的入口而不是留一块空白 */}
                {requiresFullPagePreview(effectiveCategory) && effectiveCategory !== 'pdf' && (
                  <div className="flex items-center justify-center h-96">
                    <div className="text-center">
                      <CategoryIcon className="w-12 h-12 mx-auto mb-4 text-muted-foreground" />
                      <p className="text-lg text-foreground mb-2">请在独立页面中预览</p>
                      <p className="text-sm text-muted-foreground mb-6">
                        {effectiveCategory === 'video' ? '视频播放器' : '此类型的查看器'}需要整页空间
                      </p>
                      <div className="flex items-center justify-center gap-3">
                        <button
                          onClick={handleOpenNewTab}
                          className="px-6 py-2 bg-primary hover:bg-primary/90 text-white rounded-lg transition-colors"
                        >
                          在新标签页打开
                        </button>
                        <button
                          onClick={handleDownload}
                          className="px-6 py-2 bg-secondary hover:bg-secondary/80 text-foreground rounded-lg transition-colors"
                        >
                          下载文件
                        </button>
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
