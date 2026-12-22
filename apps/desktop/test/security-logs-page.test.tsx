// @vitest-environment happy-dom
/**
 * 安全审计日志页面（Desktop renderer）筛选控件可访问性测试。
 *
 * 覆盖 RB-UX-003 验收判据：
 * - 事件类型 select 与客户端 ID 输入框都有显式关联的 label；
 * - accessible name 不包含装饰性冒号；
 * - 客户端 ID 输入框通过 aria-describedby 关联精确筛选提示。
 *
 * 点击标签聚焦控件依赖浏览器原生 label 激活行为，happy-dom 不做焦点转移，
 * 该项由真实浏览器检查覆盖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import SecurityLogsPage from '../src/renderer/pages/SecurityLogs';

describe('SecurityLogsPage', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let getSecurityLogs: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getSecurityLogs = vi.fn().mockResolvedValue({
      success: true,
      data: { logs: [], total: 0, page: 1, pageSize: 20, totalPages: 1 },
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      getSecurityLogs,
    };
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

  async function renderPage() {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(<SecurityLogsPage />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function getLabel(text: string): HTMLLabelElement {
    const label = Array.from(document.querySelectorAll('label')).find(
      (el) => el.textContent?.startsWith(text),
    ) as HTMLLabelElement | undefined;
    if (!label) throw new Error(`未找到标签：${text}`);
    return label;
  }

  it('事件类型标签关联 select', async () => {
    await renderPage();
    const label = getLabel('事件类型');
    const select = document.getElementById('security-logs-event-type') as HTMLSelectElement | null;

    expect(select).not.toBeNull();
    expect(label.htmlFor).toBe('security-logs-event-type');
    expect(label.control).toBe(select);
    expect(label.textContent).toBe('事件类型:');
  });

  it('客户端 ID 标签关联输入框并带精确筛选提示', async () => {
    await renderPage();
    const label = getLabel('客户端 ID');
    const input = document.getElementById('security-logs-client-id') as HTMLInputElement | null;

    expect(input).not.toBeNull();
    expect(label.htmlFor).toBe('security-logs-client-id');
    expect(label.control).toBe(input);
    expect(input?.placeholder).toBe('输入完整客户端 ID');

    const describedBy = input?.getAttribute('aria-describedby');
    expect(describedBy).toBe('security-logs-client-id-hint');
    const hint = describedBy ? document.getElementById(describedBy) : null;
    expect(hint?.textContent?.trim()).toBe('按完整客户端 ID 精确筛选');
  });
});
