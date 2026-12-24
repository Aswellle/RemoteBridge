import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import {
  API_ORIGIN,
  corsHeaders,
  mockRest,
  mockWs,
  openConnected,
  openMobileConnected,
  seedSession,
  waitForFrame,
  type WireFrame,
} from './support';

/**
 * 无障碍冒烟：在真实 Chromium 里跑 axe-core。
 *
 * 与 vitest 的 DOM 断言互补——axe 能计算渲染后的颜色对比度、校验 ARIA 角色
 * 合法性，这些在 happy-dom 里无法得出真实结论。
 *
 * 检查范围限定为 critical / serious：moderate 及以下包含大量「建议」类规则，
 * 全量清零会让这个测试变成噪音源，反而没人看。
 *
 * 已认证页面通过 `e2e/support.ts` 的 `page.route` / `page.routeWebSocket`
 * 接管 Relay（不发真实令牌、不依赖真实后端），覆盖文件、消息、安全、设置、
 * 预览、移动端抽屉、上传对话框与确认框，两套主题分别扫描。
 */

const AXE_SOURCE = readFileSync(
  path.join(process.cwd(), 'node_modules', 'axe-core', 'axe.min.js'),
  'utf8',
);

interface AxeViolation {
  id: string;
  impact: string | null;
  help: string;
  nodes: Array<{ target: unknown[]; html: string; failureSummary?: string }>;
}

async function runAxe(page: Page, context: string) {
  await page.addScriptTag({ content: AXE_SOURCE });
  const result = await page.evaluate(async () => {
    // axe 由上面的 script 注入到 window
    const axe = (window as unknown as { axe: any }).axe;
    return await axe.run(document, {
      resultTypes: ['violations'],
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    });
  });

  const violations = (result.violations as AxeViolation[]).filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  const summary = violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.slice(0, 3).map((n) => ({
      target: n.target.map(String).join(' '),
      html: n.html.slice(0, 200),
      failureSummary: n.failureSummary?.slice(0, 260),
    })),
  }));
  expect(summary, `${context} 存在严重无障碍问题`).toEqual([]);
}

/** 每页只允许一个 H1（页面标题），且字号不小于同页任一 H2 */
async function expectSingleH1(page: Page, title: string) {
  const h1 = page.locator('h1');
  await expect(h1).toHaveCount(1);
  await expect(h1).toHaveText(title);
  const sizes = await page.evaluate(() => {
    const px = (el: Element) => parseFloat(getComputedStyle(el).fontSize);
    const heading = document.querySelector('h1');
    const h2s = [...document.querySelectorAll('h2')];
    return { h1: heading ? px(heading) : 0, maxH2: Math.max(0, ...h2s.map(px)) };
  });
  expect(sizes.h1, `H1(${sizes.h1}px) 小于标题层级更低的 H2(${sizes.maxH2}px)`).toBeGreaterThanOrEqual(sizes.maxH2);
}

/** 两套主题分别截图：浅色由 <html class="light"> 控制（见 globals.css） */
const THEMES = [
  { name: 'dark', apply: null },
  { name: 'light', apply: 'light' as const },
];

async function setTheme(page: Page, theme: string | null) {
  await page.evaluate(async (mode) => {
    const root = document.documentElement;
    if (mode === 'light') root.classList.add('light');
    else root.classList.remove('light');
    // 等颜色过渡动画结束再扫描，否则 axe 会采样到浅/深主题之间的中间色
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined)),
    );
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }, theme);
}

async function assertThemesClean(page: Page, context: string) {
  for (const theme of THEMES) {
    await setTheme(page, theme.apply);
    await runAxe(page, `${context}（${theme.name}）`);
  }
}

// ---------------------------------------------------------------------------
// 已认证场景的 mock 装置
// ---------------------------------------------------------------------------

const ENTRIES = [
  {
    name: 'docs',
    path: '/share/docs',
    type: 'dir',
    size: 0,
    modifiedAt: Date.now() - 60_000,
    extension: '',
    isPreviewable: false,
    permission: 'readonly',
  },
  {
    name: 'notes.txt',
    path: '/share/notes.txt',
    type: 'file',
    size: 5,
    modifiedAt: Date.now() - 30_000,
    extension: 'txt',
    isPreviewable: true,
    permission: 'download',
  },
  {
    name: 'archive.bin',
    path: '/share/archive.bin',
    type: 'file',
    size: 2048,
    modifiedAt: Date.now() - 200_000_000,
    extension: 'bin',
    isPreviewable: false,
    permission: 'download',
  },
];

