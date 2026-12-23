// @vitest-environment happy-dom
/**
 * 关于设置页（Desktop renderer）状态反馈测试。
 *
 * 覆盖：
 * - 下载更新时进度条以 progressbar 语义暴露百分比；
 * - 检查更新失败以 role="alert" 播报；
 * - 检查进行中提示使用单字符省略号并禁用按钮；
 * - 外部链接按钮使用 type="button" 且装饰图标 aria-hidden。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AboutSettings } from '../src/renderer/settings/AboutSettings';
import type { SysInfo } from '../src/renderer/settings/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SYS_INFO: SysInfo = {
  appVersion: '3.0.0',
  electronVersion: '45.0.0',
  nodeVersion: '24.0.0',
  chromeVersion: '140.0.0',
  osVersion: 'Windows 11',
  platform: 'win32',
  arch: 'x64',
  hostname: 'DESKTOP-TEST',
};

describe('AboutSettings', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let updateStatus: Record<string, unknown>;
  let electronAPI: {
    onUpdateStatus: ReturnType<typeof vi.fn>;
    getUpdateStatus: ReturnType<typeof vi.fn>;
    removeAllListeners: ReturnType<typeof vi.fn>;
    getAppIcon: ReturnType<typeof vi.fn>;
    checkForUpdates: ReturnType<typeof vi.fn>;
    downloadUpdate: ReturnType<typeof vi.fn>;
    installUpdate: ReturnType<typeof vi.fn>;
    openExternal: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    updateStatus = { state: 'idle' };
    electronAPI = {
      onUpdateStatus: vi.fn().mockReturnValue(() => {}),
      getUpdateStatus: vi.fn().mockImplementation(async () => updateStatus),
      removeAllListeners: vi.fn(),
      getAppIcon: vi.fn().mockResolvedValue(''),
      checkForUpdates: vi.fn().mockResolvedValue({ success: true, status: { state: 'not-available' } }),
      downloadUpdate: vi.fn().mockResolvedValue({ success: true }),
      installUpdate: vi.fn().mockResolvedValue(undefined),
      openExternal: vi.fn().mockResolvedValue({ success: true }),
    };
    (window as unknown as { electronAPI: unknown }).electronAPI = electronAPI;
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
  });

  async function settle(rounds = 4): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function renderPage(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<AboutSettings sysInfo={SYS_INFO} />);
    });
    await settle();
    return host;
  }

  function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === text);
    if (!button) throw new Error(`button not found: ${text}`);
    return button;
  }

  it('下载中展示可访问的进度条', async () => {
    updateStatus = {
      state: 'downloading',
      version: '3.1.0',
      percent: 42.4,
      bytesPerSecond: 1024,
      transferred: 10 * 1024 * 1024,
      total: 24 * 1024 * 1024,
    };
    const container = await renderPage();

    const progressbar = container.querySelector('[role="progressbar"]');
    expect(progressbar).toBeTruthy();
    expect(progressbar?.getAttribute('aria-label')).toBe('更新下载进度');
    expect(progressbar?.getAttribute('aria-valuemin')).toBe('0');
    expect(progressbar?.getAttribute('aria-valuemax')).toBe('100');
    expect(progressbar?.getAttribute('aria-valuenow')).toBe('42');
  });

  it('检查更新失败以 alert 播报并保留重试入口', async () => {
    electronAPI.checkForUpdates.mockResolvedValueOnce({ success: false, error: '网络不可用' });
    const container = await renderPage();

    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      buttonByText(container, '检查更新').click();
    });
    await settle();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('网络不可用');
    // 状态仍为 idle，可再次点击检查更新
    expect(buttonByText(container, '检查更新').disabled).toBe(false);
  });

  it('检查进行中提示单字符省略号并禁用按钮', async () => {
    let resolveCheck: ((value: unknown) => void) | null = null;
    electronAPI.checkForUpdates.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCheck = resolve; }),
    );
    const container = await renderPage();

    await act(async () => {
      buttonByText(container, '检查更新').click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('正在检查更新…');
    expect(container.textContent).not.toContain('正在检查更新...');
    const checkingButton = buttonByText(container, '检查中…');
    expect(checkingButton.disabled).toBe(true);

    await act(async () => {
      resolveCheck?.({ success: true, status: { state: 'not-available' } });
    });
    await settle();
    expect(container.textContent).toContain('已是最新版本');
  });

  it('外部链接按钮为 type="button"，装饰图标 aria-hidden', async () => {
    const container = await renderPage();
    const github = buttonByText(container, '开源仓库');
    expect(github.getAttribute('type')).toBe('button');
    const external = buttonByText(container, '更新日志');
    expect(external.getAttribute('type')).toBe('button');
    const icons = Array.from(github.querySelectorAll('svg'));
    expect(icons.length).toBeGreaterThan(0);
    expect(icons.every((icon) => icon.getAttribute('aria-hidden') === 'true')).toBe(true);
  });
});
