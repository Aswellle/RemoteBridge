'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '@/store/app-store';
import {
  buildPreviewProxyUrl,
  supportsRange,
} from '@/lib/preview/range-source';
import { logger } from '@/lib/logger';

export type RangePreviewMode = 'probing' | 'stream' | 'fallback';

/**
 * 视频/PDF 预览的流式判定。
 *
 * 原生 `<video>` 与 PDF 查看器自己会按需发 Range 请求，把代理 URL 直接交给它们
 * 就能播放/翻页，内存占用与文件大小无关。但这条路径依赖代理真的透传 Range：
 * Host 离线、令牌过期或代理返回完整响应时都会失败，所以先探测一次，不支持就
 * 退回整份下载到 Blob 的旧路径（`useFileStream`）。
 *
 * 探测只发 1 字节请求，代价可忽略。
 */
export function useRangePreview(filePath: string | null) {
  const sessionId = useAppStore((state) => state.sessionId);
  const [mode, setMode] = useState<RangePreviewMode>('probing');
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // 首次渲染的初始值就是 probing；这里不再同步 setState，避免 effect 内
  // 直接改状态触发级联渲染。手动重试时由 retry 先置回 probing。
  const probe = useCallback(async () => {
    if (!filePath || !sessionId) {
      setMode('fallback');
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const url = buildPreviewProxyUrl(sessionId, filePath);
    try {
      const supported = await supportsRange(url, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (supported) {
        setStreamUrl(url);
        setMode('stream');
      } else {
        logger.info('预览代理未按区间返回，退回完整下载后预览');
        setMode('fallback');
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      logger.info('预览区间探测失败，退回完整下载后预览', err);
      setMode('fallback');
    }
  }, [filePath, sessionId]);

  useEffect(() => {
    void probe();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [probe]);

  return { mode, streamUrl, retry: probe };
}
