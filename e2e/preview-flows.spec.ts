import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  corsHeaders,
  mockRest,
  mockWs,
  openConnected,
  seedSession as seedDashboardSession,
  waitForFrame,
} from './support';
import { ensureClip, hasFfmpeg } from './fixtures/clip';

/**
 * 预览页（`/preview`）的浏览器端 E2E。
 *
 * 覆盖阶段 7 引入的流式预览判定与文本窗口化：
 *  - 代理支持 Range 时，视频/PDF 直接把代理 URL 交给原生控件，不整份下载；
 *  - 代理忽略 Range（返回 200 + 整份）时退回完整下载，且内存有上限；
 *  - 文本预览按视口窗口化渲染，DOM 行数不随文件行数增长。
 *
 * `/preview` 是独立标签页，靠 cookie 鉴权直接请求预览代理，不需要 WS，
 * 因此这里只需接管 `/api/v1/proxy/preview/*` 与 `/auth/ws-ticket`。
 */

const API_ORIGIN = 'http://localhost:3002';

async function seedSession(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sessionId', 'e2e-preview-session');
    localStorage.setItem('clientId', 'e2e-preview-client');
  });
}

/**
 * 接管预览代理。
 *
 * `honorRange` 决定服务端是否真的按区间返回：
 *  - true  → 对 `Range: bytes=0-0` 回 206 + Content-Range（流式路径）；
 *  - false → 忽略 Range 回 200 + 整份内容（探测失败后退回完整下载）。
 */
async function mockPreviewProxy(
  page: Page,
  options: {
    honorRange: boolean;
    body: Buffer;
    contentType: string;
    rangeRequests?: string[];
  },
) {
  const { honorRange, body, contentType, rangeRequests = [] } = options;
  await page.route(`${API_ORIGIN}/api/v1/proxy/preview/**`, async (route) => {
    const request = route.request();
    const origin = request.headers()['origin'] ?? '*';
    const range = request.headers()['range'];
    if (range) rangeRequests.push(range);

    if (honorRange && range) {
      // 浏览器的媒体元素会发开放式区间（`bytes=0-`），只认闭区间会让它拿不到
      // 完整文件而无法解析时长
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = match && match[2] !== '' ? Number(match[2]) : body.length - 1;
      const slice = body.subarray(start, Math.min(end + 1, body.length));
      await route.fulfill({
        status: 206,
        headers: {
          ...corsHeaders(origin),
          'content-type': contentType,
          'content-range': `bytes ${start}-${start + slice.length - 1}/${body.length}`,
          'accept-ranges': 'bytes',
          'content-length': String(slice.length),
        },
        body: slice,
      });
      return;
    }

    await route.fulfill({
      status: 200,
      headers: {
        ...corsHeaders(origin),
        'content-type': contentType,
        'accept-ranges': 'bytes',
        'content-length': String(body.length),
      },
      body,
    });
  });
}

/** 从文件页打开 clip.mp4 的预览弹窗，返回弹窗定位器 */
async function openModalVideo(page: Page, honorRange: boolean) {
  const clip = readFileSync(ensureClip());
  await seedDashboardSession(page);
  await mockRest(page);
  const ws = await mockWs(page);
  await mockPreviewProxy(page, { honorRange, body: clip, contentType: 'video/mp4' });

  await openConnected(page, '/dashboard/files');
  const frame = await waitForFrame(ws.sent, 'CMD_LIST_ALLOWED');
  const socket = await ws.route;
  await socket.send(
    JSON.stringify({
      id: 'dir-list-video',
      type: 'RESP_DIR_LIST',
      payload: {
        requestId: frame.payload?.requestId,
        path: null,
        entries: [
          {
            name: 'clip.mp4',
            path: '/share/clip.mp4',
            type: 'file',
            size: clip.length,
            modifiedAt: Date.now(),
            extension: 'mp4',
            isPreviewable: true,
            permission: 'download',
          },
        ],
        parentPath: null,
      },
      timestamp: Date.now(),
    }),
  );
  await expect(page.getByText('clip.mp4', { exact: true })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'clip.mp4', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'clip.mp4' });
  await expect(dialog).toBeVisible();
  return { dialog, clip };
}

