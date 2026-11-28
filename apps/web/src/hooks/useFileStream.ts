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
  const inFlightRef = useRef<Set<string>>(new Set());
  const abortRef = useRef<AbortController | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  // 清理：中止在途请求 + 释放 blob URL 防止内存泄漏
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  const fetchFile = useCallback(async () => {
    if (!filePath) return;

    // 防止 StrictMode 并发双重调用（仅保护同一次渲染周期内的重入）
    if (inFlightRef.current.has(filePath)) return;
    inFlightRef.current.add(filePath);

    setLoading(true);
    setError(null);
    setProgress(0);
    const controller = new AbortController();
    abortRef.current = controller;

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
      if ((err as Error).name === 'AbortError') return;
      setError(err instanceof Error ? err.message : '预览失败');
    } finally {
      setLoading(false);
      inFlightRef.current.delete(filePath);
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }, [filePath]);

  return { blobUrl, loading, error, progress, fetchFile };
}
