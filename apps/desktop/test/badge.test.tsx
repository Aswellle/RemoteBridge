// @vitest-environment happy-dom
/**
 * Badge 原语文字对比度回归测试。
 *
 * 暗色主题下 10% 红底上 text-destructive 仅 3.73:1，danger tone 必须使用
 * 专用的 danger-text 文字色（5.50:1）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Badge } from '../src/renderer/components/ui/Badge';

describe('Badge', () => {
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

  it('danger tone 使用 danger-text 文字色', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(<Badge tone="danger">路径访问被阻止</Badge>);
    });

    const badge = host.querySelector('span');
    expect(badge?.textContent).toBe('路径访问被阻止');
    expect(badge?.className).toContain('bg-surface-danger/10');
    expect(badge?.className).toContain('text-danger-text');
    expect(badge?.className).not.toContain('text-destructive');
  });
});
