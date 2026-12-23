// @vitest-environment happy-dom
/**
 * 设置页连接信息与服务状态展示测试。
 *
 * 覆盖：服务状态获取失败以 role="alert" 播报；长值（会话 ID / 主机名）可换行，
 * 在窄屏下不会撑破卡片。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

const mocks = vi.hoisted(() => ({
  overviewGet: vi.fn(),
  routerPush: vi.fn(),
  wsDisconnect: vi.fn(),
  clearDownloadStaging: vi.fn(),
  getDownloadStagingUsage: vi.fn(),
  getStorageEstimate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

const storeState = {
  connectionStatus: 'connected' as 'connected' | 'disconnected' | 'connecting' | 'error',
  hostInfo: { name: '一台名字很长很长的主机名-用于验证窄屏换行', os: 'Windows 11 Pro 23H2', version: '3.0.0' } as
    | { name?: string; os?: string; version?: string }
    | null,
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
  disconnect: vi.fn(),
};

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));

vi.mock('@/lib/api', () => ({
  default: { get: mocks.overviewGet },
}));

vi.mock('@/lib/download-manager', () => ({
  clearDownloadStaging: mocks.clearDownloadStaging,
  getDownloadStagingUsage: mocks.getDownloadStagingUsage,
}));

vi.mock('@/lib/download/opfs-staging', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/download/opfs-staging')>();
  return { ...actual, getStorageEstimate: mocks.getStorageEstimate };
});

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

vi.mock('@/lib/theme', () => ({
  applyTheme: vi.fn(),
  getSavedTheme: () => 'dark',
}));

vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connect: vi.fn(), disconnect: mocks.wsDisconnect, send: vi.fn() }),
}));

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector?: (s: typeof storeState) => unknown) =>
    selector ? selector(storeState) : storeState;
  useAppStore.getState = () => storeState;
  return { useAppStore };
});

import SettingsPage from '@/app/dashboard/settings/page';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function render(): void {
  flushSync(() => {
    root.render(<SettingsPage />);
  });
}

async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => {});
  }
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent?.trim() === text || b.textContent?.includes(text),
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

beforeEach(() => {
  vi.clearAllMocks();
  storeState.connectionStatus = 'connected';
  storeState.hostInfo = {
    name: '一台名字很长很长的主机名-用于验证窄屏换行',
    os: 'Windows 11 Pro 23H2',
    version: '3.0.0',
  };
  storeState.sessionId = '550e8400-e29b-41d4-a716-446655440000';

  mocks.overviewGet.mockResolvedValue({
    data: {
      data: {
        connections: { hostsOnline: 1, clientsOnline: 2 },
        sessions: { active: 1 },
        transfers: { active: 0 },
        rtc: {
          connections: {
            total: 0,
            byPath: {},
            directSharePct: 0,
            turnSharePct: 0,
            relaySharePct: 0,
            failurePct: 0,
          },
        },
        limits: {},
      },
    },
  });
  mocks.getDownloadStagingUsage.mockResolvedValue({ count: 0, bytes: 0, oldestUpdatedAt: null });
  mocks.getStorageEstimate.mockResolvedValue({ usage: 0, quota: 1024 * 1024 });

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('SettingsPage 连接信息与服务状态', () => {
  it('长会话 ID 与主机名使用可换行样式，避免在窄屏下撑破卡片', async () => {
    render();
    await settle();

    const sessionValue = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent === storeState.sessionId,
    );
    expect(sessionValue?.className).toContain('break-all');
    expect(sessionValue?.className).toContain('min-w-0');

    const hostValue = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent === storeState.hostInfo!.name,
    );
    expect(hostValue?.className).toContain('break-words');
    expect(hostValue?.className).toContain('text-right');
  });

  it('服务状态获取失败时以 role="alert" 展示错误', async () => {
    mocks.overviewGet.mockRejectedValue(new Error('network down'));
    render();
    await settle();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('无法获取服务状态');
  });

  it('连接中状态使用单个省略号并隐藏装饰性状态点', async () => {
    storeState.connectionStatus = 'connecting';
    render();
    await settle();

    expect(container.textContent).toContain('连接中…');
    expect(container.textContent).not.toContain('连接中...');
    const dot = container.querySelector('span[aria-hidden="true"].bg-warning');
    expect(dot).not.toBeNull();
  });

  it('断开连接前先确认，取消不断开，确认后断开并返回连接页', async () => {
    render();
    await settle();
    const trigger = buttonByText(container, '断开连接');
    trigger.focus();

    flushSync(() => {
      trigger.click();
    });
    let dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('h2')?.textContent).toBe('断开当前连接？');
    expect(dialog.textContent).toContain('重新输入');
    // 危险操作默认聚焦取消
    expect(document.activeElement).toBe(buttonByText(dialog, '取消'));

    flushSync(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(storeState.disconnect).not.toHaveBeenCalled();
    expect(mocks.wsDisconnect).not.toHaveBeenCalled();
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    flushSync(() => {
      trigger.click();
    });
    dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    const confirm = buttonByText(dialog, '断开连接');
    flushSync(() => {
      confirm.click();
    });
    expect(storeState.disconnect).toHaveBeenCalledTimes(1);
    expect(mocks.wsDisconnect).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledWith('/');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('已断开连接');
  });
});
