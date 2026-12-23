// @vitest-environment happy-dom
/**
 * 自托管证书区块（Desktop renderer）状态播报测试。
 *
 * 覆盖：
 * - 导入成功以 role="status" 播报；
 * - 导入失败与 TLS 校验失败以 role="alert" 播报；
 * - 按钮内装饰图标 aria-hidden。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CertificateTrustSection } from '../src/renderer/settings/CertificateTrustSection';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TRUST_INFO = {
  systemStoreMerged: true,
  systemStoreError: null,
  systemStoreCount: 3,
  defaultCount: 2,
  extraCertPath: null,
  extraCert: null,
  extraCertCount: 0,
  extraCertError: null,
  fromEnvironment: false,
  caApiAvailable: true,
  extraCertExpired: false,
};

describe('CertificateTrustSection', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let electronAPI: {
    getTrustInfo: ReturnType<typeof vi.fn>;
    importTrustCert: ReturnType<typeof vi.fn>;
    clearTrustCert: ReturnType<typeof vi.fn>;
    refreshTrust: ReturnType<typeof vi.fn>;
    verifyRelayTls: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    electronAPI = {
      getTrustInfo: vi.fn().mockResolvedValue(TRUST_INFO),
      importTrustCert: vi.fn().mockResolvedValue({ success: true, trust: TRUST_INFO }),
      clearTrustCert: vi.fn().mockResolvedValue({ success: true, trust: TRUST_INFO }),
      refreshTrust: vi.fn().mockResolvedValue({ trust: TRUST_INFO }),
      verifyRelayTls: vi.fn().mockResolvedValue({ ok: true, target: 'https://relay.example.com' }),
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

  async function renderSection(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<CertificateTrustSection relayApiUrl="https://relay.example.com" />);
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

  it('导入成功以 status 播报，失败以 alert 播报', async () => {
    const container = await renderSection();
    expect(container.textContent).toContain('生效根证书 2 张');

    await act(async () => {
      buttonByText(container, '导入根证书').click();
    });
    await settle();
    expect(container.querySelector('p[role="status"]')?.textContent)
      .toContain('证书已导入，Relay 已按新证书重新连接');

    electronAPI.importTrustCert.mockResolvedValueOnce({ success: false, error: '证书格式无效' });
    await act(async () => {
      buttonByText(container, '导入根证书').click();
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('证书格式无效');
  });

  it('TLS 校验失败以 alert 播报，按钮图标为装饰性内容', async () => {
    electronAPI.verifyRelayTls.mockResolvedValueOnce({
      ok: false,
      error: '证书不受信任',
      target: 'https://relay.example.com',
    });
    const container = await renderSection();

    const importButton = buttonByText(container, '导入根证书');
    expect(importButton.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    const verifyButton = buttonByText(container, '验证当前 Relay');
    await act(async () => {
      verifyButton.click();
    });
    await settle();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('证书不受信任');
    const visibleIcons = Array.from(container.querySelectorAll('button svg'))
      .filter((svg) => svg.getAttribute('aria-hidden') !== 'true');
    expect(visibleIcons).toHaveLength(0);
  });
});
