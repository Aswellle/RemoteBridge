// @vitest-environment happy-dom
/**
 * 独立预览页 `/preview` 的只读门禁回归测试：
 * - 只读目录在新标签页打开时不带 download=1（fail-closed），未知类型/PDF 拒绝态/表格导出都不提供下载或导出入口；
 * - 可下载目录显式带 download=1 时才显示下载与导出入口。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  params: new URLSearchParams(),
  blobUrl: 'blob:mock' as string | null,
  range: { mode: 'idle', streamUrl: null as string | null, contentVerified: true as boolean | undefined },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => mocks.params,
}));

vi.mock('@/hooks/useFileStream', () => ({
  useFileStream: () => ({
    blobUrl: mocks.blobUrl,
    loading: false,
    error: null,
    progress: 0,
    fetchFile: vi.fn(),
  }),
}));

vi.mock('@/hooks/useRangePreview', () => ({
  useRangePreview: () => mocks.range,
}));

import PreviewPage from '@/app/preview/page';
import SheetViewer from '@/components/previews/SheetViewer';

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function renderNode(node: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
  return host;
}

async function renderPreview(params: Record<string, string>): Promise<HTMLElement> {
  mocks.params = new URLSearchParams(params);
  return renderNode(React.createElement(PreviewPage));
}

async function unmount(): Promise<void> {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
}

afterEach(async () => {
  await unmount();
  mocks.blobUrl = 'blob:mock';
  mocks.range = { mode: 'idle', streamUrl: null, contentVerified: true };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('独立预览页只读门禁', () => {
  it('未知类型在只读（无 download=1）时不提供下载链接', async () => {
    const container = await renderPreview({ path: '/ro/archive.bin', name: 'archive.bin', ext: 'bin' });
    expect(container.textContent).toContain('不支持预览此文件类型');
    expect(container.textContent).toContain('只读权限');
    expect(container.querySelector('a[download]')).toBeNull();
  });

  it('未知类型在 download=1 时提供下载链接', async () => {
    const container = await renderPreview({ path: '/rw/archive.bin', name: 'archive.bin', ext: 'bin', download: '1' });
    const link = container.querySelector('a[download]');
    expect(link).not.toBeNull();
    expect(link!.textContent).toContain('下载文件');
  });

  it('表格查看器在只读时不提供导出 CSV，可下载时提供', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('a,b\n1,2', { status: 200 })));

    const ro = await renderNode(
      React.createElement(SheetViewer, { url: 'blob:mock-csv', fileName: 'data.csv', fileExt: 'csv', downloadAllowed: false }),
    );
    await vi.waitFor(() => {
      expect(ro.querySelector('select[aria-label="每页行数"]')).not.toBeNull();
    });
    expect(ro.textContent).not.toContain('导出 CSV');
    await unmount();

    const rw = await renderNode(
      React.createElement(SheetViewer, { url: 'blob:mock-csv', fileName: 'data.csv', fileExt: 'csv', downloadAllowed: true }),
    );
    await vi.waitFor(() => {
      expect(rw.querySelector('select[aria-label="每页行数"]')).not.toBeNull();
    });
    expect(rw.textContent).toContain('导出 CSV');
  });

  it('PDF 拒绝态在只读时不提供下载与打开原文件入口', async () => {
    mocks.range = { mode: 'fallback', streamUrl: 'blob:mock-pdf', contentVerified: false };
    const container = await renderPreview({ path: '/ro/fake.pdf', name: 'fake.pdf', ext: 'pdf' });
    expect(container.textContent).toContain('文件内容不是有效的 PDF');
    expect(container.textContent).toContain('只读权限');
    expect(container.querySelector('a[download]')).toBeNull();
    expect(container.textContent).not.toContain('在新标签页打开');
  });

  it('PDF 拒绝态在 download=1 时仍提供下载入口', async () => {
    mocks.range = { mode: 'fallback', streamUrl: 'blob:mock-pdf', contentVerified: false };
    const container = await renderPreview({ path: '/rw/fake.pdf', name: 'fake.pdf', ext: 'pdf', download: '1' });
    expect(container.textContent).toContain('文件内容不是有效的 PDF');
    expect(container.querySelector('a[download]')).not.toBeNull();
    expect(container.textContent).toContain('在新标签页打开');
  });
});
