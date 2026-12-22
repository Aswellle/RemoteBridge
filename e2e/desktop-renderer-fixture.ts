import { expect, type Page } from '@playwright/test';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { UpdateStatus } from '../apps/desktop/src/preload/index';

/**
 * Desktop renderer 浏览器夹具（RB-UX-023）。
 *
 * 加载 `pnpm --filter @remotebridge/desktop build` 产出的真实 renderer 构建，
 * 用 `page.route` 通过虚拟源提供静态资源，并在页面脚本执行前注入 mock
 * `window.electronAPI`。页面 DOM、CSS 与键盘交互在真实 Chromium 中运行，
 * 因此 axe 能校验渲染后的对比度；但 IPC 全部由 mock 提供，**不能**代替
 * 真实 Electron 主进程/Preload 的联调验收（真实 IPC 由 desktop vitest 与
 * 实机联调覆盖）。
 */

export const DESKTOP_RENDERER_ORIGIN = 'http://desktop-renderer.test';
const RENDERER_DIR = path.resolve(process.cwd(), 'apps/desktop/dist/renderer');

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export interface DesktopRendererFixtureOptions {
  firstLaunch?: boolean;
  connected?: boolean;
  updateStatus?: UpdateStatus;
}

function makeFixture(options: DesktopRendererFixtureOptions) {
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const clientA = 'client-a1b2c3d4e5f6';
  const clientB = 'client-b6c7d8e9f0a1';
  const clientC = 'client-c0d1e2f3a4b5';

  return {
    firstLaunch: options.firstLaunch ?? false,
    connected: options.connected ?? true,
    updateStatus: options.updateStatus ?? { state: 'idle' },
    sysInfo: {
      hostname: 'DESKTOP-TEST',
      platform: 'win32',
      arch: 'x64',
      release: '10.0.22631',
      osVersion: 'Windows 11',
      uptime: 3600,
      userInfo: 'tester',
      appVersion: '3.0.0',
      electronVersion: '45.0.0',
      nodeVersion: '24.0.0',
      chromeVersion: '140.0.0',
    },
    clients: [
      {
        clientId: clientA,
        sessionId: 'session-a',
        label: '办公室电脑',
        lastSeenAt: nowSec - 30,
        online: true,
        isTrusted: true,
        version: '1.0.1',
      },
      {
        clientId: clientB,
        sessionId: 'session-b',
        label: null,
        lastSeenAt: nowSec - 90,
        online: true,
        isTrusted: false,
        version: '1.0.1',
      },
      {
        clientId: clientC,
        sessionId: null,
        label: '离线设备',
        lastSeenAt: nowSec - 7200,
        online: false,
        isTrusted: true,
      },
    ],
    directories: [
      {
        id: 1,
        path: 'D:\\Shared\\docs',
        label: '团队文档',
        permission: 'download',
        recursive: true,
        is_active: 1,
      },
      {
        id: 2,
        path: 'D:\\Shared\\Media',
        label: '',
        permission: 'readonly',
        recursive: false,
        is_active: 1,
      },
    ],
    accessLogs: [
      {
        id: 1,
        client_id: clientA,
        action: 'DOWNLOAD',
        path: 'D:\\Shared\\docs\\report.pdf',
        status: 'OK',
        created_at: nowSec - 600,
      },
      {
        id: 2,
        client_id: clientA,
        action: 'LIST_DIR',
        path: 'D:\\Shared',
        status: 'OK',
        created_at: nowSec - 1200,
      },
      {
        id: 3,
        client_id: clientB,
        action: 'PREVIEW',
        path: 'D:\\Shared\\Media\\clip.mp4',
        status: 'BLOCKED',
        created_at: nowSec - 3600,
      },
    ],
    securityLogs: {
      logs: [
        {
          id: 'sec-1',
          hostId: 'host-e2e-0001',
          clientId: clientA,
          eventType: 'SESSION_CREATED',
          detail: JSON.stringify({ clientLabel: '办公室电脑' }),
          ipAddress: '203.0.113.10',
          createdAt: nowSec - 180,
        },
        {
          id: 'sec-2',
          hostId: 'host-e2e-0001',
          clientId: clientA,
          eventType: 'ACCESS_DOWNLOAD',
          detail: JSON.stringify({ path: 'D:\\Shared\\docs\\report.pdf' }),
          ipAddress: '203.0.113.10',
          createdAt: nowSec - 300,
        },
        {
          id: 'sec-3',
          hostId: 'host-e2e-0001',
          clientId: null,
          eventType: 'BLOCKED_PATH',
          detail: JSON.stringify({ path: 'C:\\Windows\\System32', reason: 'system dir' }),
          ipAddress: '198.51.100.7',
          createdAt: nowSec - 900,
        },
      ],
      total: 3,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    },
    messageHistory: [
      {
        id: 'msg-2',
        session_id: clientA,
        direction: 'host_to_client',
        content: '已收到，稍后查看。',
        type: 'text',
        created_at: now - 60_000,
        sender_id: clientA,
        sender_label: '办公室电脑',
      },
      {
        id: 'msg-1',
        session_id: clientA,
        direction: 'client_to_host',
        content: '你好，请帮我确认文件。',
        type: 'text',
        created_at: now - 120_000,
        sender_id: clientA,
        sender_label: '办公室电脑',
      },
      {
        id: 'msg-3',
        session_id: clientA,
        direction: 'host_to_client',
        content: '季度报告.pdf',
        type: 'file',
        created_at: now - 30_000,
        sender_id: clientA,
        sender_label: '办公室电脑',
      },
    ],
    settings: {
      relayUrl: 'ws://127.0.0.1:3002/ws',
      relayApiUrl: 'http://127.0.0.1:3002/api/v1',
      autoStart: false,
      minimizeToTray: true,
      theme: 'dark',
      connectionMode: 'local',
      transferPolicy: 'legacy-ws',
      cloudAvailable: false,
      webOrigin: 'https://bridge.example.test',
    },
    uploadPaths: {
      images: 'D:\\RemoteBridge\\images',
      videos: 'D:\\RemoteBridge\\videos',
      documents: 'D:\\RemoteBridge\\documents',
      archives: 'D:\\RemoteBridge\\archives',
      markdown: 'D:\\RemoteBridge\\markdown',
    },
    uploadPathDefaults: {
      images: 'D:\\RemoteBridge\\images',
      videos: 'D:\\RemoteBridge\\videos',
      documents: 'D:\\RemoteBridge\\documents',
      archives: 'D:\\RemoteBridge\\archives',
      markdown: 'D:\\RemoteBridge\\markdown',
    },
    trustInfo: {
      systemStoreMerged: true,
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
    },
    localRelayState: {
      status: 'stopped',
      port: 3002,
      pid: null,
      error: '',
      logs: ['[local-relay] 尚未启动'],
      available: true,
    },
    localRelayConfig: { port: 3002, autoStart: false },
  };
}

