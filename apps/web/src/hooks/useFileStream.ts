'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import { useAppStore } from '@/store/app-store';
import { buildPreviewUrl, streamPreviewToBlob } from '@/lib/preview-stream';

/**
 * 独立预览页的文件获取 Hook。
 *
 * 通过 Relay 的预览代理（cookie 鉴权）流式取回文件并组装为 Blob URL：
 * Relay → Host 的 CMD_REQUEST_PREVIEW / 文件隧道都在服务端完成，
 * 预览页不再自己建立 WebSocket（同 clientId 的第二条连接会覆盖主页面的连接）。
 */
export function useFileStream(filePath: string | null) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  // 按路径记录在途控制器：去重看的是「这次请求还活着吗」，而不是「曾经发起过吗」
  const inFlightRef = useRef<Map<string, AbortController>>(new Map());
  const blobUrlRef = useRef<string | null>(null);

  // 清理：中止在途请求 + 释放 blob URL 防止内存泄漏。
  // 必须同时清空在途表——StrictMode 会在挂载后立刻卸载再挂载，
  // 若只 abort 不清表，重挂载时的 fetchFile 会被残留记录挡掉，
  // 预览页就永久停在空白状态。
  useEffect(() => {
    const inFlight = inFlightRef.current;
    return () => {
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  const fetchFile = useCallback(async () => {
    if (!filePath) return;

    const existing = inFlightRef.current.get(filePath);
    if (existing && !existing.signal.aborted) return;

    const controller = new AbortController();
    inFlightRef.current.set(filePath, controller);

    setLoading(true);
    setError(null);
    setProgress(0);

    try {
      const { sessionId } = useAppStore.getState();
      if (!sessionId) throw new Error('未连接');

      const { blob } = await streamPreviewToBlob(
        buildPreviewUrl(sessionId, filePath),
        { signal: controller.signal, onProgress: setProgress },
      );

      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
      }
      const objectUrl = URL.createObjectURL(blob);
      blobUrlRef.current = objectUrl;
      setBlobUrl(objectUrl);
      setProgress(100);
    } catch (err) {
      // 中止有两种来源：组件卸载（已清理，不该再写状态）与主动重试。
      // 前者靠 signal 判断，后者由下一次 fetchFile 覆盖，这里都直接返回。
      if ((err as Error).name === 'AbortError') return;
      setError(err instanceof Error ? err.message : '预览失败');
    } finally {
      if (inFlightRef.current.get(filePath) === controller) {
        inFlightRef.current.delete(filePath);
        setLoading(false);
      }
    }
  }, [filePath]);

  return { blobUrl, loading, error, progress, fetchFile };
}
