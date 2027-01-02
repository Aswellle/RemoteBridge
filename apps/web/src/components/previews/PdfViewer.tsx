'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, AlertTriangle, ExternalLink, Download } from 'lucide-react';
import { looksLikePdf } from '@remotebridge/shared';

/**
 * PDF 预览。
 *
 * Chrome 的内置 PDF 阅读器是一个浏览器扩展
 * （`chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai`），**在任何 sandboxed
 * iframe 里都无法加载**——包括 `allow-scripts allow-same-origin`。历史上有两次
 * 相反方向的改动，最终都被同一个现象推翻：
 *
 *   1. v1.1.3：sandbox 阻止扩展加载 → 删掉 sandbox 才修好「该页面已被 Chrome 屏蔽」；
 *   2. V2 审计：为防伪装成 .pdf 的 HTML 读同源存储，又把 sandbox 加回来 → 阅读器再次失效。
 *
 * 结论是「sandbox 属性」和「内置阅读器」不可兼得。这里换一种组合：
 *
 * - **不设 sandbox**，让内置阅读器可用（保持 v1.1.3 起用户可用的行为）；
 * - **不把不可信内容交给浏览器渲染**：嵌入前先确认字节确实是 PDF
 *   （`%PDF-` 头），不是就拒绝并给出下载入口。真正的防线放在内容校验，
 *   而不是 sandbox——sandbox 对「能不能看」是破坏性的，对「能不能执行」却
 *   是多余的，因为 PDF 阅读器本身就是一个受沙箱保护的渲染器。
 *
 * 内容确认分两条路径，都**不额外发起网络请求**：
 * - 流式路径：`useRangePreview` 的能力探测已经取回文件头部，结论经
 *   `verified` 传进来；
 * - 回退路径：拿到的是本地 `blob:` URL，读取它不经过 Relay、不计入限流。
 *
 * 确认失败（包括探测请求失败/非 2xx）时一律退化为「下载后查看」（fail-closed），
 * 而不是把无法确认的内容交给 iframe 或留一个空白页。
 */

interface PdfViewerProps {
  url: string;
  fileName: string;
  /**
   * 流式路径的内容确认结果：调用方已用探测请求取回头部并判定过。
   * 不传时由组件自行确认（blob URL 或普通 URL）。
   */
  verified?: boolean;
  /** 只读目录不允许下载/导出；拒绝态下隐藏下载与打开原文件入口 */
  downloadAllowed?: boolean;
}

type ContentState = 'checking' | 'ok' | 'rejected';

/** 判定 `%PDF-` 所需字节：规范允许文件头出现在前 1024 字节内 */
const HEADER_BYTES = 1024;

/**
 * 只读前 `limit` 字节。
 *
 * blob: URL 不支持 Range，fetch 会返回整份内容；PDF 不受 10MB 预览上限约束，
 * 直接 `arrayBuffer()` 会把大文件再读一份进内存。这里读够就取消流。
 */
async function readHead(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array(await response.arrayBuffer()).subarray(0, limit);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = limit - received;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        received = limit;
        break;
      }
      chunks.push(value);
      received += value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export default function PdfViewer({ url, fileName, verified, downloadAllowed = true }: PdfViewerProps) {
  const [loading, setLoading] = useState(true);
  // 调用方给了结论时不再自行探测（流式路径的头部已在探测请求里取回过）
  const [probed, setProbed] = useState<ContentState>('checking');
  const checkedUrlRef = useRef<string | null>(null);
  const content: ContentState = verified === undefined ? probed : verified ? 'ok' : 'rejected';

  useEffect(() => {
    if (verified !== undefined) return;
    if (checkedUrlRef.current === url) return;
    checkedUrlRef.current = url;

    let cancelled = false;
    const controller = new AbortController();

    (async () => {
      try {
        const response = await fetch(url, {
          credentials: 'include',
          headers: { Range: `bytes=0-${HEADER_BYTES - 1}` },
          signal: controller.signal,
        });
        if (cancelled) return;
        // 拿不到内容时按「不可信」处理（fail-closed）：无法确认字节确实是 PDF 时
        // 不把未知内容交给未设 sandbox 的 iframe 内联渲染，退化为下载入口。
        if (!response.ok && response.status !== 206) {
          setProbed('rejected');
          return;
        }
        const head = await readHead(response, HEADER_BYTES);
        if (cancelled) return;
        setProbed(looksLikePdf(head) ? 'ok' : 'rejected');
      } catch {
        if (!cancelled) setProbed('rejected');
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [url, verified]);

  if (content === 'checking') {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="animate-spin h-8 w-8 text-primary" aria-hidden="true" />
      </div>
    );
  }

  if (content === 'rejected') {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-center max-w-md px-6">
          <AlertTriangle className="w-10 h-10 mx-auto mb-4 text-destructive" aria-hidden="true" />
          <p role="alert" className="text-lg text-foreground mb-2">文件内容不是有效的 PDF</p>
          <p className="text-sm text-muted-foreground mb-4">
            扩展名是 .pdf，但文件内容不是 PDF。为避免把未知内容当作页面渲染，这里不内联打开。
          </p>
          {downloadAllowed ? (
            <div className="flex items-center justify-center gap-2">
              <a
                href={url}
                download={fileName}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-primary hover:bg-primary/90 text-primary-foreground text-sm rounded-lg transition-colors pointer-coarse:min-h-[44px]"
              >
                <Download className="w-4 h-4" aria-hidden="true" />
                下载文件
              </a>
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded-lg transition-colors pointer-coarse:min-h-[44px]"
              >
                <ExternalLink className="w-4 h-4" aria-hidden="true" />
                在新标签页打开
              </a>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">该文件所在的共享目录为只读权限，仅支持在线预览，无法下载。</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {/* PDF 容器：浏览器内置 PDF 查看器提供缩放、翻页、搜索等所有控件 */}
      <div className="flex-1 relative bg-background">
        {loading && (
          <div className="absolute inset-0 flex items-center justify-center bg-background z-10">
            <div className="text-center">
              <Loader2 className="animate-spin h-8 w-8 text-primary mx-auto mb-3" aria-hidden="true" />
              <p role="status" className="text-muted-foreground">正在加载 PDF…</p>
            </div>
          </div>
        )}
        {/* 不设 sandbox：任何 sandbox 都会阻止 Chrome 的 PDF 扩展加载。
            内容安全由「确认字节是 PDF」保证（见上方说明），而非 iframe 属性。 */}
        <iframe
          src={url}
          className="w-full h-full border-0"
          onLoad={() => setLoading(false)}
          title={fileName}
        />
      </div>

      <div className="px-4 py-2 bg-card border-t border-border flex items-center justify-between text-xs text-muted-foreground">
        <span>{fileName}</span>
        <span>PDF 文档 · 使用浏览器内置阅读器（含缩放 / 翻页 / 搜索）</span>
      </div>
    </div>
  );
}
