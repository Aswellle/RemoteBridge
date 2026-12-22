import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { mockRest, mockWs, openConnected, seedSession, waitForFrame } from './support';

/**
 * 文件列表大目录性能与分页语义（RB-UX-021）。
 *
 * 用 Mock Relay 分别投递 50 / 200 / 1000 / 5000 项目录，记录：
 * - 首屏渲染（收到 RESP_DIR_LIST 到首批行提交）
 * - 搜索筛选、类型筛选、排序、翻页的交互耗时
 *
 * 断言只做宽松上限（防止渲染全部条目导致数量级退化），具体耗时通过
 * console 与 annotation 记录；大目录决策（PAGE_SIZE=100、不引入虚拟列表）
 * 见 apps/web/src/components/FileList.tsx 与 RB-UX-021 评估记录。
 *
 * 同时验证分页后的键盘与焦点行为：末页/首页按钮被禁用时焦点移到仍可用的
 * 另一个按钮，而不是掉回 body。
 */

const SIZES = [50, 200, 1000, 5000] as const;
const PAGE_SIZE = 100;
const EXTS = ['txt', 'pdf', 'png', 'mp4', 'bin', 'xlsx'] as const;

function padIndex(i: number): string {
  return String(i).padStart(4, '0');
}

function makeEntries(n: number) {
  return Array.from({ length: n }, (_, i) => {
    if (i % 200 === 0) {
      return {
        name: `dir-${padIndex(i)}`,
        path: `/share/dir-${i}`,
        type: 'dir',
        size: 0,
        modifiedAt: 1_700_000_000_000 + i * 1000,
        extension: '',
        isPreviewable: false,
        permission: 'readonly',
      };
    }
    const ext = EXTS[i % EXTS.length];
    return {
      name: `file-${padIndex(i)}.${ext}`,
      path: `/share/file-${i}.${ext}`,
      type: 'file',
      size: i * 1024 + 7,
      modifiedAt: 1_700_000_000_000 + i * 1000,
      extension: ext,
      isPreviewable: ext === 'txt' || ext === 'pdf' || ext === 'png',
      permission: 'download',
    };
  });
}

interface PerfMetrics {
  entries: number;
  renderedRows: number;
  firstRenderMs: number;
  searchFilterMs: number;
  typeFilterMs: number;
  sortMs: number;
  pageTurnMs: number;
  keyboardPageTurnMs: number;
}

