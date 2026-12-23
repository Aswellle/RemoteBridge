// @vitest-environment happy-dom
/**
 * 目录收藏快捷键条的语义色与无障碍测试。
 *
 * 覆盖：收藏后选中态使用 accent 语义令牌（而非与 warning 混淆的 amber 色阶），
 * 图标为装饰性并隐藏于辅助技术。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import FileShortcuts from '@/components/FileShortcuts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('FileShortcuts 收藏态样式', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    localStorage.clear();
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

  async function renderShortcuts(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(<FileShortcuts hostId="host-1" currentPath="/docs" onNavigate={vi.fn()} />);
    });
    return host;
  }

  it('收藏后使用 accent 语义令牌并隐藏装饰图标', async () => {
    const container = await renderShortcuts();
    const toggle = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('收藏当前目录'),
    ) as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

    await act(async () => {
      toggle.click();
    });

    const favToggle = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已收藏'),
    ) as HTMLButtonElement;
    expect(favToggle.getAttribute('aria-pressed')).toBe('true');
    expect(favToggle.className).toContain('text-accent-text');
    expect(favToggle.className).toContain('bg-accent-surface/10');
    expect(favToggle.className).not.toMatch(/amber/);
  });
});
