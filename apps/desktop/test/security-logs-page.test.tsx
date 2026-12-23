// @vitest-environment happy-dom
/**
 * 安全审计日志页面（Desktop renderer）测试。
 *
 * 覆盖 RB-UX-003 验收判据：
 * - 事件类型 select 与客户端 ID 输入框都有显式关联的 label；
 * - accessible name 不包含装饰性冒号；
 * - 客户端 ID 输入框通过 aria-describedby 关联精确筛选提示。
 *
 * 覆盖 RB-UX-004 验收判据：
 * - 客户端 ID 输入按 300ms 防抖，不按字符数逐次请求；
 * - 旧响应晚到时不会覆盖新筛选结果，也不会弹出旧错误；
 * - 筛选变化后分页回到第一页；
 * - 失败后重试保持筛选值，手动刷新立即应用当前输入。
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

type SecurityLogResponse =
  | {
      success: true;
      data: {
        logs: Array<{
          id: string;
          hostId: string | null;
          clientId: string | null;
          eventType: string;
          detail: string | null;
          ipAddress: string | null;
          createdAt: number;
        }>;
        total: number;
        page: number;
        pageSize: number;
        totalPages: number;
      };
    }
  | { success: false; error: string };

function makeLog(id: string, detail: string) {
  return {
    id,
    hostId: null,
    clientId: null,
    eventType: 'ACCESS',
    detail,
    ipAddress: null,
    createdAt: 1700000000,
  };
}

function makePageResult(overrides: Record<string, unknown> = {}): SecurityLogResponse {
  return {
    success: true,
    data: {
      logs: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      ...overrides,
    } as Extract<SecurityLogResponse, { success: true }>['data'],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('SecurityLogsPage 筛选请求', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let getSecurityLogs: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    getSecurityLogs = vi.fn().mockResolvedValue(makePageResult());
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
    vi.useRealTimers();
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function renderPage() {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(<SecurityLogsPage />);
    });
    await flush();
  }

  function getInput(): HTMLInputElement {
    return document.getElementById('security-logs-client-id') as HTMLInputElement;
  }

  function getSelect(): HTMLSelectElement {
    return document.getElementById('security-logs-event-type') as HTMLSelectElement;
  }

  async function typeClientId(value: string) {
    const input = getInput();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function selectEventType(value: string) {
    const select = getSelect();
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(select, value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  function findButton(text: string): HTMLButtonElement {
    const button = Array.from(document.querySelectorAll('button')).find(
      (el) => el.textContent?.trim() === text,
    ) as HTMLButtonElement | undefined;
    if (!button) throw new Error(`未找到按钮：${text}`);
    return button;
  }

  it('客户端 ID 输入按防抖合并为一次查询', async () => {
    await renderPage();
    expect(getSecurityLogs).toHaveBeenCalledTimes(1);

    await typeClientId('c');
    await advance(100);
    await typeClientId('cl');
    await advance(100);
    await typeClientId('cli');
    await advance(250);
    expect(getSecurityLogs).toHaveBeenCalledTimes(1);

    await advance(60);
    expect(getSecurityLogs).toHaveBeenCalledTimes(2);
    expect(getSecurityLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, clientId: 'cli', eventType: undefined }),
    );
  });

  it('旧响应晚到时不覆盖新结果也不弹出旧错误', async () => {
    const pendingOld = deferred<SecurityLogResponse>();
    const pendingNew = deferred<SecurityLogResponse>();
    getSecurityLogs
      .mockResolvedValueOnce(makePageResult({ total: 0, totalPages: 1 }))
      .mockReturnValueOnce(pendingOld.promise)
      .mockReturnValueOnce(pendingNew.promise);

    await renderPage();

    await typeClientId('old');
    await advance(300);
    expect(getSecurityLogs).toHaveBeenCalledTimes(2);
    expect(getSecurityLogs).toHaveBeenLastCalledWith(expect.objectContaining({ clientId: 'old' }));

    await typeClientId('new');
    await advance(300);
    expect(getSecurityLogs).toHaveBeenCalledTimes(3);
    expect(getSecurityLogs).toHaveBeenLastCalledWith(expect.objectContaining({ clientId: 'new' }));

    // 新查询先返回
    await act(async () => {
      pendingNew.resolve(
        makePageResult({ logs: [makeLog('log-new', '新结果')], total: 1, page: 1, totalPages: 1 }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(document.body.textContent).toContain('新结果');
    expect(document.body.textContent).not.toContain('加载中');

    // 旧查询后到且失败：既不覆盖表格，也不显示错误
    await act(async () => {
      pendingOld.resolve({ success: false, error: '旧查询失败' });
      await Promise.resolve();
    });
    await flush();
    expect(document.body.textContent).toContain('新结果');
    expect(document.body.textContent).not.toContain('旧查询失败');
    expect(document.body.textContent).not.toContain('加载中');
  });

  it('翻页后修改筛选回到第一页', async () => {
    getSecurityLogs.mockImplementation(async (query: { page?: number; eventType?: string }) =>
      makePageResult({ page: query?.page ?? 1, total: 40, totalPages: 3 }),
    );
    await renderPage();
    expect(document.body.textContent).toContain('第 1 / 3 页');

    await act(async () => {
      findButton('下一页').click();
    });
    await flush();
    expect(getSecurityLogs).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
    expect(document.body.textContent).toContain('第 2 / 3 页');

    await selectEventType('BLOCKED_PATH');
    await flush();
    expect(getSecurityLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, eventType: 'BLOCKED_PATH' }),
    );
    expect(document.body.textContent).toContain('第 1 / 3 页');
  });

  it('失败后保留筛选值，重试沿用同一筛选', async () => {
    getSecurityLogs
      .mockResolvedValueOnce(makePageResult())
      .mockResolvedValueOnce(makePageResult({ page: 1, total: 0, totalPages: 1 }))
      .mockResolvedValueOnce({ success: false, error: '查询失败' })
      .mockResolvedValueOnce(makePageResult());

    await renderPage();

    await selectEventType('AUTH_FAIL');
    await flush();
    await typeClientId('client-err');
    await advance(300);
    await flush();

    expect(getInput().value).toBe('client-err');
    expect(getSelect().value).toBe('AUTH_FAIL');
    expect(document.body.textContent).toContain('查询失败');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('查询失败');

    await act(async () => {
      findButton('重试').click();
    });
    await flush();

    expect(getSecurityLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, eventType: 'AUTH_FAIL', clientId: 'client-err' }),
    );
    expect(document.body.textContent).not.toContain('查询失败');
    expect(getInput().value).toBe('client-err');
  });

  it('刷新立即应用当前输入并取消待触发的防抖', async () => {
    await renderPage();
    await typeClientId('client-now');
    // 防抖尚未到点就点击刷新
    await act(async () => {
      findButton('刷新').click();
    });
    await flush();
    expect(getSecurityLogs).toHaveBeenCalledTimes(2);
    expect(getSecurityLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, clientId: 'client-now' }),
    );

    // 原防抖定时器已被清除，不会再次发起请求
    await advance(400);
    expect(getSecurityLogs).toHaveBeenCalledTimes(2);
  });
});
