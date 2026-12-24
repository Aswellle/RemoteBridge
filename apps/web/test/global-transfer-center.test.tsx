// @vitest-environment happy-dom
/**
 * 全局传输中心入口测试。
 *
 * 传输中心此前只存在于文件浏览页，用户切到消息/设置页就失去对进行中
 * 下载与上传的可见性。这组用例锁定三个入口的行为：
 * - 侧栏入口与顶部入口都显示真实的进行中数量；
 * - 面板打开后是一个带名称的模态对话框，内容复用 TransferCenter；
 * - 关闭时回调宿主，未打开时不渲染任何角色节点。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mocks = vi.hoisted(() => {
  const clearCompletedDownloads = vi.fn();
  const state = {
    activeDownloads: [] as Array<Record<string, unknown>>,
    messages: [] as Array<Record<string, unknown>>,
    clearCompletedDownloads,
  };
  return { state, clearCompletedDownloads };
});

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state);
  useAppStore.getState = () => mocks.state;
  return { useAppStore, cancelPendingUpload: vi.fn() };
});
vi.mock('@/lib/download-manager', () => ({ cancelDownload: vi.fn() }));
vi.mock('@/lib/upload-retry', () => ({ hasRetryableUpload: () => false }));

import {
  GlobalTransferDialog,
  GlobalTransferChip,
  SidebarTransferEntry,
} from '@/components/GlobalTransferCenter';

function download(overrides: Record<string, unknown> = {}) {
  return {
    id: 'd1',
    fileName: 'a.bin',
    filePath: '/a.bin',
    fileSize: 1024,
    progress: 50,
    status: 'downloading',
    startedAt: 1,
    ...overrides,
  };
}

function fileMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    content: 'a.txt',
    direction: 'client_to_host',
    type: 'file',
    timestamp: 1,
    uploadId: 'u1',
    fileName: 'a.txt',
    fileSize: 100,
    uploadStatus: 'uploading',
    uploadProgress: 50,
    ...overrides,
  };
}

describe('GlobalTransferCenter entries', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    mocks.state.activeDownloads = [];
    mocks.state.messages = [];
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
  });

  async function render(node: React.ReactElement) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(node);
    });
  }

  it('侧栏入口在没有任务时显示空闲，并保留可点击的对话框入口', async () => {
    const onOpen = vi.fn();
    await render(<SidebarTransferEntry onOpen={onOpen} />);

    const button = document.querySelector<HTMLButtonElement>('button');
    expect(button).not.toBeNull();
    expect(button!.textContent).toContain('传输中心');
    expect(button!.textContent).toContain('空闲');
    expect(button!.getAttribute('aria-haspopup')).toBe('dialog');

    await act(async () => {
      button!.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('侧栏入口聚合下载与上传的真实进行中数量', async () => {
    mocks.state.activeDownloads = [
      download({ id: 'd-active', status: 'downloading' }),
      download({ id: 'd-done', status: 'completed', progress: 100 }),
    ];
    mocks.state.messages = [
      fileMessage({ id: 'm-up', uploadId: 'u-up', uploadStatus: 'uploading' }),
      fileMessage({
        id: 'm-paused', uploadId: 'u-paused', uploadStatus: 'paused', uploadProgress: 30,
      }),
    ];
    await render(<SidebarTransferEntry onOpen={vi.fn()} />);

    const text = document.querySelector('button')?.textContent ?? '';
    // 已完成下载不算进行中；暂停中的上传仍是活跃任务（等待重连续传），
    // 因此进行中 = 1 个下载 + 2 个上传
    expect(text).toContain('3 进行中');
  });

  it('移动端顶部入口的可访问名称带上进行中数量', async () => {
    mocks.state.activeDownloads = [download({ id: 'd-active', status: 'downloading' })];
    await render(<GlobalTransferChip onOpen={vi.fn()} />);

    const button = document.querySelector<HTMLButtonElement>('button');
    // 不使用 aria-label 覆盖可见文本：可访问名由 DOM 内文本按序拼接（sr-only「打开」+ 可见计数），
    // 天然满足 WCAG 2.5.3 Label in Name（axe label-content-name-mismatch）
    expect(button!.getAttribute('aria-label')).toBeNull();
    expect(button!.textContent).toContain('1');
  });

  it('面板未打开时不渲染对话框节点', async () => {
    await render(<GlobalTransferDialog open={false} onClose={vi.fn()} />);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('面板打开后是带名称的模态对话框，关闭按钮触发宿主回调', async () => {
    const onClose = vi.fn();
    await render(<GlobalTransferDialog open onClose={onClose} />);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('aria-label')).toBe('传输中心');
    expect(dialog!.getAttribute('aria-modal')).toBe('true');
    expect(dialog!.querySelector('h2')?.textContent).toBe('传输中心');

    const closeButton = Array.from(dialog!.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === '关闭传输中心',
    );
    expect(closeButton).toBeDefined();
    await act(async () => {
      closeButton!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