async function mockSecurityLogs(page: Page, data: unknown) {
  await page.route(`${API_ORIGIN}/api/v1/security-logs**`, async (route) => {
    const origin = route.request().headers()['origin'] ?? '*';
    await route.fulfill({
      status: 200,
      headers: { ...corsHeaders(origin), 'content-type': 'application/json' },
      body: JSON.stringify({ success: true, data, error: null, timestamp: Date.now() }),
    });
  });
}

async function mockPreviewProxyText(page: Page, text: string) {
  await page.route(`${API_ORIGIN}/api/v1/proxy/preview/**`, async (route) => {
    const origin = route.request().headers()['origin'] ?? '*';
    await route.fulfill({
      status: 200,
      headers: { ...corsHeaders(origin), 'content-type': 'text/plain; charset=utf-8', 'accept-ranges': 'bytes' },
      body: text,
    });
  });
}

async function setupAuthenticated(page: Page, history: unknown[] = []) {
  await seedSession(page);
  await mockRest(page, { history });
  await mockSecurityLogs(page, {
    logs: [
      {
        id: 'evt-1',
        hostId: 'e2e-host-0001',
        clientId: 'e2e-client-0001',
        eventType: 'FILE_DOWNLOAD',
        detail: JSON.stringify({ path: '/share/notes.txt' }),
        ipAddress: '203.0.113.10',
        createdAt: Math.floor(Date.now() / 1000) - 120,
      },
      {
        id: 'evt-2',
        hostId: 'e2e-host-0001',
        clientId: null,
        eventType: 'PATH_BLOCKED',
        detail: JSON.stringify({ path: '/etc/passwd', reason: 'not whitelisted' }),
        ipAddress: '198.51.100.7',
        createdAt: Math.floor(Date.now() / 1000) - 3600,
      },
    ],
    total: 2,
    page: 1,
    pageSize: 20,
    totalPages: 1,
  });
  return mockWs(page);
}

function sentFrames(ws: { sent: WireFrame[] }) {
  return ws.sent;
}

