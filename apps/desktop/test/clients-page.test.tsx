// @vitest-environment happy-dom
/**
 * 客户端管理页（Desktop renderer）可访问性与日志展示测试。
 *
 * 覆盖：
 * - 信任操作失败时以 role="alert" 播报，并可关闭提示；
 * - 活动日志表格有可访问名称，截断的客户端 ID/路径可通过 title 查看全文；
 * - 日志状态枚举以中文展示（成功 / 已阻止）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ClientsPage from '../src/renderer/pages/Clients';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CLIENTS = [
  {
    clientId: 'client-1234567890abcdef',
    sessionId: 'session-1',
    label: '办公室电脑',
    lastSeenAt: 1700000000,
    online: true,
    isTrusted: true,
  },
];

const ACCESS_LOGS = [
  {
    id: 2,
    client_id: 'client-1234567890abcdef',
    action: 'DOWNLOAD',
    path: 'D:\\Shared\\docs\\一个非常长的文件名用于验证截断提示.pdf',
    status: 'OK',
    created_at: 1700000002,
  },
  {
    id: 1,
    client_id: 'client-abcdef1234567890',
    action: 'LIST_DIR',
    path: 'C:\\Windows\\System32',
    status: 'BLOCKED',
    created_at: 1700000001,
  },
];

describe('ClientsPage', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let electronAPI: {
    listClients: ReturnType<typeof vi.fn>;
    getAccessLogs: ReturnType<typeof vi.fn>;
    trustClient: ReturnType<typeof vi.fn>;
    revokeClient: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    electronAPI = {
      listClients: vi.fn().mockResolvedValue(CLIENTS),
      getAccessLogs: vi.fn().mockResolvedValue(ACCESS_LOGS),
      trustClient: vi.fn().mockResolvedValue({ success: true }),
      revokeClient: vi.fn().mockResolvedValue({ success: true }),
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

  async function settle(): Promise<void> {
    for (let i = 0; i < 4; i++) {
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
      root!.render(<ClientsPage />);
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

  it('信任失败时以 alert 播报错误，并可关闭提示', async () => {
    electronAPI.trustClient.mockResolvedValueOnce({ success: false, error: '信任写入失败' });
    const container = await renderPage();

    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      buttonByText(container, '取消标记').click();
    });
    await settle();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('信任写入失败');

    const close = container.querySelector<HTMLButtonElement>('button[aria-label="关闭错误提示"]');
    expect(close).toBeTruthy();
    expect(close?.getAttribute('type')).toBe('button');
    await act(async () => {
      close!.click();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('活动日志以中文展示状态，截断内容可通过 title 查看全文', async () => {
    const container = await renderPage();

    // 切到活动日志视图
    const logsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
      .find((b) => b.textContent?.includes('活动日志'));
    await act(async () => {
      logsTab!.click();
    });
    await settle();

    const table = container.querySelector('table[aria-label="活动日志"]');
    expect(table).toBeTruthy();
    const text = table?.textContent ?? '';
    expect(text).toContain('成功');
    expect(text).toContain('已阻止');
    expect(text).not.toContain('BLOCKED');

    const pathCell = Array.from(table!.querySelectorAll<HTMLTableCellElement>('td'))
      .find((td) => td.textContent?.includes('一个非常长的文件名'));
    expect(pathCell?.getAttribute('title')).toBe('D:\\Shared\\docs\\一个非常长的文件名用于验证截断提示.pdf');

    const clientCell = Array.from(table!.querySelectorAll<HTMLTableCellElement>('td'))
      .find((td) => td.textContent === 'client-12345');
    expect(clientCell?.getAttribute('title')).toBe('client-1234567890abcdef');
  });
});
