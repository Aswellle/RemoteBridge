'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '@/store/app-store';
import {
  buildPreviewProxyUrl,
  probeRange,
} from '@/lib/preview/range-source';
import { looksLikePdf } from '@remotebridge/shared';
import { logger } from '@/lib/logger';

export type RangePreviewMode = 'probing' | 'stream' | 'fallback';

export interface RangePreviewState {
  mode: RangePreviewMode;
  streamUrl: string | null;
  /**
   * 探测时顺带确认的内容结论。
   *
   * - `true`：头部与预期格式一致（目前只对 PDF 做确认）
   * - `false`：头部与扩展名明显不符（如 `.pdf` 里是 HTML）
   * - `null`：未做确认（非 PDF，或头部不足）
   */
  contentVerified: boolean | null;
  /** 探测响应带回来的文件总大小；未知时为 null */
  totalBytes: number | null;
}

/**
 * 视频/PDF 预览的流式判定。
 *
 * 原生 `<video>` 与 PDF 查看器自己会按需发 Range 请求，把代理 URL 直接交给它们
 * 就能播放/翻页，内存占用与文件大小无关。但这条路径依赖代理真的透传 Range：
 * Host 离线、令牌过期或代理返回完整响应时都会失败，所以先探测一次，不支持就
 * 退回整份下载到 Blob 的旧路径（`useFileStream`）。
 *
 * 探测与「PDF 内容确认」合并成一次请求：预览代理按 IP 限流 10 次/分钟，
 * 每次预览多打一个请求都会让这个额度更紧。探测只取前 1KB。
 */
export function useRangePreview(filePath: string | null, extension: string | null = null) {
  const sessionId = useAppStore((state) => state.sessionId);
  const [state, setState] = useState<RangePreviewState>({
    mode: 'probing',
    streamUrl: null,
    contentVerified: null,
    totalBytes: null,
  });
  const abortRef = useRef<AbortController | null>(null);

  // 首次渲染的初始值就是 probing；这里不再同步 setState，避免 effect 内
  // 直接改状态触发级联渲染。手动重试时由 retry 先置回 probing。
  const probe = useCallback(async () => {
    if (!filePath || !sessionId) {
      setState({ mode: 'fallback', streamUrl: null, contentVerified: null, totalBytes: null });
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const url = buildPreviewProxyUrl(sessionId, filePath);
    const wantsPdf = (extension || '').toLowerCase() === 'pdf';
    try {
      const result = await probeRange(url, 1024, { signal: controller.signal });
      if (controller.signal.aborted) return;

      // 只有 PDF 需要内容确认：其他格式交给原生控件自己判断能否解码
      let contentVerified: boolean | null = null;
      if (wantsPdf && result.head) {
        contentVerified = looksLikePdf(result.head);
        if (!contentVerified) {
          // 内容不是 PDF：不要把它交给内置阅读器，也不要退回整份下载后内联渲染。
          // 保留 streamUrl，拒绝态里的「下载 / 新标签页打开」仍然要指向这份文件。
          logger.info('预览内容与 .pdf 扩展名不符，已阻止内联打开');
          setState({ mode: 'fallback', streamUrl: url, contentVerified: false, totalBytes: result.totalBytes });
          return;
        }
      }

      if (result.supported) {
        setState({ mode: 'stream', streamUrl: url, contentVerified, totalBytes: result.totalBytes });
      } else {
        logger.info('预览代理未按区间返回，退回完整下载后预览');
        setState({ mode: 'fallback', streamUrl: null, contentVerified, totalBytes: result.totalBytes });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      logger.info('预览区间探测失败，退回完整下载后预览', err);
      setState({ mode: 'fallback', streamUrl: null, contentVerified: null, totalBytes: null });
    }
  }, [filePath, sessionId, extension]);

  useEffect(() => {
    void probe();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [probe]);

  return {
    mode: state.mode,
    streamUrl: state.streamUrl,
    contentVerified: state.contentVerified,
    totalBytes: state.totalBytes,
    retry: probe,
  };
}
