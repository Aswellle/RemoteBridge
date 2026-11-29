// 采集 Web 端视觉基线截图。
// 前置：relay 在 3002、web 生产构建在 3000、scripts/host-simulator.mjs 在运行
//（控制接口 http://127.0.0.1:4321/pin）。
//
// 用法：node scripts/visual/capture-web.mjs <输出目录>
// 截图参数固定为 deviceScaleFactor=1、zh-CN、reducedMotion=reduce，
// 并在截图前禁用动画，避免 framer-motion 过渡导致像素不稳定。
import { chromium } from 'playwright';
import fs from 'fs/promises';
import path from 'path';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const OUT = process.argv[2] || 'tests/visual-baseline/tailwind-v3/web';
const HOST_CTL = process.env.HOST_CTL || 'http://127.0.0.1:4321';

const manifest = {
  base: BASE,
  collectedAt: new Date().toISOString(),
  viewport: { desktop: '1440x900', mobile: '390x844' },
  deviceScaleFactor: 1,
  locale: 'zh-CN',
  screenshots: [],
};

const freezeCss = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    caret-color: transparent !important;
  }
`;

async function getPin() {
  const res = await fetch(`${HOST_CTL}/pin`);
  if (!res.ok) throw new Error(`host control /pin returned ${res.status}`);
  return (await res.json()).pin;
}

async function newContext(browser, viewport, theme) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    colorScheme: theme,
    reducedMotion: 'reduce',
    // 本地基线采集时 web:3000 与 relay:3002 不同源，生产 CSP 的 connect-src 'self'
    // 会拦截 API 配对；该选项仅作用于采集进程，不修改应用 CSP。
    bypassCSP: true,
  });
  await context.addInitScript((value) => {
    try {
      localStorage.setItem('theme', value);
    } catch {
      /* about:blank 等无 localStorage 的文档忽略 */
    }
  }, theme);
  return context;
}

async function settle(page) {
  await page.waitForLoadState('domcontentloaded');
  await page.evaluate(() => document.fonts.ready);
  await page.addStyleTag({ content: freezeCss });
  await page.waitForTimeout(700);
}

async function shot(page, name, { fullPage = false } = {}) {
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file, fullPage, animations: 'disabled', caret: 'hide' });
  manifest.screenshots.push({ name, file: path.basename(file), fullPage });
  console.log(`  captured ${name}`);
}

async function setTheme(page, theme) {
  await page.evaluate((value) => {
    localStorage.setItem('theme', value);
    document.documentElement.classList.toggle('light', value === 'light');
  }, theme);
  await page.waitForTimeout(200);
}

async function main() {
  const pin = await getPin();
  await fs.mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const consoleErrors = [];

  try {
    // ---- 未连接：landing / PIN 表单 / dashboard 保护 ----
    const darkContext = await newContext(browser, { width: 1440, height: 900 }, 'dark');
    const page = await darkContext.newPage();
    page.on('pageerror', (e) => consoleErrors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error' && !/hydration|favicon|404/i.test(m.text())) consoleErrors.push(m.text());
    });

    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.getByText('连接到远程电脑').waitFor({ timeout: 20000 });
    await settle(page);
    await shot(page, 'landing-dark-1440', { fullPage: true });

    await page.getByPlaceholder('XXXX-XXXX').fill('ABCD1234');
    await page.waitForTimeout(300);
    await shot(page, 'landing-pin-filled-dark-1440', { fullPage: true });

    await setTheme(page, 'light');
    await shot(page, 'landing-light-1440', { fullPage: true });
    await setTheme(page, 'dark');

    await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    await shot(page, 'dashboard-guard-dark-1440');
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('XXXX-XXXX').waitFor({ timeout: 15000 });

    // ---- 移动端 landing ----
    const mobileContext = await newContext(browser, { width: 390, height: 844 }, 'dark');
    const mobile = await mobileContext.newPage();
    await mobile.goto(BASE, { waitUntil: 'domcontentloaded' });
    await mobile.getByText('连接到远程电脑').waitFor({ timeout: 20000 });
    await settle(mobile);
    await shot(mobile, 'landing-dark-390', { fullPage: true });
    await mobileContext.close();

    // ---- 配对并采集 dashboard 各页 ----
    await page.getByPlaceholder('XXXX-XXXX').fill(pin);
    await page.waitForTimeout(300);
    await page.getByRole('button', { name: '连接' }).click();
    await page.waitForURL('**/dashboard', { timeout: 20000 });
    await settle(page);
    await page.waitForTimeout(1200);
    await shot(page, 'dashboard-dark-1440');

    await setTheme(page, 'light');
    await shot(page, 'dashboard-light-1440');
    await setTheme(page, 'dark');

    // 文件浏览 + 预览弹窗
    await page.getByRole('link', { name: '文件浏览', exact: true }).click();
    await page.waitForURL('**/dashboard/files', { timeout: 15000 });
    await settle(page);
    await page.getByText('e2e-fixtures').first().waitFor({ timeout: 15000 });
    await page.getByText('e2e-fixtures').first().click();
    await page.getByText('readme.txt').first().waitFor({ timeout: 15000 });
    await shot(page, 'files-dark-1440');
    await page.getByText('readme.txt').first().click();
    await page.getByRole('dialog').waitFor({ timeout: 15000 });
    await settle(page);
    await shot(page, 'preview-text-dark-1440');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    // 消息 + 发送文件对话框（选择文件即打开确认框）
    await page.getByRole('link', { name: '消息', exact: true }).click();
    await page.waitForURL('**/dashboard/messages', { timeout: 15000 });
    await settle(page);
    await shot(page, 'messages-dark-1440');
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByTitle('发送文件').click(),
    ]);
    await chooser.setFiles({
      name: 'visual-fixture.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('RemoteBridge visual baseline fixture\n'),
    });
    await page.getByRole('dialog', { name: '发送文件' }).waitFor({ timeout: 15000 });
    // 等待上传目录查询/同名预检的 5s 超时走完，截取稳定态而不是“检查中”
    await page.waitForTimeout(5500);
    await settle(page);
    await shot(page, 'upload-dialog-dark-1440');
    await page.getByRole('button', { name: '关闭' }).click();
    await page.waitForTimeout(300);

    // 安全审计
    await page.getByRole('link', { name: '安全审计', exact: true }).click();
    await page.waitForURL('**/dashboard/security', { timeout: 15000 });
    await settle(page);
    await shot(page, 'security-dark-1440');

    // 设置
    await page.getByRole('link', { name: '设置', exact: true }).click();
    await page.waitForURL('**/dashboard/settings', { timeout: 15000 });
    await settle(page);
    await shot(page, 'settings-dark-1440');

    // 移动端 dashboard：复用已配对会话
    const state = await darkContext.storageState();
    const mobilePaired = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      bypassCSP: true,
      storageState: state,
    });
    await mobilePaired.addInitScript(() => {
      try {
        localStorage.setItem('theme', 'dark');
      } catch {
        /* ignore */
      }
    });
    const mobilePage = await mobilePaired.newPage();
    await mobilePage.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' });
    await settle(mobilePage);
    await mobilePage.waitForTimeout(1200);
    await shot(mobilePage, 'dashboard-dark-390');
    await mobilePaired.close();

    await darkContext.close();
  } finally {
    await browser.close();
  }

  manifest.consoleErrors = consoleErrors;
  await fs.writeFile(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

  if (consoleErrors.length > 0) {
    console.error(`console errors: ${consoleErrors.slice(0, 5).join(' | ')}`);
    process.exitCode = 1;
  }
  console.log(`\n${manifest.screenshots.length} screenshots -> ${OUT}`);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
