// @vitest-environment happy-dom
/**
 * FilePreview 只读权限一致性测试（实机联调回归）：
 * - 只读目录的文件在移动端也展示可见的「只读」徽标（不能带 hidden 类）；
 * - 只读目录的文件不提供「下载」也不提供「分享文件」入口（分享同样会导出完整内容）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { mockStore } = vi.hoisted(() => ({
  mockStore: {
    sharedRoots: [
      { name: 'ro', path: '/home/user/ro', type: 'dir', permission: 'readonly' },
      { name: 'rw', path: '/home/user/rw', type: 'dir', permission: 'download' },
    ],
    requestDownload: vi.fn(),
  },
}));

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector?: (s: typeof mockStore) => unknown) =>
    selector ? selector(mockStore) : mockStore;
  useAppStore.getState = () => mockStore;
  return { useAppStore };
});

vi.mock('@/hooks/usePreview', () => ({
  usePreview: () => ({
    previewUrl: 'blob:mock',
    rawBytes: new TextEncoder().encode('hello world'),
    category: 'text',
    loading: false,
    error: null,
    isPartial: false,
    fileSize: 11,
    requestPreview: vi.fn(),
    clearPreview: vi.fn(),
  }),
}));

vi.mock('@/hooks/useRangePreview', () => ({
  useRangePreview: () => ({ mode: 'idle' }),
}));

vi.mock('@/hooks/useFileStream', () => ({
  useFileStream: () => ({ blobUrl: null, error: null, progress: 0, fetchFile: vi.fn() }),
}));

vi.mock('@/lib/share-file', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/share-file')>();
  return {
    ...orig,
    isShareSupported: () => true,
    canShareFile: (size: number, partial: boolean, allowed = true) => allowed && !partial && size > 0 && size <= 25 * 1024 * 1024,
  };
});

vi.mock('@/components/ui/Dialog', () => ({
  useDialogA11y: () => undefined,
}));

vi.mock('framer-motion', () => ({
  motion: new Proxy({}, { get: (_t, tag: string) => (props: Record<string, unknown>) => React.createElement(tag, props, props.children as React.ReactNode) }),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
}));

import FilePreview from '@/components/previews/FilePreview';

const mounted: Array<ReturnType<typeof createRoot>> = [];

function renderPreview(path: string, canDownload?: boolean): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  mounted.push(root);
  act(() => {
    root.render(React.createElement(FilePreview, {
      filePath: path,
      fileName: 'note.txt',
      fileExtension: 'txt',
      onClose: () => {},
      ...(canDownload !== undefined ? { canDownload } : {}),
    }));
  });
  return el;
}

afterEach(() => {
  while (mounted.length) {
    const root = mounted.pop()!;
    act(() => { root.unmount(); });
  }
  Object.defineProperty(navigator, 'share', { value: vi.fn(), configurable: true });
});

describe('FilePreview 只读权限展示与操作入口', () => {
  it('只读目录：只读徽标不带 hidden 类，且不提供分享与下载入口', () => {
    Object.defineProperty(navigator, 'share', { value: vi.fn(), configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    const el = renderPreview('/home/user/ro/note.txt');

    const badge = Array.from(el.querySelectorAll('span')).find((s) => (s.textContent || '').trim() === '只读');
    expect(badge).toBeTruthy();
    expect(badge!.className.split(/\s+/)).not.toContain('hidden');

    expect(el.querySelector('[aria-label="分享文件"]')).toBeNull();
    expect(el.querySelector('[aria-label="下载文件"]')).toBeNull();
  });

  it('可下载目录：不提供只读徽标，提供分享与下载入口', () => {
    Object.defineProperty(navigator, 'share', { value: vi.fn(), configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    const el = renderPreview('/home/user/rw/note.txt');

    const badge = Array.from(el.querySelectorAll('span')).find((s) => (s.textContent || '').trim() === '只读');
    expect(badge).toBeUndefined();
    expect(el.querySelector('[aria-label="分享文件"]')).toBeTruthy();
    expect(el.querySelector('[aria-label="下载文件"]')).toBeTruthy();
  });

  it('新标签页打开：只读文件传 download=0，可下载文件传 download=1', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const ro = renderPreview('/home/user/ro/note.txt');
    act(() => {
      (ro.querySelector('[aria-label="新标签页打开"]') as HTMLButtonElement).click();
    });
    expect(openSpy).toHaveBeenLastCalledWith(expect.stringContaining('download=0'), '_blank', 'noopener');

    const rw = renderPreview('/home/user/rw/note.txt');
    act(() => {
      (rw.querySelector('[aria-label="新标签页打开"]') as HTMLButtonElement).click();
    });
    expect(openSpy).toHaveBeenLastCalledWith(expect.stringContaining('download=1'), '_blank', 'noopener');
    openSpy.mockRestore();
  });
});
