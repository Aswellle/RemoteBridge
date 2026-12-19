import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { corsHeaders } from './support';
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
});
