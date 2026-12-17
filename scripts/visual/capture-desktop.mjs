// 采集 Desktop（Electron renderer）视觉基线。
// 本机无法重建 Electron ABI 的 better-sqlite3，故不启动 Electron 主进程，
// 而是直接加载 electron-vite 构建出的 renderer，并注入只读的 electronAPI mock。
// 该方式只用于视觉对比：不覆盖 IPC、不进入任何真实业务流程。
//
// 用法：node scripts/visual/capture-desktop.mjs <输出目录>
import { chromium } from 'playwright';
import fs from 'fs/promises';
import http from 'http';
import path from 'path';

const ROOT = path.resolve('apps/desktop/dist/renderer');
const OUT = process.argv[2] || 'tests/visual-baseline/tailwind-v3/desktop';
const PORT = Number(process.env.DESKTOP_VISUAL_PORT || 3100);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

const mockData = {
  systemInfo: {
    hostname: 'DESKTOP-RB',
    platform: 'win32',
    arch: 'x64',
    release: '10.0.22631',
    osVersion: 'Windows 11',
    uptime: 123456,
    userInfo: 'remote',
    appVersion: '2.2.0',
    electronVersion: '45.5.0',
    nodeVersion: '24.22.3',
    chromeVersion: '156.0.0.0',
  },
  settings: {
    relayUrl: 'ws://127.0.0.1:3002/ws',
    relayApiUrl: 'http://127.0.0.1:3002/api/v1',
    autoStart: false,
    minimizeToTray: true,
    theme: 'dark',
  },
  directories: [
    { id: 1, path: 'D:\\RemoteBridge-Files', label: '默认共享', permission: 'readwrite', recursive: true, is_active: true },
  ],
  clients: [
    { clientId: 'client-1', sessionId: 'session-1', label: '我的设备', lastSeenAt: Date.now(), online: true, isTrusted: true, version: '1.0.1' },
  ],
  uploadPaths: {
    images: 'D:\\RemoteBridge-Files\\images',
    videos: 'D:\\RemoteBridge-Files\\videos',
    documents: 'D:\\RemoteBridge-Files\\documents',
    archives: 'D:\\RemoteBridge-Files\\archives',
    markdown: 'D:\\RemoteBridge-Files\\markdown',
  },
  securityLogs: {
    success: true,
    data: {
      logs: [
        { id: '1', hostId: 'host-1', clientId: 'client-1', eventType: 'SESSION_CREATED', detail: 'sessionId: 7630e70a-4fe3-4626-bb10-155fca2db10', ipAddress: '127.0.0.1', createdAt: Date.now() - 60000 },
        { id: '2', hostId: 'host-1', clientId: 'client-1', eventType: 'ACCESS_DOWNLOAD', detail: 'readme.txt', ipAddress: '127.0.0.1', createdAt: Date.now() - 30000 },
      ],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    },
  },
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const filePath = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
      if (!filePath.startsWith(ROOT)) {
        res.writeHead(403).end();
        return;
      }
      try {
        const data = await fs.readFile(filePath);
        res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
        res.end(data);
      } catch {
        res.writeHead(404).end();
      }
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

const freezeCss = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    caret-color: transparent !important;
  }
