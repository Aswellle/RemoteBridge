// @vitest-environment happy-dom
/**
 * Web Dialog / ConfirmDialog 原语与设置页清理确认（RB-UX-020）。
 *
 * 覆盖验收判据：
 * - Dialog/ConfirmDialog 统一初始焦点、Tab 圈闭、Escape/遮罩关闭、busy 阻止关闭与焦点恢复；
 * - 父组件重渲染（传入新的回调引用）不会重置对话框内当前焦点；
 * - 「清理下载暂存」先说明会取消进行中的下载并删除恢复记录，确认后执行，
 *   失败留在框内可重试或取消，成功后关闭并刷新占用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

const mocks = vi.hoisted(() => ({
  clearDownloadStaging: vi.fn(),
  getDownloadStagingUsage: vi.fn(),
  getStorageEstimate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  overviewGet: vi.fn(),
  routerPush: vi.fn(),
}));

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

const storeState = {
  connectionStatus: 'connected' as const,
  hostInfo: { hostId: 'host-1' },
  sessionId: 'session-1',
  disconnect: vi.fn(),
};

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector?: (s: typeof storeState) => unknown) =>
    selector ? selector(storeState) : storeState;
  useAppStore.getState = () => storeState;
  return { useAppStore };
});

vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connect: vi.fn(), disconnect: vi.fn(), send: vi.fn() }),
}));

import { Dialog, useDialogA11y } from '@/components/ui/Dialog';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import SettingsPage from '@/app/dashboard/settings/page';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function render(ui: React.ReactElement): void {
  flushSync(() => {
    root.render(ui);
  });
}

async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => {});
  }
}

function pressKey(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const target = (document.activeElement as HTMLElement | null) ?? document;
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent?.trim() === text || b.textContent?.includes(text),
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

beforeEach(() => {
  mocks.clearDownloadStaging.mockReset();
  mocks.getDownloadStagingUsage.mockReset();
  mocks.getStorageEstimate.mockReset();
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  mocks.overviewGet.mockReset();
  mocks.routerPush.mockReset();

  mocks.overviewGet.mockResolvedValue({
    data: {
      data: {
        connections: { hostsOnline: 1, clientsOnline: 1 },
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
  mocks.getDownloadStagingUsage.mockResolvedValue({
    count: 2,
    bytes: 2048,
    oldestUpdatedAt: null,
  });
  mocks.getStorageEstimate.mockResolvedValue({ usage: 2048, quota: 1024 * 1024 });
  mocks.clearDownloadStaging.mockResolvedValue(2);

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('Web ConfirmDialog 原语', () => {
  it('危险操作默认聚焦取消，Tab 圈闭，Escape/遮罩关闭，busy 阻止关闭', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const triggerRef = React.createRef<HTMLButtonElement>();

    function Harness({
      open,
      busy = false,
      error = null,
      tone = 'danger',
    }: {
      open: boolean;
      busy?: boolean;
      error?: string | null;
      tone?: 'default' | 'danger';
    }) {
      return (
        <div>
          <button ref={triggerRef}>触发按钮</button>
          {open && (
            <ConfirmDialog
              title="清理暂存？"
              description="清理后无法恢复。"
              confirmLabel="确认清理"
              busyLabel="清理中…"
              tone={tone}
              busy={busy}
              error={error}
              onConfirm={onConfirm}
              onCancel={onCancel}
              returnFocusRef={triggerRef}
            />
          )}
        </div>
      );
    }

    render(<Harness open />);

    let dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const titleId = dialog.getAttribute('aria-labelledby');
    const descId = dialog.getAttribute('aria-describedby');
    expect(document.getElementById(titleId!)?.textContent).toBe('清理暂存？');
    expect(document.getElementById(descId!)?.textContent).toBe('清理后无法恢复。');

    const cancel = buttonByText(dialog, '取消');
    const confirm = buttonByText(dialog, '确认清理');
    expect(document.activeElement).toBe(cancel);

    pressKey('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    pressKey('Tab');
    expect(document.activeElement).toBe(cancel);

    // 点击面板内部不关闭，点击遮罩关闭
    flushSync(() => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onCancel).not.toHaveBeenCalled();
    const overlay = dialog.parentElement as HTMLElement;
    flushSync(() => {
      overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    // 失败态保留错误提示
    render(<Harness open error="清理失败，请重试" />);
    dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('清理失败，请重试');

    // busy：禁用按钮，Escape 与遮罩都不关闭
    onCancel.mockClear();
    render(<Harness open busy error="清理失败，请重试" />);
    dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(buttonByText(dialog, '取消').disabled).toBe(true);
    expect(buttonByText(dialog, '清理中…').disabled).toBe(true);
    flushSync(() => {
      pressKey('Escape');
    });
    expect(onCancel).not.toHaveBeenCalled();
    flushSync(() => {
      (dialog.parentElement as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onCancel).not.toHaveBeenCalled();

    // 非危险操作默认聚焦确认并触发 onConfirm
    render(<Harness open tone="default" />);
    dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    const defaultConfirm = buttonByText(dialog, '确认清理');
    expect(document.activeElement).toBe(defaultConfirm);
    flushSync(() => {
      defaultConfirm.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // 关闭后焦点归还 returnFocusRef
    render(<Harness open={false} />);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(buttonByText(container, '触发按钮'));
  });

  it('父组件重渲染传入新的 onClose 引用时不会重置对话框内的焦点', () => {
    function RerenderHarness({ tick }: { tick: number }) {
      const panelRef = React.useRef<HTMLDivElement>(null);
      useDialogA11y({
        open: true,
        containerRef: panelRef,
        // 每次渲染都是新函数引用，模拟 UploadDialog 父组件传入的内联 onCancel
        onClose: () => undefined,
      });
      return (
        <div ref={panelRef} role="dialog" aria-modal="true" tabIndex={-1}>
          <button>第一项</button>
          <button>第二项</button>
          <span>{tick}</span>
        </div>
      );
    }

    render(<RerenderHarness tick={0} />);
    const first = buttonByText(container, '第一项');
    const second = buttonByText(container, '第二项');
    expect(document.activeElement).toBe(first);

    second.focus();
    render(<RerenderHarness tick={1} />);
    expect(document.activeElement).toBe(second);
  });

  it('Dialog 支持 focusContainer 初始聚焦容器，关闭时恢复之前的焦点', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    function Harness({ open, onClose }: { open: boolean; onClose: () => void }) {
      return (
        <div>
          {open && (
            <Dialog onClose={onClose} ariaLabel="底栏面板" focusContainer className="p-6">
              <button>动作一</button>
              <button>动作二</button>
            </Dialog>
          )}
        </div>
      );
    }

    const onClose = vi.fn();
    render(<Harness open onClose={onClose} />);
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(document.activeElement).toBe(dialog);

    // Tab 从容器进入首项，末项 Tab 回到首项
    pressKey('Tab');
    const first = buttonByText(dialog, '动作一');
    const second = buttonByText(dialog, '动作二');
    expect(document.activeElement).toBe(first);
    second.focus();
    pressKey('Tab');
    expect(document.activeElement).toBe(first);

    flushSync(() => {
      pressKey('Escape');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    render(<Harness open={false} onClose={onClose} />);
    expect(document.activeElement).toBe(trigger);
  });
});

describe('Web 设置页清理下载暂存确认', () => {
  async function renderSettings(): Promise<HTMLDivElement> {
    render(<SettingsPage />);
    await settle();
    return container;
  }

  it('清理暂存前先确认；Escape 取消不调用清理并归还焦点', async () => {
    await renderSettings();
    const trigger = buttonByText(container, '清理下载暂存');
    expect(trigger.disabled).toBe(false);

    trigger.focus();
    flushSync(() => {
      trigger.click();
    });

    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    const titleId = dialog.getAttribute('aria-labelledby');
    expect(document.getElementById(titleId!)?.textContent).toBe('清理下载暂存？');
    expect(dialog.textContent).toContain('将取消进行中的下载');
    expect(dialog.textContent).toContain('2 个');
    expect(dialog.textContent).toContain('2 KB');
    expect(dialog.textContent).toContain('无法撤销');

    const cancel = buttonByText(dialog, '取消');
    const confirm = buttonByText(dialog, '确认清理');
    expect(document.activeElement).toBe(cancel);

    pressKey('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    pressKey('Tab');
    expect(document.activeElement).toBe(cancel);

    flushSync(() => {
      pressKey('Escape');
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.clearDownloadStaging).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it('确认后显示清理中并禁用关闭，成功后关闭并刷新占用', async () => {
    let resolveClear!: (removed: number) => void;
    const pending = new Promise<number>((resolve) => {
      resolveClear = resolve;
    });
    mocks.clearDownloadStaging.mockReturnValueOnce(pending);

    await renderSettings();
    const trigger = buttonByText(container, '清理下载暂存');
    flushSync(() => {
      trigger.click();
    });
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    const confirm = buttonByText(dialog, '确认清理');
    const usageCallsBefore = mocks.getDownloadStagingUsage.mock.calls.length;

    flushSync(() => {
      confirm.click();
    });
    expect(mocks.clearDownloadStaging).toHaveBeenCalledTimes(1);
    const busyConfirm = buttonByText(dialog, '清理中…');
    expect(busyConfirm.disabled).toBe(true);
    expect(buttonByText(dialog, '取消').disabled).toBe(true);
    // busy 时 Escape 不关闭
    flushSync(() => {
      pressKey('Escape');
    });
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    resolveClear(2);
    await settle();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      '已清理下载暂存',
      expect.objectContaining({ description: '删除 2 个未完成的下载暂存' }),
    );
    expect(mocks.getDownloadStagingUsage.mock.calls.length).toBeGreaterThan(usageCallsBefore);
  });

  it('清理失败时留在对话框内显示原因，可取消关闭', async () => {
    mocks.clearDownloadStaging.mockRejectedValueOnce(new Error('OPFS unavailable'));

    await renderSettings();
    flushSync(() => {
      buttonByText(container, '清理下载暂存').click();
    });
    let dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    flushSync(() => {
      buttonByText(dialog, '确认清理').click();
    });
    await settle();

    dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('清理下载暂存失败，请稍后重试');
    expect(mocks.toastError).toHaveBeenCalledWith('清理下载暂存失败');
    expect(buttonByText(dialog, '取消').disabled).toBe(false);

    flushSync(() => {
      buttonByText(dialog, '取消').click();
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
