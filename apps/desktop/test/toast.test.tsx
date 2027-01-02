// @vitest-environment happy-dom
/**
 * Desktop Toast 原语测试（RB-UX-011）。
 *
 * 覆盖验收判据：
 * - info / success / warning 使用 polite 的 role="status"，error 使用 assertive 的 role="alert"；
 * - 容器只作 region，不再叠加 live 语义导致重复播报；
 * - 重复提示合并并重新计时，同屏数量受限，保留主动关闭与动作按钮；
 * - 错误提示与带动作的提示不自动消失，必须由用户关闭；
 * - 卸载时清理全部计时器，无卸载后状态更新。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ToastContainer, showToast } from '../src/renderer/components/ui/Toast';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ToastContainer', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  async function renderContainer(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<ToastContainer />);
    });
    return host;
  }

  function items(container: HTMLElement): HTMLElement[] {
    return Array.from(container.querySelectorAll<HTMLElement>('[role="status"], [role="alert"]'));
  }

  it('普通提示为 polite status，错误提示为 assertive alert，容器不重复声明 live', async () => {
    const container = await renderContainer();
    act(() => {
      showToast('info', '信息提示');
      showToast('success', '保存成功');
      showToast('warning', '请注意');
      showToast('error', '连接失败', '请检查设置');
    });
    const region = container.querySelector('[role="region"]');
    expect(region?.getAttribute('aria-label')).toBe('通知');
    expect(region?.hasAttribute('aria-live')).toBe(false);

    const nodes = items(container);
    expect(nodes).toHaveLength(4);
    const byTitle = (title: string) => nodes.find((n) => n.textContent?.includes(title));
    for (const title of ['信息提示', '保存成功', '请注意']) {
      const node = byTitle(title);
      expect(node?.getAttribute('role')).toBe('status');
      expect(node?.getAttribute('aria-live')).toBe('polite');
      expect(node?.getAttribute('aria-atomic')).toBe('true');
    }
    const errorNode = byTitle('连接失败');
    expect(errorNode?.getAttribute('role')).toBe('alert');
    expect(errorNode?.getAttribute('aria-live')).toBe('assertive');
    expect(errorNode?.getAttribute('aria-atomic')).toBe('true');
  });

  it('重复提示合并为一条并重新计时', async () => {
    const container = await renderContainer();
    act(() => {
      showToast('success', '已保存', '设置已生效');
    });
    expect(items(container)).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(5000);
      showToast('success', '已保存', '设置已生效');
    });
    expect(items(container)).toHaveLength(1);

    // 原计时点（8000ms）已过，但合并后重新计时，仍需等到 13000ms 才消失
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(items(container)).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(items(container)).toHaveLength(0);
  });

  it('错误提示与带动作的提示不会自动消失，普通提示仍按时退场', async () => {
    const container = await renderContainer();
    act(() => {
      showToast('success', '已保存');
      showToast('error', '连接失败', '请检查设置');
      showToast('warning', '需要处理', undefined, { label: '去设置', onClick: () => {} });
    });
    expect(items(container)).toHaveLength(3);

    // 远超 8s 停留时长：只有普通提示退场，失败原因与补救入口仍在
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    const text = container.textContent ?? '';
    expect(text).not.toContain('已保存');
    expect(text).toContain('连接失败');
    expect(text).toContain('需要处理');

    // 只能由用户主动关闭
    const closeButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="关闭通知"]'),
    );
    expect(closeButtons).toHaveLength(2);
    act(() => closeButtons[0].click());
    act(() => closeButtons[1].click());
    expect(items(container)).toHaveLength(0);
  });

  it('同屏最多保留 4 条，超出时丢弃最早一条', async () => {
    const container = await renderContainer();
    act(() => {
      for (let i = 1; i <= 5; i++) showToast('info', `提示 ${i}`);
    });
    const nodes = items(container);
    expect(nodes).toHaveLength(4);
    const text = container.textContent ?? '';
    expect(text).not.toContain('提示 1');
    expect(text).toContain('提示 2');
    expect(text).toContain('提示 5');
  });

  it('支持关闭按钮与动作按钮，卸载后清理计时器', async () => {
    const container = await renderContainer();
    const onAction = vi.fn();
    act(() => {
      showToast('info', '可操作提示', undefined, { label: '打开设置', onClick: onAction });
      showToast('error', '连接失败');
    });
    expect(items(container)).toHaveLength(2);

    // 动作按钮：先执行回调再关闭该条
    const actionButton = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('打开设置'));
    act(() => actionButton!.click());
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(items(container)).toHaveLength(1);

    // 关闭按钮：type="button" 且提供不小于 24px 的点击热区
    const closeButton = container.querySelector<HTMLButtonElement>('button[aria-label="关闭通知"]')!;
    expect(closeButton.getAttribute('type')).toBe('button');
    expect(closeButton.className).toContain('size-7');
    act(() => closeButton.click());
    expect(items(container)).toHaveLength(0);

    // 卸载后计时器全部清理，推进时间不会触发任何更新
    act(() => {
      showToast('info', '卸载前提示');
    });
    expect(items(container)).toHaveLength(1);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      root!.unmount();
    });
    root = null;
    expect(() => vi.advanceTimersByTime(10000)).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
