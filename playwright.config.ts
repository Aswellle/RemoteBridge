import { defineConfig, devices } from '@playwright/test';

/**
 * 无障碍与视觉冒烟的浏览器端测试。
 *
 * 覆盖 vitest 覆盖不到的部分：真实浏览器里的 axe-core 规则（颜色对比度需要
 * 计算渲染后的像素，happy-dom 无法给出）与双主题截图。
 *
 * 这些页面在没有 Relay/Host 的情况下也能渲染到「未连接」状态，因此不需要
 * 起后端；`webServer` 只负责把 Next.js 拉起来。
 */
const PORT = Number(process.env.E2E_PORT || 3100);

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: `pnpm --filter @remotebridge/web exec next dev --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
