// @vitest-environment happy-dom
/**
 * 面包屑（Web Breadcrumb）回归测试。
 *
 * - 上级目录使用 accent-text 文字令牌（深色主题下 primary 不达 AA）且不折行；
 * - 当前目录只作为文本显示，不渲染成按钮；
 * - 点击上级目录按钮回传目标路径。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import Breadcrumb from '@/components/Breadcrumb';

const ITEMS = [
  { name: '根目录', path: '/' },
  { name: 'home', path: '/home' },
  { name: 'ubuntu', path: '/home/ubuntu' },
];

describe('Breadcrumb', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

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

  async function render(items = ITEMS) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onNavigate = vi.fn();
    await act(async () => {
      root?.render(<Breadcrumb items={items} onNavigate={onNavigate} />);
    });
    return { onNavigate, nav: host.querySelector('nav') as HTMLElement };
  }

  it('上级目录使用 accent-text 文字令牌且禁止折行', async () => {
    const { nav } = await render();
    const buttons = Array.from(nav.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual(['根目录', 'home']);

    for (const button of buttons) {
      expect(button.className).toContain('text-accent-text');
      expect(button.className).not.toContain('text-primary');
    }
    // 导航容器可横向滚动，条目自身不收缩、不换行
    expect(nav.className).toContain('overflow-x-auto');
    for (const item of Array.from(nav.children).slice(1)) {
      expect(item.className).toContain('shrink-0');
      expect(item.className).toContain('whitespace-nowrap');
    }
  });

  it('点击上级目录回传目标路径，当前目录只是文本', async () => {
    const { onNavigate, nav } = await render();
    const buttons = Array.from(nav.querySelectorAll('button'));
    await act(async () => {
      buttons[0].click();
    });
    expect(onNavigate).toHaveBeenLastCalledWith('/');
    await act(async () => {
      buttons[1].click();
    });
    expect(onNavigate).toHaveBeenLastCalledWith('/home');

    // 当前目录（ubuntu）没有按钮形态
    expect(buttons.map((b) => b.textContent)).not.toContain('ubuntu');
    expect(nav.textContent).toContain('ubuntu');
  });

  it('没有路径片段时只显示占位图标与斜杠', async () => {
    const { nav } = await render([]);
    expect(nav).toBeNull();
    expect(host?.textContent).toContain('/');
  });
});
