// @vitest-environment happy-dom
/**
 * Desktop 设置保存模型测试（RB-UX-017）。
 *
 * 覆盖验收判据：
 * - 即时生效分区明确标注「立即生效并自动保存」，显式保存分区标注需点击保存；
 * - 即时保存失败时回滚到原值并显示原因，可重试；
 * - 显式保存的草稿 dirty、丢弃、保存失败保留草稿与原因、保存成功清除 dirty；
 * - 本地 Relay 位于「高级」低频分区。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import SettingsShell from '../src/renderer/settings/SettingsShell';
import type { SettingsData, UploadPaths } from '../src/renderer/settings/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_SETTINGS: SettingsData = {
  relayUrl: 'ws://127.0.0.1:3002/ws',
  relayApiUrl: 'http://127.0.0.1:3002/api/v1',
  autoStart: false,
  minimizeToTray: true,
  theme: 'dark',
  connectionMode: 'custom',
  transferPolicy: 'auto',
  cloudAvailable: false,
};

const BASE_PATHS: UploadPaths = {
  images: 'D:\\RemoteBridge\\images',
  videos: 'D:\\RemoteBridge\\videos',
  documents: 'D:\\RemoteBridge\\documents',
  archives: 'D:\\RemoteBridge\\archives',
  markdown: 'D:\\RemoteBridge\\markdown',
};

describe('Desktop 设置保存模型', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  const electronAPI = {
    getSettings: vi.fn(),
    saveSettings: vi.fn(),
    getUploadPaths: vi.fn(),
    setUploadPaths: vi.fn(),
    getSystemInfo: vi.fn(),
    selectDirectory: vi.fn(),
    openPath: vi.fn(),
    localRelayGetState: vi.fn(),
    localRelayGetConfig: vi.fn(),
    localRelaySetConfig: vi.fn(),
    onLocalRelayStatus: vi.fn(),
    onLocalRelayLog: vi.fn(),
    removeAllListeners: vi.fn(),
    openExternal: vi.fn(),
    getTrustInfo: vi.fn(),
    verifyRelayTls: vi.fn(),
  };

  beforeEach(() => {
    electronAPI.getSettings.mockResolvedValue({ ...BASE_SETTINGS });
    electronAPI.saveSettings.mockResolvedValue({ success: true });
    electronAPI.getUploadPaths.mockResolvedValue({
      success: true,
      data: { paths: { ...BASE_PATHS }, defaults: { ...BASE_PATHS } },
    });
    electronAPI.setUploadPaths.mockResolvedValue({ success: true });
    electronAPI.getSystemInfo.mockResolvedValue({
      appVersion: '2.2.0',
      electronVersion: '45.0.0',
      nodeVersion: '24.0.0',
      chromeVersion: '140.0.0',
      osVersion: 'Windows 11',
      platform: 'win32',
      arch: 'x64',
      hostname: 'DESKTOP-TEST',
    });
    electronAPI.selectDirectory.mockResolvedValue(null);
    electronAPI.openPath.mockResolvedValue(undefined);
    electronAPI.localRelayGetState.mockResolvedValue({ status: 'stopped', port: 3002, pid: null, error: '', logs: [], available: false });
    electronAPI.localRelayGetConfig.mockResolvedValue({ port: 3002, autoStart: false });
    electronAPI.localRelaySetConfig.mockResolvedValue(undefined);
    electronAPI.onLocalRelayStatus.mockReturnValue(undefined);
    electronAPI.onLocalRelayLog.mockReturnValue(undefined);
    electronAPI.removeAllListeners.mockReturnValue(undefined);
    electronAPI.getTrustInfo.mockResolvedValue({
      systemStoreMerged: false,
      systemStoreError: null,
      systemStoreCount: 0,
      defaultCount: 0,
      extraCertPath: null,
      extraCert: null,
      extraCertCount: 0,
      extraCertError: null,
      fromEnvironment: false,
      caApiAvailable: true,
      extraCertExpired: false,
    });
    electronAPI.verifyRelayTls.mockResolvedValue({ ok: true, target: 'http://127.0.0.1:3002' });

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
    document.documentElement.classList.remove('light', 'theme-switching');
  });

  async function settle(rounds = 5): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function renderSettings(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<SettingsShell />);
    });
    await settle();
    return host;
  }

  async function click(el: HTMLElement): Promise<void> {
    await act(async () => {
      el.click();
    });
    await settle();
  }

  async function openSection(container: HTMLElement, label: string): Promise<void> {
    const nav = container.querySelector('aside[aria-label="设置导航"]');
    if (!nav) throw new Error('settings nav missing');
    const item = Array.from(nav.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === label);
    if (!item) throw new Error(`settings nav item missing: ${label}`);
    await click(item);
  }

  function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === text);
    if (!button) throw new Error(`button not found: ${text}`);
    return button;
  }

  async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle(2);
  }

  it('即时分区与显式分区各自标注保存方式，本地 Relay 位于高级低频分区', async () => {
    const container = await renderSettings();

    // 通用（默认分区）为即时生效
    expect(container.textContent).toContain('修改后立即生效并自动保存');
    expect(container.textContent).not.toContain('修改后需点击底部「保存」才会生效');

    // 高级分组位于侧栏末尾，包含本地 Relay
    const nav = container.querySelector('aside[aria-label="设置导航"]') as HTMLElement;
    expect(nav.textContent).toContain('高级');
    expect(nav.textContent).toContain('本地 Relay');

    await openSection(container, '外观');
    expect(container.textContent).toContain('修改后立即生效并自动保存');

    await openSection(container, '连接');
    expect(container.textContent).toContain('修改后需点击底部「保存」才会生效');

    await openSection(container, '文件处理');
    expect(container.textContent).toContain('修改后需点击「保存路径」才会生效');
  });

  it('即时设置保存失败时回滚并提示原因，重试成功后生效', async () => {
    const container = await renderSettings();
    const switchEl = () => container.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    const switches = container.querySelectorAll<HTMLButtonElement>('button[role="switch"]');
    expect(switches[0].getAttribute('aria-label')).toBe('开机自启');
    expect(switches[1].getAttribute('aria-label')).toBe('最小化到托盘');
    expect(switchEl().getAttribute('aria-checked')).toBe('false');

    electronAPI.saveSettings.mockResolvedValueOnce({ success: false, error: '写入失败' });
    await click(switchEl());

    expect(electronAPI.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      autoStart: true,
      relayUrl: BASE_SETTINGS.relayUrl,
      theme: 'dark',
    }));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('开机自启保存失败，已恢复原设置：写入失败');
    expect(switchEl().getAttribute('aria-checked')).toBe('false');
    expect(buttonByText(container, '重试')).toBeTruthy();

    // 重试成功：保留新值并给出已保存反馈
    electronAPI.saveSettings.mockResolvedValueOnce({ success: true });
    await click(buttonByText(container, '重试'));
    expect(electronAPI.saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ autoStart: true }));
    expect(switchEl().getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('开机自启已保存并立即生效');
  });

  it('主题即时保存失败时回滚主题类，重试成功后再应用亮色', async () => {
    const container = await renderSettings();
    await openSection(container, '外观');

    const radio = (label: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
      .find((b) => b.textContent?.trim() === label)!;
    expect(radio('暗色').getAttribute('aria-checked')).toBe('true');

    electronAPI.saveSettings.mockResolvedValueOnce({ success: false, error: '配置只读' });
    await click(radio('亮色'));

    expect(document.documentElement.classList.contains('light')).toBe(false);
    expect(radio('暗色').getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('主题保存失败，已恢复原设置：配置只读');

    electronAPI.saveSettings.mockResolvedValueOnce({ success: true });
    await click(buttonByText(container, '重试'));
    expect(document.documentElement.classList.contains('light')).toBe(true);
    expect(radio('亮色').getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('主题已保存并立即生效');
  });

  it('连接设置为显式保存：dirty 出现 footer，丢弃恢复，失败保留草稿，成功清除 dirty', async () => {
    const container = await renderSettings();
    await openSection(container, '连接');

    const relayInput = () => container.querySelector<HTMLInputElement>('#relay-url')!;
    expect(relayInput().value).toBe(BASE_SETTINGS.relayUrl);
    expect(container.textContent).not.toContain('有未保存的更改');
    expect(container.textContent).not.toContain('丢弃');

    await setInputValue(relayInput(), 'wss://relay.example.com/ws');
    expect(container.textContent).toContain('有未保存的更改');
    expect(buttonByText(container, '丢弃')).toBeTruthy();
    expect(buttonByText(container, '保存')).toBeTruthy();

    // 丢弃草稿：恢复原值并隐藏 footer
    await click(buttonByText(container, '丢弃'));
    expect(relayInput().value).toBe(BASE_SETTINGS.relayUrl);
    expect(container.textContent).not.toContain('有未保存的更改');
    expect(container.textContent).not.toContain('丢弃');

    // 保存失败：草稿保留、footer 保持、显示原因
    await setInputValue(relayInput(), 'wss://relay.example.com/ws');
    electronAPI.saveSettings.mockResolvedValueOnce({ success: false, error: '连接配置无效' });
    await click(buttonByText(container, '保存'));
    expect(electronAPI.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      relayUrl: 'wss://relay.example.com/ws',
      connectionMode: BASE_SETTINGS.connectionMode,
      transferPolicy: BASE_SETTINGS.transferPolicy,
    }));
    expect(relayInput().value).toBe('wss://relay.example.com/ws');
    // footer 仍然停留（可继续丢弃或重试），并直接显示失败原因与草稿保留说明
    expect(buttonByText(container, '丢弃')).toBeTruthy();
    expect(container.querySelector('[role="alert"]')?.textContent)
      .toContain('保存失败，修改仍保留在草稿中：连接配置无效');

    // 保存成功：清除 dirty，显示成功反馈（含重连结果）
    electronAPI.saveSettings.mockResolvedValueOnce({ success: true, reconnected: true });
    await click(buttonByText(container, '保存'));
    expect(relayInput().value).toBe('wss://relay.example.com/ws');
    expect(container.textContent).not.toContain('有未保存的更改');
    const statusTexts = Array.from(container.querySelectorAll('[role="status"]'))
      .map((el) => el.textContent?.trim());
    expect(statusTexts).toContain('已保存并重新连接 Relay');
  });

  it('接收路径为显式保存：无改动不可保存，失败保留草稿并显示原因，成功清除 dirty', async () => {
    const container = await renderSettings();
    await openSection(container, '文件处理');

    const imagesInput = () => container.querySelector<HTMLInputElement>('#upload-path-images')!;
    const saveButton = () => buttonByText(container, '保存路径');
    expect(saveButton().disabled).toBe(true);
    expect(container.textContent).not.toContain('有未保存的更改');

    await setInputValue(imagesInput(), 'E:\\Uploads\\images');
    expect(saveButton().disabled).toBe(false);
    expect(container.textContent).toContain('有未保存的更改');

    electronAPI.setUploadPaths.mockResolvedValueOnce({ success: false, error: '目录不可写' });
    await click(saveButton());
    expect(imagesInput().value).toBe('E:\\Uploads\\images');
    expect(container.querySelector('[role="alert"]')?.textContent)
      .toContain('保存失败，修改仍保留在草稿中：目录不可写');
    expect(saveButton().disabled).toBe(false);

    electronAPI.setUploadPaths.mockResolvedValueOnce({ success: true });
    await click(saveButton());
    expect(imagesInput().value).toBe('E:\\Uploads\\images');
    expect(container.querySelector('[role="status"]')?.textContent).toBe('已保存');
    expect(saveButton().disabled).toBe(true);
    expect(container.textContent).not.toContain('有未保存的更改');
  });
});