test.describe('preview — 区间流式', () => {
  test('streams video through the native element when the proxy honors Range', async ({ page }) => {
    await seedSession(page);
    const rangeRequests: string[] = [];
    // 一段最小可解析的 MP4 头即可：本用例断言的是「谁在取字节」，不是解码结果
    await mockPreviewProxy(page, {
      honorRange: true,
      body: Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]),
      contentType: 'video/mp4',
      rangeRequests,
    });
    await page.route(`${API_ORIGIN}/api/v1/auth/ws-ticket**`, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json', ...corsHeaders(route.request().headers()['origin'] ?? '*') },
        body: JSON.stringify({ success: true, data: { ticket: 'e2e' }, error: null, timestamp: Date.now() }),
      }),
    );

    await page.goto('/preview?path=%2Fshare%2Fclip.mp4&name=clip.mp4&ext=mp4');

    // 流式路径的标志：<video> 直接指向代理地址，而不是 blob:
    const video = page.locator('video');
    await expect(video).toBeVisible({ timeout: 15_000 });
    const src = await video.getAttribute('src');
    expect(src).toContain('/proxy/preview/');
    expect(src).not.toContain('blob:');

    // 能力探测用 1KB 区间请求：同一请求顺带取回文件头部用于内容确认，
    // 预览代理限流 10 次/分钟，不能为两件事各打一次
    await expect.poll(() => rangeRequests.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(rangeRequests[0]).toBe('bytes=0-1023');
  });

  test('video controls stay visible on the dark player in the default light theme', async ({ page }) => {
    test.skip(!hasFfmpeg(), '需要 ffmpeg 生成视频素材（可用 FFMPEG_PATH 指定）');
    await seedSession(page);
    const clip = readFileSync(ensureClip());
    await mockPreviewProxy(page, { honorRange: true, body: clip, contentType: 'video/mp4' });

    await page.goto('/preview?path=%2Fshare%2Fclip.mp4&name=clip.mp4&ext=mp4');

    // 默认是浅色主题，视频画面与控制条背景始终是深色，控制组件必须使用固定浅色
    const playButton = page.getByRole('button', { name: '播放', exact: true });
    await expect(playButton).toBeVisible({ timeout: 20_000 });
    const readColors = () => playButton.evaluate((el) => {
      const progress = document.querySelector('[role="slider"][aria-label="播放进度"]') as HTMLElement | null;
      const playBar = progress?.lastElementChild as HTMLElement | null;
      return {
        button: getComputedStyle(el).color,
        progressFill: playBar ? getComputedStyle(playBar).backgroundColor : '',
        progressValue: progress?.getAttribute('aria-valuemax') ?? '',
      };
    });
    const colors = await readColors();
    expect(colors.button).toBe('rgb(255, 255, 255)');
    expect(colors.progressFill).toBe('rgb(255, 255, 255)');
    // 素材可解析：进度条上限是真实时长而不是 0；video 元数据加载完成前
    // aria-valuemax 可能仍为 0，轮询等待时长解析完成而不是立刻断言。
    await expect.poll(async () => Number((await readColors()).progressValue), { timeout: 10_000 }).toBeGreaterThan(0);
  });

  test('plays video inline inside the file preview modal and fits the viewport', async ({ page }) => {
    test.skip(!hasFfmpeg(), '需要 ffmpeg 生成视频素材（可用 FFMPEG_PATH 指定）');
    const { dialog } = await openModalVideo(page, true);
    const video = dialog.locator('video');
    await expect(video).toBeVisible({ timeout: 20_000 });
    const src = await video.getAttribute('src');
    expect(src).toContain('/proxy/preview/');
    expect(src).not.toContain('blob:');
    await expect(dialog.getByText('请在独立页面中预览')).toHaveCount(0);

    const measure = () =>
      page.evaluate(() => {
        const dialogEl = document.querySelector('[role="dialog"][aria-labelledby="file-preview-title"]') as HTMLElement;
        const videoEl = dialogEl.querySelector('video') as HTMLElement;
        const progress = dialogEl.querySelector('[role="slider"][aria-label="播放进度"]') as HTMLElement;
        const d = dialogEl.getBoundingClientRect();
        const v = videoEl.getBoundingClientRect();
        const c = progress.getBoundingClientRect();
        const play = dialogEl.querySelector('[aria-label="播放"]')?.getBoundingClientRect();
        return {
          vw: innerWidth,
          vh: innerHeight,
          dialog: { top: d.top, bottom: d.bottom, left: d.left, right: d.right },
          video: { top: v.top, bottom: v.bottom, height: v.height },
          controls: { top: c.top, bottom: c.bottom, left: c.left, right: c.right },
          play: play ? { left: play.left, right: play.right } : null,
          overflowX: document.documentElement.scrollWidth > innerWidth + 1,
        };
      });

    const desktop = await measure();
    expect(desktop.dialog.top).toBeGreaterThanOrEqual(0);
    expect(desktop.dialog.bottom).toBeLessThanOrEqual(desktop.vh + 1);
    expect(desktop.dialog.left).toBeGreaterThanOrEqual(0);
    expect(desktop.dialog.right).toBeLessThanOrEqual(desktop.vw + 1);
    expect(desktop.video.height).toBeGreaterThan(200);
    expect(desktop.controls.top).toBeGreaterThanOrEqual(desktop.video.top);
    expect(desktop.controls.bottom).toBeLessThanOrEqual(desktop.dialog.bottom + 1);

    // 时长解析后进度条可用，浅色主题下控制组件仍为白色
    const progress = dialog.getByRole('slider', { name: '播放进度' });
    await expect.poll(async () => Number(await progress.getAttribute('aria-valuemax')), {
      timeout: 15_000,
    }).toBeGreaterThan(0);
    await expect(dialog.getByRole('button', { name: '播放', exact: true })).toHaveCSS('color', 'rgb(255, 255, 255)');

    // 窄屏与横屏手机下弹窗仍完整落在视口内，控制条不撑出横向滚动
    for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport);
      const m = await measure();
      expect(m.dialog.top, `${viewport.width}x${viewport.height} 弹窗顶部溢出`).toBeGreaterThanOrEqual(0);
      expect(m.dialog.bottom, `${viewport.width}x${viewport.height} 弹窗底部溢出`).toBeLessThanOrEqual(m.vh + 1);
      expect(m.controls.bottom, `${viewport.width}x${viewport.height} 控制条超出弹窗`).toBeLessThanOrEqual(m.dialog.bottom + 1);
      expect(m.controls.left, `${viewport.width}x${viewport.height} 进度条超出弹窗左侧`).toBeGreaterThanOrEqual(m.dialog.left);
      expect(m.controls.right, `${viewport.width}x${viewport.height} 进度条超出弹窗右侧`).toBeLessThanOrEqual(m.dialog.right + 1);
      expect(m.play, `${viewport.width}x${viewport.height} 播放按钮不可见`).not.toBeNull();
      expect(m.play!.left, `${viewport.width}x${viewport.height} 播放按钮超出弹窗左侧`).toBeGreaterThanOrEqual(m.dialog.left);
      expect(m.overflowX, `${viewport.width}x${viewport.height} 出现横向滚动`).toBe(false);
    }
  });

  test('falls back to a blob source inside the preview modal when Range is ignored', async ({ page }) => {
    test.skip(!hasFfmpeg(), '需要 ffmpeg 生成视频素材（可用 FFMPEG_PATH 指定）');
    const { dialog } = await openModalVideo(page, false);

    const video = dialog.locator('video');
    await expect(video).toBeVisible({ timeout: 20_000 });
    const src = await video.getAttribute('src');
    expect(src).toMatch(/^blob:/);

    // 完整下载到 Blob 后初始化状态也要与已加载的媒体同步（duration/加载态）
    const progress = dialog.getByRole('slider', { name: '播放进度' });
    await expect.poll(async () => Number(await progress.getAttribute('aria-valuemax')), {
      timeout: 15_000,
    }).toBeGreaterThan(0);
    await expect(dialog.getByRole('button', { name: '播放', exact: true })).toHaveCSS('color', 'rgb(255, 255, 255)');
  });

  test('video progress and volume sliders are operable from the keyboard', async ({ page }) => {
    // 素材依赖 ffmpeg；CI 与开发机若没装就跳过，避免把环境缺失当成用例失败
    test.skip(!hasFfmpeg(), '需要 ffmpeg 生成视频素材（可用 FFMPEG_PATH 指定）');
    await seedSession(page);
    // 真实可解码的短片：进度条只有在 duration 解析出来之后才有意义。
    // 素材由 ffmpeg 在运行时生成，仓库不保存二进制。
    const clip = readFileSync(ensureClip());
    await mockPreviewProxy(page, {
      honorRange: true,
      body: clip,
      contentType: 'video/mp4',
    });

    await page.goto('/preview?path=%2Fshare%2Fclip.mp4&name=clip.mp4&ext=mp4');

    const progress = page.getByRole('slider', { name: '播放进度' });
    const volume = page.getByRole('slider', { name: '音量' });
    await expect(progress).toBeVisible({ timeout: 20_000 });
    await expect(volume).toBeVisible();
    // 元数据加载完成后 aria-valuemax 才是真实时长
    await expect.poll(async () => Number(await progress.getAttribute('aria-valuemax')), {
      timeout: 15_000,
    }).toBeGreaterThan(0);

    // 进度条：End 跳到末尾，Home 回到开头
    await progress.focus();
    await page.keyboard.press('End');
    await expect.poll(async () => Number(await progress.getAttribute('aria-valuenow')))
      .toBeGreaterThan(0);
    await page.keyboard.press('Home');
    await expect.poll(async () => Number(await progress.getAttribute('aria-valuenow'))).toBe(0);

    // 音量条：Home 静音到底，End 回到 100%
    await volume.focus();
    await page.keyboard.press('Home');
    await expect(volume).toHaveAttribute('aria-valuenow', '0');
    await page.keyboard.press('End');
    await expect(volume).toHaveAttribute('aria-valuenow', '100');

    // 方向键按步长调节，且不会把页面滚动走（handleProgressKeyDown 里 preventDefault）
    await volume.focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => Number(await volume.getAttribute('aria-valuenow')))
      .toBeLessThan(100);
  });

  test('falls back to a bounded whole-file download when Range is ignored', async ({ page }) => {
    await seedSession(page);
    // 一份明显超过 1MB 的文本：若退回路径把整份读进内存，bounded-read 的存在就失去意义。
    const big = Buffer.alloc(2 * 1024 * 1024, 0x61);
    await mockPreviewProxy(page, {
      honorRange: false,
      body: big,
      contentType: 'text/plain; charset=utf-8',
    });

    await page.goto('/preview?path=%2Fshare%2Fbig.txt&name=big.txt&ext=txt');

    // 预览页应最终渲染出内容（DocViewer），而不是卡在加载态或报错
    await expect(page.locator('body')).toContainText('big.txt', { timeout: 20_000 });
    await expect(page.getByText(/正在加载|正在准备/)).toHaveCount(0, { timeout: 20_000 });
  });
});

