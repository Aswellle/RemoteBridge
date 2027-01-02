// @vitest-environment happy-dom
/**
 * TextViewer 大文件分段预览提示回归测试：
 * 只读目录不传 onDownload 时仍须提示内容不完整，且不渲染无回调的「下载查看全部」按钮。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import TextViewer from '@/components/previews/TextViewer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bytes = new TextEncoder().encode('hello\nworld');

describe('TextViewer 分段预览提示', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => { root?.unmount(); });
      root = null;
    }
    host?.remove();
    host = null;
  });

  async function render(props: Partial<React.ComponentProps<typeof TextViewer>> = {}) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<TextViewer rawBytes={bytes} fileName="big.txt" {...props} />);
    });
    return host;
  }

  it('只读（无 onDownload）时显示不完整提示且不渲染下载按钮', async () => {
    const container = await render({ isPartial: true });
    expect(container.textContent).toContain('仅显示前 1MB 内容');
    expect(container.textContent).toContain('只读权限');
    expect(container.textContent).not.toContain('下载查看全部');
  });

  it('可下载时显示下载引导与「下载查看全部」按钮', async () => {
    const onDownload = vi.fn();
    const container = await render({ isPartial: true, onDownload });
    expect(container.textContent).toContain('完整内容请下载后查看');
    const button = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '下载查看全部',
    ) as HTMLButtonElement | undefined;
    expect(button).toBeTruthy();
    await act(async () => { button!.click(); });
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it('非分段预览不显示提示与下载按钮', async () => {
    const onDownload = vi.fn();
    const container = await render({ isPartial: false, onDownload });
    expect(container.textContent).not.toContain('仅显示前 1MB 内容');
    expect(container.textContent).not.toContain('下载查看全部');
  });
});
