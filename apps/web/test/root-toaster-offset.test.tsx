// @vitest-environment happy-dom
/**
 * RootLayout 的 Toast 挂载配置测试（实机联调回归）：
 * 移动端 Sonner 会把 toast 铺满整行，默认 top:16 会覆盖左上角汉堡菜单与右上角全局传输入口；
 * 要求 mobileOffset.top 让开 56px 高的常驻导航按钮区，并提供可访问的关闭按钮。
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';

const { toasterProps } = vi.hoisted(() => ({
  toasterProps: { current: null as Record<string, unknown> | null },
}));

vi.mock('sonner', () => ({
  Toaster: (props: Record<string, unknown>) => {
    toasterProps.current = props;
    return React.createElement('section', { 'data-testid': 'toaster' });
  },
}));

vi.mock('@/components/PwaRegistration', () => ({ default: () => null }));
vi.mock('@/components/MotionProvider', () => ({ default: ({ children }: { children: React.ReactNode }) => children }));

import RootLayout from '@/app/layout';

describe('RootLayout Toaster 定位与可关闭性', () => {
  it('toast 顶部偏移避开移动端常驻导航按钮，且提供中文关闭按钮', () => {
    const tree = RootLayout({ children: React.createElement('main', null, 'content') });
    // RootLayout 返回 <html>，直接递归渲染其元素子树找到 <Toaster>
    function renderNode(node: unknown): void {
      if (!node || typeof node !== 'object') return;
      const el = node as React.ReactElement<{ children?: React.ReactNode }>;
      if (typeof el.type === 'function') {
        (el.type as (p: unknown) => unknown)(el.props);
        return;
      }
      React.Children.forEach(el.props?.children, renderNode);
    }
    renderNode(tree);

    expect(toasterProps.current).toBeTruthy();
    const p = toasterProps.current!;
    const mobile = p.mobileOffset as { top: string | number };
    expect(mobile).toBeTruthy();
    expect(Number.parseInt(String(mobile.top), 10)).toBeGreaterThanOrEqual(64);
    expect(p.closeButton).toBe(true);
    expect((p.toastOptions as { closeButtonAriaLabel: string }).closeButtonAriaLabel).toBe('关闭通知');
  });
});
