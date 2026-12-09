import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-desktop-smoke-'));
const executablePath = path.resolve('apps/desktop/release/win-unpacked/RemoteBridge.exe');
const app = await electron.launch({
  executablePath,
  args: [`--user-data-dir=${userData}`, '--no-sandbox'],
  timeout: 60000,
});
const window = await app.firstWindow({ timeout: 60000 });
await window.waitForLoadState('domcontentloaded');
const title = await window.title();
const body = (await window.locator('body').innerText()).slice(0, 300);
console.log('TITLE', title);
console.log('BODY', body.replace(/\s+/g, ' ').slice(0, 200));
console.log('VERSION', await app.evaluate(async ({ app }) => app.getVersion()));
await app.close();
fs.rmSync(userData, { recursive: true, force: true });
