// @vitest-environment happy-dom
/**
 * 设置页内联配置校验与危险操作确认测试。
 *
 * 覆盖指南 F Inline Configuration Validation 与 G Destructive Action Guardrails：
 * - Relay URL / API URL / 端口 / 目录路径规则；
 * - 非法草稿禁用保存按钮并在字段下方展示原因；
 * - 移除根证书需二次确认，取消时不调用 clearTrustCert；
 * - 本地 Relay 非法端口不落盘，回退原端口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import SettingsShell from '../src/renderer/settings/SettingsShell';
import { LocalRelaySettings } from '../src/renderer/settings/LocalRelaySettings';
import { CertificateTrustSection } from '../src/renderer/settings/CertificateTrustSection';
import {
  validateAbsoluteDirectoryPath,
  validateRelayPort,
  validateRelayUrlForMode,
  validateRelayApiForMode,
  validateHttpUrl,
  validateWsUrl,
} from '../src/renderer/settings/validation';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Desktop 设置内联校验与危险操作防护', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      getSettings: vi.fn().mockResolvedValue({
        relayUrl: 'wss://relay.example.com/ws',
        relayApiUrl: 'https://relay.example.com/api/v1',
        autoStart: false,
        minimizeToTray: true,
        theme: 'dark',
        connectionMode: 'custom',
        transferPolicy: 'relay-only',
        cloudAvailable: false,
      }),
      saveSettings: vi.fn().mockResolvedValue({ success: true }),
      getUploadPaths: vi.fn().mockResolvedValue({
        success: true,
        data: {
          paths: { images: '/home/u/img', videos: '/home/u/vid', documents: '/home/u/doc', archives: '/home/u/arc', markdown: '/home/u/md' },
          defaults: { images: '/home/u/img', videos: '/home/u/vid', documents: '/home/u/doc', archives: '/home/u/arc', markdown: '/home/u/md' },
        },
      }),
      setUploadPaths: vi.fn().mockResolvedValue({ success: true }),
      getSystemInfo: vi.fn().mockResolvedValue({ platform: 'linux' }),
      localRelayGetState: vi.fn().mockResolvedValue({ status: 'stopped', port: 3002, available: true, logs: [] }),
      localRelayGetConfig: vi.fn().mockResolvedValue({ port: 3002, autoStart: false }),
      localRelaySetConfig: vi.fn().mockResolvedValue(undefined),
      onLocalRelayStatus: vi.fn(() => () => {}),
      onLocalRelayLog: vi.fn(() => () => {}),
      getTrustInfo: vi.fn().mockResolvedValue({
        systemStoreMerged: true, systemStoreError: null, systemStoreCount: 0, defaultCount: 100,
        extraCertPath: '/tmp/ca.pem', extraCert: null, extraCertCount: 1, extraCertError: null,
        fromEnvironment: false, caApiAvailable: true, extraCertExpired: false,
      }),
      clearTrustCert: vi.fn().mockResolvedValue({ success: true, trust: null }),
      verifyRelayTls: vi.fn(),
    };
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    host?.remove();
    host = null;
    document.body.innerHTML = '';
  });

  async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(ui); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    return host;
  }

  async function setInput(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('URL、端口与绝对路径校验规则', () => {
    expect(validateWsUrl('wss://example.com/ws').valid).toBe(true);
    expect(validateWsUrl('http://example.com/ws').valid).toBe(false);
    expect(validateWsUrl('wss://user:pw@example.com/ws').error).toContain('凭据');
    expect(validateHttpUrl('ftp://example.com').valid).toBe(false);
    expect(validateRelayUrlForMode('ws://192.168.1.5:3002/ws', 'local').error).toContain('本机模式');
    expect(validateRelayUrlForMode('ws://127.0.0.1:3002/ws', 'local').valid).toBe(true);
    expect(validateRelayPort(3002).valid).toBe(true);
    expect(validateRelayPort(80).valid).toBe(false);
    expect(validateRelayPort(70000).valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('relative/dir').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('D:\\data').valid).toBe(true);
    expect(validateAbsoluteDirectoryPath('/home/user/files').valid).toBe(true);
    expect(validateAbsoluteDirectoryPath('C:\\Windows\\System32').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('').valid).toBe(true); // 空值回落默认路径

    // 与主进程 isLoopbackHostname 同口径：127.* 中只有 127.0.0.1 算本机回环
    expect(validateRelayUrlForMode('ws://127.0.0.2:3002/ws', 'local').valid).toBe(false);
    expect(validateRelayApiForMode('http://127.0.0.2:3002/api/v1', 'local').valid).toBe(false);
    expect(validateRelayUrlForMode('ws://localhost:3002/ws', 'local').valid).toBe(true);
    expect(validateRelayUrlForMode('ws://[::1]:3002/ws', 'local').valid).toBe(true);

    // 系统目录黑名单与主进程一致，POSIX 路径不再因分隔符归一失效
    expect(validateAbsoluteDirectoryPath('/etc').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('/etc/ssh').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('/usr/local').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('/bin/sh').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('/var/log', true, 'darwin').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('/private/tmp', true, 'darwin').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('/root/data', true, 'linux').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('/dev/shm', true, 'linux').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('C:\\ProgramData\\app').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('C:\\Program Files (x86)\\app').valid).toBe(false);
    expect(validateAbsoluteDirectoryPath('/private/tmp', true, 'linux').valid).toBe(true);
  });

  it('非法 Relay URL 草稿内联报错并禁用保存，改回合法后可保存', async () => {
    const container = await mount(<SettingsShell />);
    await act(async () => {
      (Array.from(container.querySelectorAll('nav button')).find((b) => b.textContent?.trim() === '连接') as HTMLElement).click();
    });
    const input = container.querySelector<HTMLInputElement>('#relay-url')!;
    await setInput(input, 'not-a-url');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('#relay-url-error')?.textContent).toContain('地址格式不正确');
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存')!;
    expect(saveBtn.disabled).toBe(true);

    await setInput(input, 'wss://relay2.example.com/ws');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect((Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存') as HTMLButtonElement).disabled).toBe(false);
  });

  it('传输策略非 auto 时不展示 P2P 恐吓警告，本地中继状态用词区分「运行中」', async () => {
    const container = await mount(<SettingsShell />);
    await act(async () => {
      (Array.from(container.querySelectorAll('nav button')).find((b) => b.textContent?.trim() === '连接') as HTMLElement).click();
    });
    expect(container.textContent).not.toContain('若不想暴露，选择');
    expect(container.textContent).toContain('不会向对端暴露本机直连 IP');
    expect(container.textContent).toContain('未运行');
  });

  it('本地 Relay 非法端口不落盘，显示错误并保留原端口', async () => {
    const onPortSave = vi.fn();
    const onPortChange = vi.fn();
    const container = await mount(
      <LocalRelaySettings
        status="running" available port={3002} autoStart={false} error="" logs={[]}
        logRef={null} loading={false} onPortChange={onPortChange} onPortSave={onPortSave}
        onAutoStart={vi.fn()} onStart={vi.fn()} onStop={vi.fn()}
      />,
    );
    const input = container.querySelector<HTMLInputElement>('#local-relay-port')!;
    await setInput(input, '99');
    expect(onPortChange).not.toHaveBeenCalledWith(99);
    await act(async () => { input.focus(); input.blur(); });
    expect(onPortSave).not.toHaveBeenCalled();
    expect(container.textContent).toContain('已保留原端口 3002');

    await setInput(input, '3100');
    await act(async () => { input.focus(); input.blur(); });
    expect(onPortChange).toHaveBeenCalledWith(3100);
    expect(onPortSave).toHaveBeenCalledTimes(1);
  });

  it('移除根证书必须确认，取消时不调用 clearTrustCert', async () => {
    const api = (window as unknown as { electronAPI: any }).electronAPI;
    const container = await mount(<CertificateTrustSection relayApiUrl="https://relay.example.com/api/v1" />);
    const removeBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '移除')!;
    await act(async () => { removeBtn.click(); });
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('移除后桌面端将立即');
    expect(api.clearTrustCert).not.toHaveBeenCalled();

    const cancel = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) => b.textContent?.trim() === '取消')!;
    await act(async () => { (cancel as HTMLButtonElement).click(); });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(api.clearTrustCert).not.toHaveBeenCalled();

    // 再次打开并确认
    await act(async () => { removeBtn.click(); });
    const confirm = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) => b.textContent?.trim() === '移除并重新连接')!;
    await act(async () => { (confirm as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(api.clearTrustCert).toHaveBeenCalledTimes(1);
  });
});
