// @vitest-environment happy-dom
/**
 * 本地 Relay 设置页（Desktop renderer）可访问性测试。
 *
 * 覆盖：
 * - 启动失败原因以 role="alert" 播报；
 * - 日志折叠按钮 aria-expanded / aria-controls 与展开内容；
 * - 装饰图标 aria-hidden，复制诊断结果通过 aria-live 播报。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LocalRelaySettings, type LocalRelaySettingsProps } from '../src/renderer/settings/LocalRelaySettings';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('LocalRelaySettings', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let copyDiagnostics: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    copyDiagnostics = vi.fn().mockResolvedValue({ success: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = { copyDiagnostics };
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

  async function renderPage(overrides: Partial<LocalRelaySettingsProps> = {}): Promise<HTMLDivElement> {
    const props: LocalRelaySettingsProps = {
      status: 'error',
      available: true,
      port: 3002,
      autoStart: false,
      error: '端口被占用',
      logs: ['line-1', 'line-2'],
      logRef: null,
      loading: false,
      onPortChange: vi.fn(),
      onPortSave: vi.fn(),
      onAutoStart: vi.fn(),
      onStart: vi.fn(),
      onStop: vi.fn(),
      ...overrides,
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<LocalRelaySettings {...props} />);
    });
    return host;
  }

  it('错误状态以 alert 播报，启动按钮图标为装饰', async () => {
    const onStart = vi.fn();
    const container = await renderPage({ onStart });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('端口被占用');
    const startButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === '启动')!;
    expect(startButton.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    await act(async () => {
      startButton.click();
    });
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('运行日志折叠按钮带 aria-expanded 与 aria-controls', async () => {
    const container = await renderPage({ status: 'running', error: '' });
    const toggle = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('运行日志'))!;
    expect(toggle.getAttribute('type')).toBe('button');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBeNull();
    expect(container.textContent).not.toContain('line-1');

    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBe('local-relay-logs');
    expect(container.querySelector('#local-relay-logs')?.textContent).toContain('line-1');
  });

  it('复制诊断结果通过按钮文字与 aria-live 反馈', async () => {
    const container = await renderPage();
    const copyButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === '复制诊断信息')!;
    expect(copyButton.getAttribute('aria-live')).toBe('polite');
    await act(async () => {
      copyButton.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(copyDiagnostics).toHaveBeenCalledTimes(1);
    expect(copyButton.textContent?.trim()).toBe('已复制');
  });
});
