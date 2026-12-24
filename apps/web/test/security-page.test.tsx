// @vitest-environment happy-dom
/**
 * 安全审计日志页查询行为测试。
 *
 * 覆盖：客户端 ID 输入 300ms 防抖后只发一次请求、慢的旧响应不会覆盖新筛选结果、
 * 刷新按钮立即应用当前输入、请求错误通过 role="alert" 播报。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  logError: vi.fn(),
  state: { connectionStatus: 'connected' as string },
}));

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state);
  return { useAppStore };
});

vi.mock('@/lib/api', () => ({
  default: { get: mocks.get },
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: mocks.logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import SecurityPage from '@/app/dashboard/security/page';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function pageResponse(logs: Array<Record<string, unknown>>, total = logs.length) {
  return {
    data: {
      success: true,
      data: {
        logs,
        total,
        page: 1,
        pageSize: 20,
        totalPages: total > 0 ? 1 : 0,
      },
    },
  };
}

function makeLog(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    hostId: 'h1',
    clientId: null,
    eventType: 'AUTH_FAIL',
    detail: null,
    ipAddress: '127.0.0.1',
    createdAt: 1700000000,
    ...overrides,
  };
}

const roots: Root[] = [];
const containers: HTMLElement[] = [];

async function renderPage(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  await act(async () => {
    root.render(<SecurityPage />);
  });
  return container;
}

function unmountAll(): void {
  for (const root of roots.splice(0)) {
    flushSync(() => root.unmount());
  }
  for (const container of containers.splice(0)) container.remove();
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  valueSetter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setNativeSelectValue(select: HTMLSelectElement, value: string): void {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  valueSetter.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

describe('SecurityPage 查询与筛选', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.connectionStatus = 'connected';
    vi.useFakeTimers();
  });

  afterEach(() => {
    unmountAll();
    vi.useRealTimers();
  });

  it('初始加载请求第一页且未带筛选条件', async () => {
    mocks.get.mockResolvedValueOnce(pageResponse([makeLog('l1')]));
    const container = await renderPage();
    await flushMicrotasks();

    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.get).toHaveBeenCalledWith('/security-logs', {
      params: { page: 1, pageSize: 20 },
    });
    expect(container.textContent).toContain('共 1 条记录');
  });

  it('客户端 ID 输入防抖 300ms，停止输入后只发一次请求', async () => {
    mocks.get.mockResolvedValue(pageResponse([]));
    const container = await renderPage();
    await flushMicrotasks();
    expect(mocks.get).toHaveBeenCalledTimes(1);

    const input = container.querySelector<HTMLInputElement>('#filter-client-id')!;
    await act(async () => {
      setNativeInputValue(input, 'a');
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(mocks.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      setNativeInputValue(input, 'abc123');
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(mocks.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    await flushMicrotasks();
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.get).toHaveBeenLastCalledWith('/security-logs', {
      params: { page: 1, pageSize: 20, clientId: 'abc123' },
    });
  });

  it('慢的旧请求后返回时不会覆盖较新的筛选结果', async () => {
    mocks.get.mockResolvedValueOnce(pageResponse([]));
    const container = await renderPage();
    await flushMicrotasks();

    const slow = deferred<ReturnType<typeof pageResponse>>();
    const fast = deferred<ReturnType<typeof pageResponse>>();
    mocks.get.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);

    const select = container.querySelector<HTMLSelectElement>('#filter-event-type')!;
    await act(async () => {
      setNativeSelectValue(select, 'AUTH_FAIL');
    });
    await flushMicrotasks();
    await act(async () => {
      setNativeSelectValue(select, 'BLOCKED_PATH');
    });
    await flushMicrotasks();

    expect(mocks.get).toHaveBeenCalledTimes(3);

    // 新请求先返回
    fast.resolve(pageResponse([makeLog('new', { eventType: 'BLOCKED_PATH', detail: 'new-result' })]));
    await flushMicrotasks();
    // 旧请求后返回，应被忽略
    slow.resolve(pageResponse([makeLog('old', { eventType: 'AUTH_FAIL', detail: 'stale-result' })]));
    await flushMicrotasks();

    expect(container.textContent).toContain('new-result');
    expect(container.textContent).not.toContain('stale-result');
  });

  it('点击刷新立即应用输入框中的客户端 ID，无需等待防抖', async () => {
    mocks.get.mockResolvedValue(pageResponse([]));
    const container = await renderPage();
    await flushMicrotasks();
    expect(mocks.get).toHaveBeenCalledTimes(1);

    const input = container.querySelector<HTMLInputElement>('#filter-client-id')!;
    await act(async () => {
      setNativeInputValue(input, 'client-9');
    });
    await act(async () => {
      findButton(container, '刷新').click();
    });
    await flushMicrotasks();

    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.get).toHaveBeenLastCalledWith('/security-logs', {
      params: { page: 1, pageSize: 20, clientId: 'client-9' },
    });

    // 防抖定时器已被取消，继续等待也不会再发一次请求
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    await flushMicrotasks();
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  it('查询失败时以 role="alert" 展示错误信息', async () => {
    mocks.get.mockRejectedValueOnce({ response: { data: { error: { message: '服务器繁忙' } } } });
    const container = await renderPage();
    await flushMicrotasks();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('服务器繁忙');
  });

  it('筛选无结果时说明是筛选导致，并可一键清除筛选条件', async () => {
    mocks.get.mockResolvedValue(pageResponse([]));
    const container = await renderPage();
    await flushMicrotasks();
    expect(container.textContent).toContain('暂无安全日志');

    const select = container.querySelector<HTMLSelectElement>('#filter-event-type')!;
    const input = container.querySelector<HTMLInputElement>('#filter-client-id')!;
    await act(async () => {
      setNativeSelectValue(select, 'AUTH_FAIL');
    });
    await flushMicrotasks();
    await act(async () => {
      setNativeInputValue(input, 'client-x');
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('没有符合筛选条件的日志');
    expect(container.textContent).not.toContain('暂无安全日志');

    await act(async () => {
      findButton(container, '清除筛选条件').click();
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('暂无安全日志');
    expect(container.textContent).not.toContain('没有符合筛选条件的日志');
    expect(input.value).toBe('');
    expect(select.value).toBe('');
    expect(mocks.get).toHaveBeenLastCalledWith('/security-logs', {
      params: { page: 1, pageSize: 20 },
    });
  });

  it('同时渲染移动端卡片列表与桌面表格，窄屏下不再只有会被挤压的五列表格', async () => {
    mocks.get.mockResolvedValueOnce(pageResponse([makeLog('l1', { eventType: 'ACCESS_DOWNLOAD' })]));

    const container = await renderPage();

    expect(container.querySelector('ul.md\\:hidden')).not.toBeNull();
    expect(container.querySelector('table')?.closest('.md\\:block')).not.toBeNull();
    const cardBadge = container.querySelector('ul li span');
    expect(cardBadge?.textContent).toBe('文件下载');
  });
});
