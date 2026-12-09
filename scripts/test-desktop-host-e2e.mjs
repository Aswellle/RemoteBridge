import { _electron as electron, chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-desktop-e2e-'));
const app = await electron.launch({
  executablePath: path.resolve('apps/desktop/release/win-unpacked/RemoteBridge.exe'),
  args: [`--user-data-dir=${userData}`, '--no-sandbox'],
  timeout: 60000,
});
const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState('domcontentloaded');
await win.getByText('已连接', { exact: false }).first().waitFor({ timeout: 60000 });
await win.getByRole('button', { name: /关闭|稍后/ }).first().click().catch(() => {});
console.log('HOST VERSION', await app.evaluate(async ({ app }) => app.getVersion()));

const fixture = path.resolve('scripts/.e2e-fixtures');
const addResult = await win.evaluate(async (dir) => window.electronAPI.addDirectory(dir), fixture);
console.log('ADD DIR', JSON.stringify(addResult));

await win.getByRole('button', { name: '连接状态' }).click();
await win.getByRole('button', { name: '生成连接码' }).click();
await win.waitForSelector('text=连接码已就绪', { timeout: 15000 });
const parts = await win.locator('span.text-3xl.font-mono').allTextContents();
const pin = parts.join('').replace(/[^A-Z0-9]/gi, '');
console.log('PIN', pin);

const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://localhost:3000', { waitUntil: 'domcontentloaded' });
await page.getByPlaceholder('XXXX-XXXX').fill(pin.toLowerCase());
await page.getByRole('button', { name: '连接' }).click();
await page.waitForFunction(() => location.pathname.startsWith('/dashboard'), { timeout: 20000 });
console.log('WEB CONNECTED');
await page.getByRole('link', { name: /文件/ }).first().click();
await page.waitForSelector('text=共享目录', { timeout: 10000 });
const fixtureName = path.basename(fixture);
await page.getByText(fixtureName, { exact: false }).first().click();
await page.waitForTimeout(800);
console.log('FILES', (await page.locator('body').innerText()).slice(0, 400).replace(/\s+/g, ' '));
await page.getByText('readme.txt', { exact: false }).first().click();
await page.waitForTimeout(1500);
const modal = await page.locator('[role="dialog"]').innerText().catch(() => 'NO MODAL');
console.log('MODAL', modal.replace(/\s+/g, ' ').slice(0, 300));
const downloadPromise = page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
await page.getByRole('button', { name: '下载文件', exact: true }).click({ noWaitAfter: true }).catch(() => {});
const download = await downloadPromise;
console.log('DOWNLOAD', download ? download.suggestedFilename() : 'none');
console.log('ERRORS', errors.slice(0, 3));
await browser.close();
await app.close();
fs.rmSync(userData, { recursive: true, force: true });