async function answerPreviewRequests(ws: { sent: WireFrame[] }, socket: WebSocketRoute) {
  const answered = new Set<string>();
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      for (const frame of sentFrames(ws)) {
        if (frame.type !== 'CMD_REQUEST_PREVIEW') continue;
        const requestId = String(frame.payload?.requestId ?? '');
        if (!requestId || answered.has(requestId)) continue;
        answered.add(requestId);
        try {
          await socket.send(
            JSON.stringify({
              id: `preview-${answered.size}`,
              type: 'RESP_PREVIEW_READY',
              payload: {
                requestId,
                previewUrl: 'http://127.0.0.1:41234/preview',
                fileName: 'notes.txt',
                fileSize: 5,
                extension: 'txt',
                category: 'text',
                expiresAt: Date.now() + 600_000,
              },
              timestamp: Date.now(),
            }),
          );
        } catch {
          // 页面/路由已关闭
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  return () => {
    stopped = true;
    return loop;
  };
}

async function answerUploadSetup(
  ws: { sent: WireFrame[] },
  socket: WebSocketRoute,
  dialog: ReturnType<Page['getByRole']>,
) {
  const answered = new Set<string>();
  const answerPending = async () => {
    for (const frame of sentFrames(ws)) {
      const requestId = frame.payload?.requestId;
      if (typeof requestId !== 'string' || answered.has(`${frame.type}:${requestId}`)) continue;
      answered.add(`${frame.type}:${requestId}`);
      if (frame.type === 'CMD_LIST_UPLOAD_TARGETS') {
        await socket.send(
          JSON.stringify({
            id: `upload-targets-${answered.size}`,
            type: 'RESP_UPLOAD_TARGETS',
            payload: { requestId, targets: [{ category: 'documents', path: 'D:\\Uploads\\documents' }] },
            timestamp: Date.now(),
          }),
        );
      } else if (frame.type === 'CMD_UPLOAD_PRECHECK') {
        await socket.send(
          JSON.stringify({
            id: `upload-precheck-${answered.size}`,
            type: 'RESP_UPLOAD_PRECHECK',
            payload: { requestId, fileName: 'report.txt', exists: false },
            timestamp: Date.now(),
          }),
        );
      }
    }
  };
  await expect
    .poll(
      async () => {
        await answerPending();
        return dialog.getByText('无冲突', { exact: true }).isVisible();
      },
      { timeout: 10_000 },
    )
    .toBe(true);
}

async function seedDownloadStaging(page: Page) {
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('rb-download-staging', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('staging')) db.createObjectStore('staging', { keyPath: 'downloadId' });
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('staging', 'readwrite');
        tx.objectStore('staging').put({
          downloadId: 'e2e-staging-1',
          fileName: 'partial.bin',
          totalBytes: 4096,
          bytesWritten: 2048,
          updatedAt: Date.now(),
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
  });
}

test.describe('accessibility smoke', () => {
  test('connect page has no critical or serious violations', async ({ page }) => {
    for (const theme of THEMES) {
      await page.goto('/');
      await setTheme(page, theme.apply);
      await page.waitForLoadState('networkidle');
      await runAxe(page, `连接页（${theme.name}）`);
    }
    await expectSingleH1(page, '连接到远程电脑');
  });

  test('dashboard renders for an unauthenticated visitor without violations', async ({ page }) => {
    // 未登录时 dashboard 会重定向到连接页，这里验证跳转过程本身不产生问题
    for (const theme of THEMES) {
      await page.goto('/dashboard');
      await setTheme(page, theme.apply);
      await page.waitForLoadState('networkidle');
      await runAxe(page, `仪表盘（${theme.name}）`);
    }
  });

  test('privacy page has no critical or serious violations', async ({ page }) => {
    for (const theme of THEMES) {
      await page.goto('/privacy');
      await setTheme(page, theme.apply);
      await page.waitForLoadState('networkidle');
      await runAxe(page, `隐私页（${theme.name}）`);
    }
    await expectSingleH1(page, '隐私与 P2P 说明');
  });

  test('connect page exposes main and recent-hosts landmarks', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('main')).toHaveCount(1);
    await expect(page.locator('main h1')).toHaveText('连接到远程电脑');
    await expect(page.getByRole('complementary', { name: '最近使用的主机' })).toBeVisible();
  });

  test('connect page privacy link is underlined by default', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const link = page.getByRole('link', { name: '隐私与 P2P 说明' });
    await expect(link).toBeVisible();
    const decoration = await link.evaluate((el) => getComputedStyle(el).textDecorationLine);
    expect(decoration).toContain('underline');
  });

  test('keyboard-only navigation reaches the PIN input', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    // 只用 Tab 前进，确认焦点能到达输入框而不是被困在装饰元素上
    let reached = false;
    for (let i = 0; i < 25; i += 1) {
      await page.keyboard.press('Tab');
      const tag = await page.evaluate(() => document.activeElement?.tagName ?? '');
      if (tag === 'INPUT') {
        reached = true;
        break;
      }
    }
    expect(reached, 'Tab 键无法到达任何输入框').toBe(true);
  });

  test('prefers-reduced-motion 下不播放位移/缩放动画', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(() => {
      const samples: Array<{ transform: string }> = [];
      (window as unknown as { __motionSamples: typeof samples }).__motionSamples = samples;
      const t0 = performance.now();
      const timer = setInterval(() => {
        const card = document.querySelector('.bg-card.rounded-2xl');
        if (card) samples.push({ transform: getComputedStyle(card).transform });
        if (performance.now() - t0 > 1500) clearInterval(timer);
      }, 25);
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    // 连接页右侧卡片原本从 scale(0.97) / translateY(24px) 入场；
    // 减少动效时应直接落到终态（透明淡入可以保留）
    const samples = await page.evaluate(
      () => (window as unknown as { __motionSamples: Array<{ transform: string }> }).__motionSamples,
    );
    expect(samples.length).toBeGreaterThan(0);
    // 水合前的服务端样式与动画首帧可能仍是初始矩阵（scale 0.97 / y 24），
    // 但减少动效时不允许出现任何补间中间帧：非终态矩阵至多一种
    const staticTransforms = ['none', 'matrix(1, 0, 0, 1, 0, 0)'];
    const nonStatic = [...new Set(samples.map((s) => s.transform).filter((t) => !staticTransforms.includes(t)))];
    expect(nonStatic.length, `减少动效时卡片出现缩放/位移动画中间帧: ${nonStatic.join(' | ')}`).toBeLessThanOrEqual(1);

    // CSS 动画与过渡同样被压到即时完成
    const durations = await page.evaluate(() => {
      const spinner = document.createElement('div');
      spinner.className = 'animate-spin';
      const fade = document.createElement('div');
      fade.className = 'transition-colors duration-300';
      document.body.append(spinner, fade);
      const result = {
        animation: getComputedStyle(spinner).animationDuration,
        transition: getComputedStyle(fade).transitionDuration,
      };
      spinner.remove();
      fade.remove();
      return result;
    });
    // 计算值可能序列化为 "1e-05s" 或 "0.01ms"，按秒数比较
    const seconds = (v: string) => (v.endsWith('ms') ? parseFloat(v) / 1000 : parseFloat(v));
    expect(seconds(durations.animation)).toBeLessThanOrEqual(0.001);
    expect(seconds(durations.transition)).toBeLessThanOrEqual(0.001);
  });
});