async function measureSize(page: Page, n: number): Promise<PerfMetrics> {
  const entries = makeEntries(n);
  await seedSession(page);
  await mockRest(page);
  const ws = await mockWs(page);
  await openConnected(page, '/dashboard/files');
  const frame = await waitForFrame(ws.sent, 'CMD_LIST_ALLOWED');
  const socket = await ws.route;

  // 安装首屏观察器：收到 RESP_DIR_LIST 后首批列表项进入 DOM 的时间
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__perfFirst = null;
    const t0 = performance.now();
    const observer = new MutationObserver(() => {
      if (document.querySelectorAll('ul > li').length > 0 && w.__perfFirst === null) {
        w.__perfFirst = performance.now() - t0;
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });

  await socket.send(
    JSON.stringify({
      id: `dir-${n}`,
      type: 'RESP_DIR_LIST',
      payload: { requestId: frame.payload?.requestId, path: null, entries, parentPath: null },
      timestamp: Date.now(),
    }),
  );
  const expectedRows = Math.min(n, PAGE_SIZE);
  await expect(page.locator('ul > li')).toHaveCount(expectedRows, { timeout: 20_000 });
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Record<string, unknown>).__perfFirst), { timeout: 5_000 })
    .not.toBeNull();
  const firstRenderMs = (await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__perfFirst,
  )) as number;
  expect(firstRenderMs).toBeGreaterThanOrEqual(0);
  expect(firstRenderMs).toBeLessThan(20_000);

  // 搜索筛选：唯一匹配 file-(n-1)
  const needle = `file-${padIndex(n - 1)}.`;
  const searchFilterMs = await page.evaluate(async (expected) => {
    const input = document.querySelector('input[aria-label="搜索当前目录"]') as HTMLInputElement;
    const list = document.querySelector('ul') as HTMLElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const t0 = performance.now();
    return await new Promise<number>((resolve) => {
      const done = () => {
        const items = document.querySelectorAll('ul > li');
        if (items.length === 1 && (items[0].textContent ?? '').includes(expected)) {
          observer.disconnect();
          resolve(performance.now() - t0);
        }
      };
      const observer = new MutationObserver(done);
      observer.observe(list, { childList: true, subtree: true, characterData: true });
      setter.call(input, expected);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      done();
      setTimeout(() => {
        observer.disconnect();
        resolve(-1);
      }, 10_000);
    });
  }, needle);
  expect(searchFilterMs).toBeGreaterThanOrEqual(0);
  expect(searchFilterMs).toBeLessThan(20_000);
  await expect(page.locator('ul > li')).toHaveCount(1);

  // 清空搜索
  await page.evaluate(() => {
    const input = document.querySelector('input[aria-label="搜索当前目录"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(page.locator('ul > li')).toHaveCount(expectedRows);
  await expect(page.locator('ul > li').first()).toContainText('dir-');

  // 类型筛选：documents（目录被过滤掉，首行变成文件）
  const typeFilterMs = await page.evaluate(async () => {
    const select = document.querySelector('select[aria-label="按类型筛选"]') as HTMLSelectElement;
    const list = document.querySelector('ul') as HTMLElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    const t0 = performance.now();
    return await new Promise<number>((resolve) => {
      const done = () => {
        const items = document.querySelectorAll('ul > li');
        if (items.length > 0 && !(items[0].textContent ?? '').includes('dir-')) {
          observer.disconnect();
          resolve(performance.now() - t0);
        }
      };
      const observer = new MutationObserver(done);
      observer.observe(list, { childList: true, subtree: true, characterData: true });
      setter.call(select, 'documents');
      select.dispatchEvent(new Event('change', { bubbles: true }));
      done();
      setTimeout(() => {
        observer.disconnect();
        resolve(-1);
      }, 10_000);
    });
  });
  expect(typeFilterMs).toBeGreaterThanOrEqual(0);
  expect(typeFilterMs).toBeLessThan(20_000);

  // 切回全部类型
  await page.evaluate(() => {
    const select = document.querySelector('select[aria-label="按类型筛选"]') as HTMLSelectElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    setter.call(select, 'all');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(page.locator('ul > li')).toHaveCount(expectedRows);
  await expect(page.locator('ul > li').first()).toContainText('dir-');

  // 排序：size:desc → 首个文件行应是最大文件 file-(n-1)
  const biggest = `file-${padIndex(n - 1)}.`;
  const sortMs = await page.evaluate(async (expected) => {
    const select = document.querySelector('select[aria-label="排序方式"]') as HTMLSelectElement;
    const list = document.querySelector('ul') as HTMLElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    const t0 = performance.now();
    return await new Promise<number>((resolve) => {
      const done = () => {
        const items = document.querySelectorAll('ul > li');
        const firstFile = Array.from(items).find((li) => (li.textContent ?? '').includes('file-'));
        if (firstFile && (firstFile.textContent ?? '').includes(expected)) {
          observer.disconnect();
          resolve(performance.now() - t0);
        }
      };
      const observer = new MutationObserver(done);
      observer.observe(list, { childList: true, subtree: true, characterData: true });
      setter.call(select, 'size:desc');
      select.dispatchEvent(new Event('change', { bubbles: true }));
      done();
      setTimeout(() => {
        observer.disconnect();
        resolve(-1);
      }, 10_000);
    });
  }, biggest);
  expect(sortMs).toBeGreaterThanOrEqual(0);
  expect(sortMs).toBeLessThan(20_000);

  // 翻页（超过一页才渲染分页控件）
  let pageTurnMs = 0;
  let keyboardPageTurnMs = 0;
  if (n > PAGE_SIZE) {
    await expect(page.locator('button[aria-label="下一页"]')).toBeVisible();
    pageTurnMs = await page.evaluate(async () => {
      const btn = document.querySelector('button[aria-label="下一页"]') as HTMLButtonElement;
      btn.focus();
      const firstBefore = document.querySelector('ul > li')?.textContent ?? '';
      const list = document.querySelector('ul') as HTMLElement;
      const t0 = performance.now();
      return await new Promise<number>((resolve) => {
        const done = () => {
          const first = document.querySelector('ul > li');
          if (first && (first.textContent ?? '') !== firstBefore) {
            observer.disconnect();
            resolve(performance.now() - t0);
          }
        };
        const observer = new MutationObserver(done);
        observer.observe(list, { childList: true, subtree: true, characterData: true });
        btn.click();
        done();
        setTimeout(() => {
          observer.disconnect();
          resolve(-1);
        }, 10_000);
      });
    });
    expect(pageTurnMs).toBeGreaterThanOrEqual(0);
    expect(pageTurnMs).toBeLessThan(20_000);

    // 末页（200 项只有 2 页）时下一页禁用，焦点移到仍可用的上一页按钮；其余页保持在下页按钮上
    const expectedFocus = n === 200 ? '上一页' : '下一页';
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')), { timeout: 5_000 })
      .toBe(expectedFocus);

    // 键盘激活当前聚焦的分页按钮：200 项时回到第 1 页，其余推进到第 3 页
    const t0 = Date.now();
    await page.keyboard.press('Enter');
    keyboardPageTurnMs = Date.now() - t0;
    if (n === 200) {
      await expect(page.locator('ul > li').first()).toContainText('dir-');
      await expect(page.locator('body')).toContainText('第 1/2 页');
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')), { timeout: 5_000 })
        .toBe('下一页');
    } else {
      await expect(page.locator('body')).toContainText(`第 3/${Math.ceil(n / PAGE_SIZE)} 页`);
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')), { timeout: 5_000 })
        .toBe('下一页');
    }
    await expect(page.locator('ul > li')).toHaveCount(PAGE_SIZE);
  }

  const renderedRows = await page.locator('ul > li').count();
  expect(renderedRows).toBeLessThanOrEqual(PAGE_SIZE);

  return {
    entries: n,
    renderedRows,
    firstRenderMs: Math.round(firstRenderMs * 10) / 10,
    searchFilterMs: Math.round(searchFilterMs * 10) / 10,
    typeFilterMs: Math.round(typeFilterMs * 10) / 10,
    sortMs: Math.round(sortMs * 10) / 10,
    pageTurnMs: Math.round(pageTurnMs * 10) / 10,
    keyboardPageTurnMs,
  };
}

test('大目录 50/200/1000/5000 项的分页、筛选、排序与键盘焦点', async ({ context }, testInfo: TestInfo) => {
  test.slow();
  const results: PerfMetrics[] = [];
  for (const n of SIZES) {
    const page = await context.newPage();
    const metrics = await measureSize(page, n);
    results.push(metrics);
    console.log(`[file-list-perf] ${JSON.stringify(metrics)}`);
    await page.close();
  }
  testInfo.annotations.push({ type: 'file-list-perf', description: JSON.stringify(results) });
  expect(results).toHaveLength(SIZES.length);
});