export type DesktopRendererFixture = ReturnType<typeof makeFixture>;

async function serveRendererAssets(page: Page): Promise<void> {
  await page.route(`${DESKTOP_RENDERER_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    let relative = decodeURIComponent(url.pathname);
    if (!relative || relative === '/') relative = '/index.html';
    const target = path.resolve(RENDERER_DIR, `.${relative}`);
    const insideRenderer = target === RENDERER_DIR || target.startsWith(`${RENDERER_DIR}${path.sep}`);
    if (!insideRenderer) {
      await route.fulfill({ status: 403, body: '' });
      return;
    }
    try {
      const body = await readFile(target);
      const contentType = CONTENT_TYPES[path.extname(target).toLowerCase()] ?? 'application/octet-stream';
      await route.fulfill({
        status: 200,
        headers: { 'content-type': contentType, 'cache-control': 'no-store' },
        body,
      });
    } catch {
      await route.fulfill({ status: 404, body: '' });
    }
  });
}

async function installElectronApiMock(
  page: Page,
  fixture: DesktopRendererFixture,
): Promise<void> {
  await page.addInitScript((data) => {
    const clone = <T,>(value: T): T =>
      value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const subscribe = (channel: string) => (callback: (payload: unknown) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(callback);
      listeners.set(channel, set);
      return () => {
        set.delete(callback);
      };
    };

    const api = {
      getSystemInfo: async () => clone(data.sysInfo),
      copyDiagnostics: async () => ({ success: true, summary: '诊断摘要已复制' }),
      getAppIcon: async () => '',
      selectDirectory: async () => null,
      addDirectory: async () => ({ success: true }),
      removeDirectory: async () => ({ success: true }),
      listDirectories: async () => clone(data.directories),
      updatePermission: async () => ({ success: true }),
      saveAlias: async () => ({ success: true }),
      clearAllDirectories: async () => ({ success: true }),
      isFirstLaunch: async () => data.firstLaunch,
      markFirstLaunchDone: async () => undefined,
      registerHost: async () => ({ success: true }),
      disconnectRelay: async () => ({ success: true }),
      getRelayStatus: async () => ({ connected: data.connected }),
      generatePin: async () => ({
        success: true,
        data: { pin: 'ABCD2345', expiresAt: Math.floor(Date.now() / 1000) + 300 },
      }),
      listClients: async () => clone(data.clients),
      revokeClient: async () => ({ success: true }),
      trustClient: async () => ({ success: true }),
      getAccessLogs: async () => clone(data.accessLogs),
      getSecurityLogs: async () => ({ success: true, data: clone(data.securityLogs) }),
      getMessageHistory: async () => clone(data.messageHistory),
      sendMessage: async () => ({ success: true }),
      getSettings: async () => clone(data.settings),
      saveSettings: async (next: Record<string, unknown>) => {
        Object.assign(data.settings, next);
        return { success: true };
      },
      getRelayLatency: async () => 12,
      getRelayServerInfo: async () => ({
        reachable: true,
        version: '1.1.0',
        instanceId: 'e2e-instance',
      }),
      getUploadPaths: async () => ({
        success: true,
        data: {
          paths: clone(data.uploadPaths),
          defaults: clone(data.uploadPathDefaults),
        },
      }),
      setUploadPaths: async (paths: Record<string, string>) => {
        Object.assign(data.uploadPaths, paths);
        return { success: true };
      },
      getTrustInfo: async () => clone(data.trustInfo),
      importTrustCert: async () => ({ success: false, canceled: true, trust: clone(data.trustInfo) }),
      clearTrustCert: async () => ({ success: true, trust: clone(data.trustInfo) }),
      refreshTrust: async () => ({ success: true, trust: clone(data.trustInfo) }),
      verifyRelayTls: async () => ({ ok: true, target: 'http://127.0.0.1:3002/api/v1' }),
      localRelayStart: async () => ({ success: true }),
      localRelayStop: async () => undefined,
      localRelayGetState: async () => clone(data.localRelayState),
      localRelayGetConfig: async () => clone(data.localRelayConfig),
      localRelaySetConfig: async () => undefined,
      getUpdateStatus: async () => clone(data.updateStatus),
      checkForUpdates: async () => ({ success: true, status: { state: 'not-available' } }),
      downloadUpdate: async () => ({ success: true }),
      installUpdate: async () => undefined,
      onUpdateStatus: subscribe('event:update-status'),
      openExternal: async () => ({ success: true }),
      openPath: async () => ({ success: true }),
      onConnectionStatus: subscribe('event:connection-status'),
      onClientJoined: subscribe('event:client-joined'),
      onClientLeft: subscribe('event:client-left'),
      onNewMessage: subscribe('event:new-message'),
      onSessionRevoked: subscribe('event:session-revoked'),
      onFileReceived: subscribe('event:file-received'),
      onLocalRelayStatus: subscribe('event:local-relay-status'),
      onLocalRelayLog: subscribe('event:local-relay-log'),
      removeAllListeners: (channel: string) => {
        listeners.delete(channel);
      },
    };

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: api,
    });
  }, fixture);
}

export async function openDesktopRenderer(
  page: Page,
  options: DesktopRendererFixtureOptions = {},
): Promise<void> {
  try {
    await stat(path.join(RENDERER_DIR, 'index.html'));
  } catch {
    throw new Error(
      `找不到 desktop renderer 构建产物（${RENDERER_DIR}），请先执行 pnpm --filter @remotebridge/desktop build`,
    );
  }
  const fixture = makeFixture(options);
  // 关闭过渡动画：主题切换时 transition-colors 会让 axe 采样到过渡中的中间色
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installElectronApiMock(page, fixture);
  await serveRendererAssets(page);
  await page.goto(`${DESKTOP_RENDERER_ORIGIN}/index.html`);
  const nav = page.getByRole('navigation', { name: '主导航' });
  await expect(nav.getByRole('button', { name: '连接状态' })).toBeVisible({ timeout: 15_000 });
  // 等 App 的主题初始化（applyTheme 的两帧 rAF）与异步列表首拉完成
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

export async function collectAxeViolations(page: Page) {
  const axeSource = await readFile(
    path.join(process.cwd(), 'node_modules', 'axe-core', 'axe.min.js'),
    'utf8',
  );
  await page.addScriptTag({ content: axeSource });
  const result = await page.evaluate(async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const axe = (window as any).axe;
    return await axe.run(document, {
      resultTypes: ['violations'],
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    });
  });
  return (result.violations as Array<{
    id: string;
    impact: string | null;
    help: string;
    nodes: Array<{ target: unknown[]; html: string; failureSummary?: string }>;
  }>).filter((v) => v.impact === 'critical' || v.impact === 'serious');
}