test.describe('authenticated pages accessibility', () => {
  test('dashboard exposes a single main and a working skip link', async ({ page }) => {
    await setupAuthenticated(page);
    await openConnected(page, '/dashboard/files');
    const main = page.locator('main#main-content');
    await expect(main).toHaveCount(1);
    await expect(page.locator('main')).toHaveCount(1);

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: '跳到主要内容' });
    await expect(skip).toBeFocused();
    await expect(skip).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(main).toBeFocused();
  });

  test('files page and text preview dialog', async ({ page }) => {
    test.slow();
    const ws = await setupAuthenticated(page);
    await mockPreviewProxyText(page, 'hello preview text');
    await openConnected(page, '/dashboard/files');
    const frame = await waitForFrame(ws.sent, 'CMD_LIST_ALLOWED');
    const socket = await ws.route;
    await socket.send(
      JSON.stringify({
        id: 'dir-1',
        type: 'RESP_DIR_LIST',
        payload: { requestId: frame.payload?.requestId, path: null, entries: ENTRIES, parentPath: null },
        timestamp: Date.now(),
      }),
    );
    await expect(page.getByText('notes.txt', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expectSingleH1(page, '文件浏览');
    await assertThemesClean(page, '文件列表');

    const stop = await answerPreviewRequests(ws, socket);
    try {
      await page.getByRole('button', { name: 'notes.txt', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'notes.txt' });
      await expect(dialog).toBeVisible({ timeout: 15_000 });
      await expect(dialog.locator('pre').first()).toBeVisible({ timeout: 15_000 });
      await assertThemesClean(page, '文本预览弹窗');
    } finally {
      await stop();
    }
  });

  test('unsupported preview dialog', async ({ page }) => {
    test.slow();
    const ws = await setupAuthenticated(page);
    await openConnected(page, '/dashboard/files');
    const frame = await waitForFrame(ws.sent, 'CMD_LIST_ALLOWED');
    const socket = await ws.route;
    await socket.send(
      JSON.stringify({
        id: 'dir-1',
        type: 'RESP_DIR_LIST',
        payload: { requestId: frame.payload?.requestId, path: null, entries: ENTRIES, parentPath: null },
        timestamp: Date.now(),
      }),
    );
    await expect(page.getByText('archive.bin', { exact: true })).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'archive.bin', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'archive.bin' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(
      dialog.getByText('此文件类型暂不支持在线预览，请下载后使用本地应用打开。'),
    ).toBeVisible({ timeout: 10_000 });
    await assertThemesClean(page, '不支持类型的预览弹窗');
  });

  test('messages with incoming and outgoing bubbles', async ({ page }) => {
    test.slow();
    await setupAuthenticated(page, [
      {
        id: 'hist-1',
        content: '来自主机的历史消息',
        direction: 'host_to_client',
        type: 'text',
        createdAt: Math.floor(Date.now() / 1000) - 120,
      },
      {
        id: 'hist-2',
        content: '我发给主机的历史消息',
        direction: 'client_to_host',
        type: 'text',
        createdAt: Math.floor(Date.now() / 1000) - 60,
      },
    ]);
    await openConnected(page, '/dashboard/messages');
    await expect(page.getByText('我发给主机的历史消息', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expectSingleH1(page, '消息中心');
    await assertThemesClean(page, '消息页');
  });

  test('security page with log rows', async ({ page }) => {
    await setupAuthenticated(page);
    await openConnected(page, '/dashboard/security');
    await expect(page.getByText('共 2 条记录')).toBeVisible({ timeout: 10_000 });
    await expectSingleH1(page, '安全审计日志');
    await assertThemesClean(page, '安全日志页');
  });

  test('security page error banner', async ({ page }) => {
    await setupAuthenticated(page);
    await page.route(`${API_ORIGIN}/api/v1/security-logs**`, async (route) => {
      const origin = route.request().headers()['origin'] ?? '*';
      await route.fulfill({
        status: 500,
        headers: { ...corsHeaders(origin), 'content-type': 'application/json' },
        body: JSON.stringify({ success: false, data: null, error: 'INTERNAL_ERROR', timestamp: Date.now() }),
      });
    });
    await openConnected(page, '/dashboard/security');
    await expect(page.locator('.border-destructive\\/50')).toBeVisible({ timeout: 10_000 });
    await assertThemesClean(page, '安全日志错误提示');
  });

  test('settings page and saved toast', async ({ page }) => {
    test.slow();
    await setupAuthenticated(page);
    await openConnected(page, '/dashboard/settings');
    await expect(page.getByRole('heading', { name: '客户端信息' })).toBeVisible({ timeout: 10_000 });
    await expectSingleH1(page, '设置');
    await assertThemesClean(page, '设置页');

    for (const theme of THEMES) {
      await setTheme(page, theme.apply);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.getByText('设备标签已保存').last()).toBeVisible({ timeout: 5_000 });
      // toast 入场有动画，等它结束再扫描，否则 axe 会采到半透明的中间色
      await setTheme(page, theme.apply);
      await runAxe(page, `保存成功提示（${theme.name}）`);
    }
  });

  test('settings clear-staging confirm dialog', async ({ page }) => {
    test.slow();
    await setupAuthenticated(page);
    await openConnected(page, '/dashboard/settings');
    await expect(page.getByRole('heading', { name: '下载暂存' })).toBeVisible({ timeout: 10_000 });
    await seedDownloadStaging(page);
    await page.getByRole('button', { name: '刷新下载暂存占用' }).click();
    const clearButton = page.getByRole('button', { name: '清理下载暂存' });
    await expect(clearButton).toBeEnabled({ timeout: 5_000 });
    await clearButton.click();
    await expect(page.getByRole('dialog', { name: '清理下载暂存？' })).toBeVisible();
    await assertThemesClean(page, '清理下载暂存确认框');
  });

  test('standalone preview page', async ({ page }) => {
    test.slow();
    await setupAuthenticated(page);
    await mockPreviewProxyText(page, 'hello standalone preview\nline 2\nline 3');
    await page.goto('/preview?path=%2Fshare%2Fnotes.txt&name=notes.txt&ext=txt');
    await expect(page.locator('pre').first()).toBeVisible({ timeout: 15_000 });
    await assertThemesClean(page, '独立预览页');
  });
});

test.describe('mobile accessibility', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('navigation drawer', async ({ page }) => {
    test.slow();
    await setupAuthenticated(page);
    await openMobileConnected(page, '/dashboard/messages');
    await page.getByRole('button', { name: '打开导航菜单' }).click();
    const drawer = page.getByRole('dialog', { name: '导航菜单' });
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    await assertThemesClean(page, '导航抽屉');
  });

  test('upload dialog', async ({ page }) => {
    test.slow();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showOpenFilePicker', { configurable: true, value: undefined });
      // 开发模式的 Next.js 浮层会盖住移动视口左下角的附件按钮
      const style = document.createElement('style');
      style.textContent = 'nextjs-portal { display: none !important; }';
      document.addEventListener('DOMContentLoaded', () => document.head.appendChild(style));
    });
    const ws = await setupAuthenticated(page);
    await openMobileConnected(page, '/dashboard/messages');
    const socket = await ws.route;
    const attach = page.getByRole('button', { name: '发送文件', exact: true });
    await expect(attach).toBeVisible({ timeout: 10_000 });
    const chooserPromise = page.waitForEvent('filechooser');
    await attach.click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    const dialog = page.getByRole('dialog', { name: '发送文件' });
    await expect(dialog).toBeVisible();
    await answerUploadSetup(ws, socket, dialog);
    await assertThemesClean(page, '上传对话框');
  });
});

// 截图基线按平台命名（`*-chromium-win32.png`），只有提交基线的平台能比对；
// 打上 tag 让 CI 用 --grep-invert 排除，其余用例照常跑。
test.describe('visual snapshots', { tag: '@visual-baseline' }, () => {
  test('connect page matches the dark and light baselines', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    // 关掉动画与光标，避免像素级抖动
    await page.addStyleTag({
      content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }',
    });

    await setTheme(page, null);
    await expect(page).toHaveScreenshot('connect-dark.png', { fullPage: true, maxDiffPixelRatio: 0.02 });

    await setTheme(page, 'light');
    await expect(page).toHaveScreenshot('connect-light.png', { fullPage: true, maxDiffPixelRatio: 0.02 });
  });
});
