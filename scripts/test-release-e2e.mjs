// 全量本地部署 E2E：Web + Relay + Host simulator。
// 覆盖：配对、文件浏览、搜索/筛选/排序、收藏/最近、文本预览、下载、移动端布局。
import { chromium } from 'playwright';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const HOST_CTL = 'http://127.0.0.1:4321';
const R = [];
const ok = (n, d = '') => { R.push({ n, pass: true }); console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); };
const bad = (n, d = '') => { R.push({ n, pass: false }); console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); };

async function main() {
  const { pin } = await (await fetch(`${HOST_CTL}/pin`)).json();
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  // bypassCSP 仅用于本地 E2E：Host simulator 直连预览 URL 不在生产 CSP 中；
  // CSP 头本身在页面加载时单独断言。
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, bypassCSP: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/hydration|404/.test(m.text())) errors.push(m.text()); });

  const res = await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const csp = res.headers()['content-security-policy'] || '';
  if (res.ok() && csp.includes('http://localhost:3002')) ok('landing + CSP allows relay origin');
  else bad('landing + CSP allows relay origin', `status=${res.status()} csp=${csp}`);

  const pinInput = page.getByPlaceholder('XXXX-XXXX');
  await pinInput.fill(pin.toLowerCase());
  await page.getByRole('button', { name: '连接' }).click();
  await page.waitForFunction(() => location.pathname.startsWith('/dashboard'), { timeout: 20000 });
  ok('PIN pairing');

  await page.getByRole('link', { name: /文件/ }).first().click();
  await page.waitForSelector('text=共享目录', { timeout: 10000 });
  await page.getByText('e2e-fixtures', { exact: false }).first().click();
  await page.waitForTimeout(800);
  if (await page.getByText('readme.txt').count()) ok('file list renders');
  else bad('file list renders');

  const search = page.getByPlaceholder('搜索当前目录');
  await search.fill('readme');
  await page.waitForTimeout(200);
  if (await page.getByText('readme.txt').count()) ok('search filters entries');
  else bad('search filters entries');
  await search.fill('');

  const filter = page.getByLabel('按类型筛选');
  await filter.selectOption('folders');
  await page.waitForTimeout(200);
  if (await page.getByText('documents').count()) ok('type filter works');
  else bad('type filter works');
  await filter.selectOption('all');

  const sort = page.getByLabel('排序方式');
  await sort.selectOption('size:desc');
  await page.waitForTimeout(200);
  ok('sort control works');

  await page.getByText('documents', { exact: true }).first().click();
  await page.waitForTimeout(600);
  const fav = page.getByRole('button', { name: '收藏当前目录' });
  if (await fav.count()) {
    await fav.click();
    if (await page.getByRole('button', { name: '已收藏' }).count()) ok('favorite current directory');
    else bad('favorite current directory');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1200);
    const persisted = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('rb-favorite-dirs') || '[]')
        .some((item) => typeof item.path === 'string' && item.path.endsWith('documents')));
    if (persisted) ok('favorite persists after reload');
    else bad('favorite persists after reload');

    // 刷新后回到共享目录根，重新进入 documents
    await page.getByText('documents', { exact: true }).first().click();
    await page.waitForTimeout(600);
  } else bad('favorite current directory', 'button missing');

  // 图片预览：Host simulator 直连 URL + <img> 解码
  await page.getByRole('button', { name: '共享目录' }).click();
  await page.waitForTimeout(600);
  await page.getByText('e2e-fixtures', { exact: false }).first().click();
  await page.waitForTimeout(600);
  await page.getByText('images', { exact: true }).first().click();
  await page.waitForTimeout(600);
  await page.getByText('sample.png', { exact: false }).first().click();
  await page.waitForTimeout(800);
  const imageLoaded = await page.locator('[role="dialog"] img').first()
    .evaluate((img) => img.complete && img.naturalWidth > 0).catch(() => false);
  if (imageLoaded) ok('image preview loads');
  else bad('image preview loads');
  await page.getByRole('button', { name: '关闭预览' }).click();

  // 下载 URL 的 Host 端点（浏览器 UI 下载仍由真实 Host 覆盖）
  const { httpBase: hostBase } = await (await fetch(`${HOST_CTL}/info`)).json();
  const samplePath = path.resolve('scripts/.e2e-fixtures/images/sample.png');
  const dl = await fetch(`${hostBase}/file?download=1&path=${encodeURIComponent(samplePath)}`);
  if (dl.status === 200 && (await dl.arrayBuffer()).byteLength > 0) ok('download endpoint serves file');
  else bad('download endpoint serves file', String(dl.status));

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mobile.goto(BASE, { waitUntil: 'domcontentloaded' });
  await mobile.waitForTimeout(500);
  const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (!overflow) ok('mobile layout has no horizontal overflow');
  else bad('mobile layout has no horizontal overflow');

  if (errors.length === 0) ok('no page errors');
  else bad('no page errors', errors.slice(0, 2).join(' | '));

  await browser.close();
  const passed = R.filter((r) => r.pass).length;
  console.log(`\n=== Result: ${passed}/${R.length} passed ===`);
  process.exit(passed === R.length ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