test.describe('preview — 文本窗口化', () => {
  test('renders only a window of lines for a large file', async ({ page }) => {
    await seedSession(page);
    // 20 万行：窗口化之前会生成 20 万个 DOM 节点，页面基本卡死
    const lines = Array.from({ length: 200_000 }, (_, i) => `line-${i}`).join('\n');
    await mockPreviewProxy(page, {
      honorRange: false,
      body: Buffer.from(lines, 'utf-8'),
      contentType: 'text/plain; charset=utf-8',
    });

    await page.goto('/preview?path=%2Fshare%2Fhuge.txt&name=huge.txt&ext=txt');

    // /preview 的文本类别渲染的是 DocViewer，内容行在 <pre><code> 里逐行展开
    const pre = page.locator('pre').first();
    await expect(pre).toBeVisible({ timeout: 30_000 });

    // 关键断言：DOM 里的行数远小于文件行数。给足余量（视口 + 上下各 40 行 overscan）。
    const renderedLines = await pre.locator('code > div').count();
    expect(renderedLines).toBeGreaterThan(0);
    expect(renderedLines).toBeLessThan(2000);

    // 首行必须是文件真正的第一行，窗口化不能把内容切错
    await expect(pre.locator('code')).toContainText('line-0');

    // 滚到中部：窗口要跟着换内容，而不是停在第一屏。
    // 行高 = 16px 字号 × 1.6 = 25.6px，滚到第 100000 行附近。
    const scroller = pre.locator('xpath=ancestor::div[contains(@class,"overflow-auto")]').first();
    await scroller.evaluate((el) => el.scrollTo({ top: 100_000 * 25.6 }));
    await expect(pre.locator('code')).toContainText('line-100000', { timeout: 15_000 });
    await expect(pre.locator('code')).not.toContainText('line-0');
  });

  test('encoding select and search input show a visible focus ring', async ({ page }) => {
    await seedSession(page);
    await mockPreviewProxy(page, {
      honorRange: false,
      body: Buffer.from('hello\nworld', 'utf-8'),
      contentType: 'text/plain; charset=utf-8',
    });
    await page.goto('/preview?path=%2Fshare%2Fnote.txt&name=note.txt&ext=txt');

    const encodingSelect = page.locator('select[title="切换文件编码"]');
    await expect(encodingSelect).toBeVisible({ timeout: 30_000 });
    await expect(encodingSelect).toHaveAccessibleName('文件编码');
    await encodingSelect.focus();
    expect(await encodingSelect.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');

    await page.locator('button[title="搜索"]').click();
    const searchInput = page.locator('input[placeholder^="搜索"]');
    await expect(searchInput).toBeVisible();
    await searchInput.focus();
    expect(await searchInput.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
  });
});

/**
 * 弹窗路径的窗口化。
 *
 * 弹窗只有 `max-h-[90vh]` 约束、高度由内容撑开，链路上的百分比高度（`h-full`）
 * 在那种父级下解析不出确定值：滚动容器的 clientHeight 会退化成内容高度，
 * 窗口化算出的区间覆盖整个文件，于是整份文本进 DOM、主线程被占满。
 * 这条用例通过「滚动容器高度必须远小于内容高度」直接锁住这个前提。
 */
test.describe('preview — 弹窗文本窗口化', () => {
  test('the dashboard modal windows a large text file', async ({ page }) => {
    // 仪表盘建连还需要 hostInfo，这里用 support 里的种子而不是本文件为 /preview 写的精简版
    await seedDashboardSession(page);
    const lineTotal = 200_000;
    const body = Buffer.from(
      Array.from({ length: lineTotal }, (_, i) => `line-${i}`).join('\n'),
      'utf-8',
    );
    // 先注册 REST 兜底、再注册预览代理：Playwright 的 route 后注册者优先
    await mockRest(page);
    await mockPreviewProxy(page, {
      honorRange: false,
      body,
      contentType: 'text/plain; charset=utf-8',
    });
    const ws = await mockWs(page);

    await openConnected(page, '/dashboard/files');
    const socket = await ws.route;

    // 白名单根列表 → 一个可预览的文本文件
    const list = await waitForFrame(ws.sent, 'CMD_LIST_ALLOWED');
    await socket.send(
      JSON.stringify({
        id: 'dir-1',
        type: 'RESP_DIR_LIST',
        payload: {
          requestId: list.payload?.requestId,
          path: '/share',
          parentPath: null,
          entries: [
            {
              name: 'huge.txt',
              path: '/share/huge.txt',
              type: 'file',
              size: body.length,
              modifiedAt: Date.now(),
              extension: 'txt',
              isPreviewable: true,
            },
          ],
        },
        timestamp: Date.now(),
      }),
    );

    // Host 侧应答：previewUrl 指向 127.0.0.1，弹窗会改走 Relay 代理取内容。
    // 开发模式下 StrictMode 让预览 effect 跑两次、只有最后一次的 requestId 仍被监听，
    // 所以这里对观察到的每个请求都答，而不是只答第一个。
    let stopAnswering = false;
    const answered = new Set<string>();
    const answering = (async () => {
      while (!stopAnswering) {
        for (const frame of ws.sent) {
          if (frame.type !== 'CMD_REQUEST_PREVIEW') continue;
          const requestId = String(frame.payload?.requestId);
          if (answered.has(requestId)) continue;
          answered.add(requestId);
          await socket.send(
            JSON.stringify({
              id: `preview-${answered.size}`,
              type: 'RESP_PREVIEW_READY',
              payload: {
                requestId,
                previewUrl: 'http://127.0.0.1:41234/preview',
                fileName: 'huge.txt',
                fileSize: body.length,
                extension: 'txt',
                category: 'text',
                expiresAt: Date.now() + 600_000,
              },
              timestamp: Date.now(),
            }),
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    try {
      await page.getByRole('button', { name: 'huge.txt', exact: true }).click();

      const dialog = page.getByRole('dialog', { name: 'huge.txt' });
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      // 弹窗内的文本查看器是 TextViewer：内容行是 <pre><code> 下的行元素，
      // 行号与正文同行渲染，所以按行元素计数
      await expect(dialog.locator('pre').first()).toBeVisible({ timeout: 30_000 });
    } finally {
      stopAnswering = true;
      await answering;
    }

    const dialog = page.getByRole('dialog', { name: 'huge.txt' });
    const pre = dialog.locator('pre').first();
    const renderedLines = await pre.locator('code > div').count();
    expect(renderedLines).toBeGreaterThan(0);
    expect(renderedLines).toBeLessThan(2000);
    await expect(pre.locator('code')).toContainText('line-0');

    // 根因断言：滚动容器拿到的是视口高度，而不是内容高度。
    // 沿 DOM 向上找第一个 overflow-y 可滚动的祖先，避免依赖具体的 class 组合。
    const geometry = await pre.evaluate((el) => {
      let node = el.parentElement;
      while (node) {
        const overflowY = getComputedStyle(node).overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll') break;
        node = node.parentElement;
      }
      return node
        ? { clientHeight: node.clientHeight, scrollHeight: node.scrollHeight }
        : null;
    });
    expect(geometry).not.toBeNull();
    expect(geometry!.clientHeight).toBeGreaterThan(0);
    expect(geometry!.clientHeight).toBeLessThan(5000);
    expect(geometry!.scrollHeight).toBeGreaterThan(1_000_000);

    // 滚到中部：窗口跟着换内容，且仍然只渲染一屏
    await pre.evaluate((el) => {
      let node = el.parentElement;
      while (node) {
        const overflowY = getComputedStyle(node).overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll') break;
        node = node.parentElement;
      }
      node?.scrollTo({ top: 100_000 * 22.4 });
    });
    await expect(pre.locator('code')).toContainText('line-100000', { timeout: 15_000 });
    await expect(pre.locator('code')).not.toContainText('line-0');
    const linesAfterScroll = await pre.locator('code > div').count();
    expect(linesAfterScroll).toBeLessThan(2000);

    // 编码选择器聚焦时应有可见焦点环（此前 outline-hidden 把全局焦点环压成 none）
    const encodingSelect = dialog.locator('select[title="切换文件编码"]');
    await expect(encodingSelect).toHaveAccessibleName('文件编码');
    await encodingSelect.focus();
    expect(await encodingSelect.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
  });
});
