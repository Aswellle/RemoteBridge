// @vitest-environment happy-dom
/**
 * 传输中心（Web TransferCenter）终态分类与清理文案测试。
 *
 * 覆盖 RB-UX-007 验收判据：
 * - 历史标签聚合成功/失败/取消/跳过四类终态且计数正确；
 * - 四类终态各自显示准确状态；
 * - 清理按钮文案与 clearCompletedDownloads 的实际范围一致（只清已完成下载）。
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

import TransferCenter from '@/components/TransferCenter';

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

describe('TransferCenter', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    mocks.clearCompletedDownloads.mockClear();
    mocks.state.activeDownloads = [
      download({ id: 'd-active', fileName: 'active.zip', status: 'downloading', progress: 50, startedAt: 500 }),
      download({ id: 'd-done', fileName: 'done.zip', status: 'completed', progress: 100, startedAt: 400 }),
      download({
        id: 'd-error', fileName: 'fail.zip', status: 'error', progress: 10, error: 'HTTP 500', startedAt: 300,
      }),
      download({
        id: 'd-cancelled', fileName: 'cancel.zip', status: 'error', progress: 5,
        error: '下载已取消', startedAt: 200,
      }),
    ];
    mocks.state.messages = [
      fileMessage({
        id: 'm-skip', uploadId: 'u-skip', fileName: 'dup.txt', content: 'dup.txt',
        uploadStatus: 'skipped', uploadError: '同名文件已存在，已跳过', timestamp: 100,
      }),
    ];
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

  async function renderCenter() {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(<TransferCenter />);
    });
  }

  function normalize(text: string | null | undefined): string {
    return (text ?? '').replace(/\s+/g, '');
  }

  function findTab(label: string): HTMLButtonElement {
    const tab = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')).find(
      (button) => normalize(button.textContent).startsWith(label),
    );
    if (!tab) throw new Error(`未找到标签页：${label}`);
    return tab;
  }

  function findButton(text: string): HTMLButtonElement | undefined {
    return Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => normalize(button.textContent) === normalize(text),
    );
  }

  it('历史标签聚合四类终态且计数正确', async () => {
    await renderCenter();

    expect(normalize(findTab('全部').textContent)).toBe('全部(5)');
    expect(normalize(findTab('下载').textContent)).toBe('下载(1)');
    expect(normalize(findTab('上传').textContent)).toBe('上传');
    expect(normalize(findTab('历史').textContent)).toBe('历史(4)');

    // 默认「全部」包含进行中的下载与四类终态
    expect(document.body.textContent).toContain('active.zip');
    expect(document.body.textContent).toContain('done.zip');

    await act(async () => {
      findTab('历史').click();
    });

    const text = document.body.textContent ?? '';
    // 进行中的任务不出现在历史标签中
    expect(text).not.toContain('active.zip');
    // 四类终态各自显示准确状态
    expect(text).toContain('done.zip');
    expect(text).toContain('已完成');
    expect(text).toContain('fail.zip');
    expect(text).toContain('失败：HTTP 500');
    expect(text).toContain('cancel.zip');
    expect(text).toContain('已取消');
    expect(text).toContain('dup.txt');
    expect(text).toContain('已跳过 · 同名文件已存在，已跳过');

    // 下载标签只显示进行中的下载，不混入终态
    await act(async () => {
      findTab('下载').click();
    });
    const downloadingText = document.body.textContent ?? '';
    expect(downloadingText).toContain('active.zip');
    expect(downloadingText).not.toContain('done.zip');
    expect(document.body.textContent).not.toContain('已取消');
  });

  it('清理按钮只声明清除已完成下载，且仅在没有已完成下载时隐藏', async () => {
    await renderCenter();

    const clearButton = findButton('清除已完成下载');
    expect(clearButton).toBeDefined();
    expect(clearButton?.getAttribute('title')).toContain('仅清除状态为已完成的下载记录');
    // 旧文案“清除已完成”会与历史标签范围混淆
    expect(findButton('清除已完成')).toBeUndefined();

    await act(async () => {
      clearButton?.click();
    });
    expect(mocks.clearCompletedDownloads).toHaveBeenCalledTimes(1);

    // 只有失败、取消、跳过，没有已完成下载时，不显示任何“清除已完成”入口
    await act(async () => {
      root?.unmount();
    });
    root = null;
    host?.remove();
    host = null;

    mocks.state.activeDownloads = [
      download({ id: 'd-error', fileName: 'fail.zip', status: 'error', progress: 10, error: 'HTTP 500' }),
      download({
        id: 'd-cancelled', fileName: 'cancel.zip', status: 'error', progress: 5,
        error: '下载已取消',
      }),
    ];
    await renderCenter();
    expect(findButton('清除已完成下载')).toBeUndefined();
    expect(findButton('清除已完成')).toBeUndefined();
  });

  it('面板不自带悬浮卡片，只有列表区域承担纵向滚动', async () => {
    await renderCenter();

    const root = host?.firstElementChild as HTMLElement;
    expect(root.className).toContain('flex');
    expect(root.className).toContain('h-full');
    expect(root.className).toContain('min-h-0');
    // 卡片背景/圆角/阴影由宿主提供，面板自身不再绘制悬浮层
    expect(root.className).not.toContain('bg-card');
    expect(root.className).not.toContain('rounded-lg');
    expect(root.className).not.toContain('shadow-lg');

    // 标签栏四等分，避免窄宽度下出现横向滚动条
    const tabBar = findTab('全部').parentElement as HTMLElement;
    expect(tabBar.className).toContain('grid-cols-4');
    expect(tabBar.className).not.toContain('overflow-x-auto');

    // 头部、标签栏与底部统计固定，列表区是唯一可纵向滚动的容器
    const header = root.children[0] as HTMLElement;
    const footer = root.children[root.children.length - 1] as HTMLElement;
    expect(header.className).toContain('shrink-0');
    expect(tabBar.className).toContain('shrink-0');
    expect(footer.className).toContain('shrink-0');

    const scrollArea = Array.from(root.children).find((child) =>
      child.className.includes('overflow-y-auto'),
    ) as HTMLElement | undefined;
    expect(scrollArea).toBeDefined();
    expect(scrollArea!.className).toContain('min-h-0');
    expect(scrollArea!.className).toContain('flex-1');
    expect(scrollArea!.className).toContain('overscroll-contain');
    expect(scrollArea!.textContent).toContain('active.zip');
    expect(scrollArea!.textContent).toContain('done.zip');
  });

  it('按上传阶段显示校验中 / 传输中 / 等待主机确认', async () => {
    mocks.state.activeDownloads = [
      download({ id: 'd-pending', fileName: 'wait.bin', status: 'pending', progress: 0, startedAt: 400 }),
    ];
    mocks.state.messages = [
      fileMessage({
        id: 'm-hash', uploadId: 'u-hash', fileName: 'hash.zip', content: 'hash.zip',
        uploadStatus: 'uploading', uploadPhase: 'hashing', uploadProgress: 0, timestamp: 300,
      }),
      fileMessage({
        id: 'm-move', uploadId: 'u-move', fileName: 'move.zip', content: 'move.zip',
        uploadStatus: 'uploading', uploadPhase: 'transferring', uploadProgress: 40, timestamp: 200,
      }),
      fileMessage({
        id: 'm-ack', uploadId: 'u-ack', fileName: 'ack.zip', content: 'ack.zip',
        uploadStatus: 'uploading', uploadPhase: 'transferring', uploadProgress: 99, timestamp: 100,
      }),
    ];
    await renderCenter();

    const phases = Array.from(document.querySelectorAll('[data-transfer-phase]'));
    // 阶段标签在进度区里，与文件名不在同一个子树上：先用文件名的 title 找到
    // 整行，再回到行内取阶段文案
    const textOf = (name: string) => {
      const nameEl = document.querySelector(`span[title="${name}"]`);
      const row = nameEl?.closest('div.px-4');
      return row?.querySelector('[data-transfer-phase]')?.textContent ?? undefined;
    };

    // 下载授权等待期不再是没有任何说明的空进度条
    expect(textOf('wait.bin')).toContain('等待主机响应');
    // 发送前的 SHA-256 校验与真实传输区分开，长文件不会看起来卡在 0%
    expect(textOf('hash.zip')).toContain('校验中');
    expect(textOf('move.zip')).toContain('传输中');
    // 已发完但 Host 还没回 ACK 的最后区间
    expect(textOf('ack.zip')).toContain('等待主机确认');
    // 只有真正在等外部响应的阶段才转圈，传输中的行不额外显示 spinner
    expect(phases.filter((el) => el.querySelector('.animate-spin'))).toHaveLength(2);
  });

  it('使用语义令牌、提供完整文件名提示并以 h2 作为区域标题', async () => {
    mocks.state.activeDownloads = [
      download({
        id: 'd-active',
        fileName: 'very-long-file-name-that-will-be-truncated-in-the-list.zip',
        status: 'downloading',
        progress: 40,
        resumed: true,
        resumeFrom: 512,
        transport: 'p2p',
        peerPath: 'direct',
      }),
    ];
    mocks.state.messages = [
      fileMessage({
        id: 'm-paused',
        uploadId: 'u-paused',
        fileName: 'paused.txt',
        content: 'paused.txt',
        uploadStatus: 'paused',
        uploadProgress: 30,
        timestamp: 50,
      }),
    ];
    await renderCenter();

    expect(document.querySelector('h2')?.textContent).toBe('传输中心');
    const nameSpan = Array.from(document.querySelectorAll('span')).find(
      (span) => span.textContent === 'very-long-file-name-that-will-be-truncated-in-the-list.zip',
    );
    expect(nameSpan?.getAttribute('title')).toBe(
      'very-long-file-name-that-will-be-truncated-in-the-list.zip',
    );

    const html = document.body.innerHTML;
    expect(html).not.toMatch(/amber|text-green-500|bg-green-500|text-blue-500|text-white\b/);
    expect(html).toContain('text-warning');
    expect(html).toContain('bg-warning');
    expect(html).toContain('border-success/40');
    expect(html).toContain('text-success');
    expect(html).toContain('text-accent-text');
  });
});
