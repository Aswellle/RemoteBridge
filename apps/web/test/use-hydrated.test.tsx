// @vitest-environment happy-dom
/**
 * useHydrated 水合判定测试。
 *
 * 服务端渲染（预渲染）必须返回 false，水合完成后切到 true；
 * 否则依赖 localStorage 的文本会在首帧就与服务端 HTML 不一致（React #418）。
 */
import { describe, expect, it } from 'vitest';
import React, { act } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { useHydrated } from '@/hooks/useHydrated';

function Probe() {
  const hydrated = useHydrated();
  return <span>{hydrated ? 'hydrated' : 'ssr'}</span>;
}

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useHydrated', () => {
  it('服务端渲染返回 false，水合完成后返回 true', async () => {
    const html = renderToString(<Probe />);
    expect(html).toContain('ssr');

    const container = document.createElement('div');
    document.body.appendChild(container);
    container.innerHTML = html;

    let root: ReturnType<typeof hydrateRoot> | null = null;
    await act(async () => {
      root = hydrateRoot(container, <Probe />);
    });

    expect(container.textContent).toBe('hydrated');

    await act(async () => {
      root?.unmount();
    });
    container.remove();
  });
});
