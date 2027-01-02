// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import PdfViewer from '@/components/previews/PdfViewer';

/**
 * PDF 预览的内容确认。
 *
 * Chrome 的内置 PDF 阅读器是扩展，任何 sandbox 都会让它无法加载，所以安全边界
 * 不能靠 iframe 属性，只能靠「确认字节确实是 PDF」。这个测试锁定两件事：
 * 1. 内容不是 PDF 时不渲染 iframe，而是给出下载入口；
 * 2. 探测失败（网络错误/非 2xx）时按 fail-closed 处理：无法确认字节是 PDF
 *    就不把未知内容交给未设 sandbox 的 iframe 内联渲染，同样给出下载入口。
 */

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
const HTML_BYTES = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');

function respondWith(bytes: Uint8Array, status = 206): unknown {
  return {
    ok: true,
    status,
    arrayBuffer: async () => bytes.slice().buffer,
  };
}

/** 渲染并等组件内的内容探测跑完（happy-dom 不会自动 flush 异步 setState） */
async function renderAndSettle(props: React.ComponentProps<typeof PdfViewer>) {
  flushSync(() => root.render(<PdfViewer {...props} />));
  await new Promise((resolve) => setTimeout(resolve, 0));
  // 探测结果在 promise 回调里 setState；再渲染一次把结果 flush 出来
  flushSync(() => root.render(<PdfViewer {...props} />));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PdfViewer — 内容确认', () => {
  it('renders the iframe for a genuine PDF', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respondWith(PDF_BYTES)));
    await renderAndSettle({ url: 'blob:fake-pdf', fileName: 'a.pdf' });

    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toBe('blob:fake-pdf');
    // 不设 sandbox：任何 sandbox 都会阻止 Chrome 的 PDF 扩展加载
    expect(iframe?.hasAttribute('sandbox')).toBe(false);
  });

  it('rejects HTML disguised as a PDF and offers a download instead', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respondWith(HTML_BYTES)));
    await renderAndSettle({ url: 'blob:fake-html', fileName: 'evil.pdf' });

    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('文件内容不是有效的 PDF');
    const download = container.querySelector('a[download]');
    expect(download?.getAttribute('href')).toBe('blob:fake-html');
  });

  it('trusts a caller that already verified the streamed header', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await renderAndSettle({ url: 'http://relay/proxy/preview/s?filePath=a.pdf', fileName: 'a.pdf', verified: true });

    expect(container.querySelector('iframe')).not.toBeNull();
    // 流式路径的头部已由探测请求确认，组件不应再打一次请求
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('honours an explicit rejection from the caller without fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await renderAndSettle({ url: 'http://relay/proxy/preview/s?filePath=a.pdf', fileName: 'a.pdf', verified: false });

    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('文件内容不是有效的 PDF');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed when the probe request fails', async () => {
    // 无法确认字节是 PDF 时不能把未知内容交给未设 sandbox 的 iframe
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down');
    }));
    await renderAndSettle({ url: 'blob:fake-pdf', fileName: 'a.pdf' });

    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('文件内容不是有效的 PDF');
    expect(container.querySelector('a[download]')?.getAttribute('href')).toBe('blob:fake-pdf');
  });

  it('fails closed on a non-2xx probe response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })));
    await renderAndSettle({ url: 'blob:fake-pdf', fileName: 'a.pdf' });

    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('a[download]')).not.toBeNull();
  });
});