`;

async function main() {
  if (!(await fs.stat(ROOT).catch(() => null))) {
    throw new Error(`renderer build not found: ${ROOT}`);
  }
  await fs.mkdir(OUT, { recursive: true });
  const server = await startServer();
  const browser = await chromium.launch({ headless: true });
  const manifest = {
    base: `http://127.0.0.1:${PORT}`,
    collectedAt: new Date().toISOString(),
    viewport: '1440x900',
    deviceScaleFactor: 1,
    note: 'renderer 通过 electronAPI mock 加载，未启动 Electron 主进程',
    screenshots: [],
  };

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      reducedMotion: 'reduce',
    });
    await context.addInitScript((data) => {
      const handlers = {
        getSystemInfo: async () => data.systemInfo,
        getAppIcon: async () => '',
        isFirstLaunch: async () => false,
        markFirstLaunchDone: async () => undefined,
        getSettings: async () => data.settings,
        saveSettings: async () => ({ success: true }),
        getRelayStatus: async () => ({ connected: true }),
        getRelayServerInfo: async () => ({ reachable: true, version: '1.1.0', instanceId: 'mock-instance' }),
        getRelayLatency: async () => 12,
        getUpdateStatus: async () => ({ state: 'idle', version: null, percent: 0 }),
        checkForUpdates: async () => undefined,
        listDirectories: async () => data.directories,
        listClients: async () => data.clients,
        getAccessLogs: async () => [],
        getSecurityLogs: async () => data.securityLogs,
        getMessageHistory: async () => [],
        getUploadPaths: async () => ({
          success: true,
          data: {
            paths: data.uploadPaths,
            defaults: data.uploadPaths,
          },
        }),
        setUploadPaths: async () => ({ success: true }),
        localRelayGetState: async () => ({ status: 'stopped', error: '', logs: [], available: true }),
        localRelayGetConfig: async () => ({ port: 3002, autoStart: false }),
        localRelaySetConfig: async () => ({ success: true }),
        onUpdateStatus: () => undefined,
        onConnectionStatus: () => undefined,
        onClientJoined: () => undefined,
        onClientLeft: () => undefined,
        onNewMessage: () => undefined,
        onSessionRevoked: () => undefined,
        onFileReceived: () => undefined,
        onLocalRelayStatus: () => undefined,
        onLocalRelayLog: () => undefined,
        removeAllListeners: () => undefined,
      };
      window.electronAPI = new Proxy({}, {
        get(_target, prop) {
          if (typeof prop !== 'string') return undefined;
          return handlers[prop] || (() => Promise.resolve(undefined));
        },
      });
    }, mockData);

    const page = await context.newPage();
    page.on('pageerror', (e) => console.error('pageerror:', e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') console.error('console:', m.text());
    });

    const settle = async () => {
      await page.evaluate(() => document.fonts.ready);
      await page.addStyleTag({ content: freezeCss });
      await page.waitForTimeout(600);
    };
    const shot = async (name) => {
      await page.screenshot({ path: path.join(OUT, `${name}.png`), animations: 'disabled', caret: 'hide' });
      manifest.screenshots.push(name);
      console.log(`  captured ${name}`);
    };
    const nav = async (label) => {
      await page.getByRole('button', { name: new RegExp(label) }).click();
      await page.waitForTimeout(500);
      await settle();
    };

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '连接状态', exact: true }).waitFor({ timeout: 15000 });
    await settle();
    await shot('home-dark-1440');

    await nav('共享目录');
    await shot('directories-dark-1440');
    await nav('已连接客户端');
    await shot('clients-dark-1440');
    await nav('消息中心');
    await shot('messages-dark-1440');
    await nav('安全审计');
    await shot('security-dark-1440');

    await nav('设置');
    await settle();
    await shot('settings-general-dark-1440');
    for (const [label, name] of [
      ['外观', 'settings-appearance-dark-1440'],
      ['连接', 'settings-connection-dark-1440'],
      ['本地 Relay', 'settings-local-relay-dark-1440'],
      ['文件处理', 'settings-file-handling-dark-1440'],
      ['关于', 'settings-about-dark-1440'],
    ]) {
      await page.getByRole('button', { name: label, exact: true }).click();
      await page.waitForTimeout(400);
      await settle();
      await shot(name);
    }

    await page.evaluate(() => document.documentElement.classList.add('light'));
    await page.waitForTimeout(200);
    await nav('设置');
    await page.getByRole('button', { name: '外观', exact: true }).click();
    await page.waitForTimeout(400);
    await settle();
    await shot('settings-appearance-light-1440');
    await nav('连接状态');
    await shot('home-light-1440');
    await page.evaluate(() => document.documentElement.classList.remove('light'));

    await context.close();
  } finally {
    await browser.close();
    server.close();
  }

  await fs.writeFile(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  console.log(`\n${manifest.screenshots.length} screenshots -> ${OUT}`);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
