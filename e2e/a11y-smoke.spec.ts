import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { readFileSync } from 'node:fs';

/**
 * 无障碍冒烟：在真实 Chromium 里跑 axe-core。
 *
 * 与 vitest 的 DOM 断言互补——axe 能计算渲染后的颜色对比度、校验 ARIA 角色
 * 合法性，这些在 happy-dom 里无法得出真实结论。
 *
 * 检查范围限定为 critical / serious：moderate 及以下包含大量「建议」类规则，
 * 全量清零会让这个测试变成噪音源，反而没人看。
 */

const AXE_SOURCE = readFileSync(
  path.join(process.cwd(), 'node_modules', 'axe-core', 'axe.min.js'),
  'utf8',
);

interface AxeViolation {
  id: string;
  impact: string | null;
  help: string;
  nodes: Array<{ target: string[]; html: string }>;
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
    targets: v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
  }));
  expect(summary, `${context} 存在严重无障碍问题`).toEqual([]);
}

/** 两套主题分别截图：浅色由 <html class="light"> 控制（见 globals.css） */
const THEMES = [
  { name: 'dark', apply: null },
  { name: 'light', apply: 'light' as const },
];

async function setTheme(page: Page, theme: string | null) {
  await page.evaluate((mode) => {
    const root = document.documentElement;
    if (mode === 'light') root.classList.add('light');
    else root.classList.remove('light');
  }, theme);
}

test.describe('accessibility smoke', () => {
  test('connect page has no critical or serious violations', async ({ page }) => {
    for (const theme of THEMES) {
      await page.goto('/');
      await setTheme(page, theme.apply);
      await page.waitForLoadState('networkidle');
      await runAxe(page, `连接页（${theme.name}）`);
    }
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
