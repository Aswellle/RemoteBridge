import { expect, test, type Page } from '@playwright/test';
import {
  collectAxeViolations,
  openDesktopRenderer,
} from './desktop-renderer-fixture';

/**
 * Desktop renderer 浏览器无障碍与键盘冒烟（RB-UX-023）。
 *
 * 通过 `desktop-renderer-fixture` 在真实 Chromium 中加载 renderer 构建并用
 * mock `window.electronAPI` 提供主进程数据，覆盖各主要页面、首次启动弹窗、
 * 吊销确认框与更新横幅的双主题 axe 扫描和键盘流程。
 *
 * 局限：这里验证的是 renderer DOM/CSS/键盘行为，IPC 全部是 mock；
 * 真实 Electron 主进程/Preload 的 IPC 行为仍由 desktop vitest 与实机联调覆盖，
 * 不能把这里的通过当作真实主进程验收。
 */

const THEMES = [
  { name: 'dark', apply: null },
  { name: 'light', apply: 'light' as const },
];

async function setTheme(page: Page, theme: string | null) {
  await page.evaluate(async (mode) => {
    const root = document.documentElement;
    if (mode === 'light') root.classList.add('light');
    else root.classList.remove('light');
    // 等颜色过渡动画结束再扫描，避免采样到主题切换中的中间色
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

async function runAxe(page: Page, context: string) {
  const violations = await collectAxeViolations(page);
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

async function assertThemesClean(page: Page, context: string) {
  for (const theme of THEMES) {
    await setTheme(page, theme.apply);
    await runAxe(page, `${context}（${theme.name}）`);
  }
}

/** 校验唯一 H1、标题层级不跳级，且 H1 字号不小于同页最大的 H2 */
async function expectHeadingOutline(page: Page, title: string) {
  const headings = await page.evaluate(() =>
    [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].map((el) => ({
      level: Number(el.tagName[1]),
      text: (el.textContent ?? '').trim(),
      size: parseFloat(getComputedStyle(el).fontSize),
    })),
  );
  const h1s = headings.filter((h) => h.level === 1);
  expect(h1s.map((h) => h.text), '页面应只有一个 H1 且为页面标题').toHaveLength(1);
  expect(h1s[0].text).toContain(title);
  for (let i = 1; i < headings.length; i += 1) {
    const prev = headings[i - 1];
    const cur = headings[i];
    expect(
      cur.level - prev.level,
      `标题层级跳级: ${prev.text}(h${prev.level}) → ${cur.text}(h${cur.level})`,
    ).toBeLessThanOrEqual(1);
  }
  const maxH2 = Math.max(0, ...headings.filter((h) => h.level === 2).map((h) => h.size));
  expect(h1s[0].size, `H1(${h1s[0].size}px) 小于 H2(${maxH2}px)`).toBeGreaterThanOrEqual(maxH2);
}

async function clickNav(page: Page, label: string) {
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('button', { name: new RegExp(`^${label}`) })
    .click();
}

test.describe('desktop renderer (mock electronAPI) accessibility', () => {
  test('主内容区唯一且跳到主要内容链接可用', async ({ page }) => {
    await openDesktopRenderer(page);
    await expect(page.locator('main')).toHaveCount(1);
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur?.();
    });
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: '跳到主要内容' });
    await expect(skip).toBeFocused();
    await expect(skip).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.locator('main#main-content')).toBeFocused();
  });

  test('连接状态页：双主题 axe 与键盘主导航', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page);
    await expect(page.getByText('主机已就绪，可远程访问')).toBeVisible();
    await expect(page.getByRole('button', { name: '生成连接码' })).toBeVisible();
    await expectHeadingOutline(page, '连接状态');
    await assertThemesClean(page, '连接状态页');

    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur?.();
    });
    const expected = ['连接状态', '共享目录', '已连接客户端', '消息中心', '安全审计', '设置'];
    const reached: string[] = [];
    for (let i = 0; i < 20 && reached.length < expected.length; i += 1) {
      await page.keyboard.press('Tab');
      const item = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return {
          tag: el?.tagName ?? '',
          text: (el?.textContent ?? '').trim(),
          inNav: Boolean(el?.closest('nav[aria-label="主导航"]')),
        };
      });
      if (item.tag === 'BUTTON' && item.inNav) {
        const matched = expected.find((label) => item.text.startsWith(label));
        if (matched && !reached.includes(matched)) reached.push(matched);
      }
    }
    expect(reached, 'Tab 键应按顺序到达全部主导航按钮').toEqual(expected);

    // 焦点停在「设置」上，Enter 激活并切换到设置页
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: '通用', exact: true })).toBeVisible();
    await expect(page.getByRole('complementary', { name: '设置导航' })).toBeVisible();
  });

  test('共享目录页：双主题 axe', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page);
    await clickNav(page, '共享目录');
    await expect(page.getByText('团队文档', { exact: true })).toBeVisible();
    await expect(page.getByText('D:\\Shared\\Media', { exact: true })).toBeVisible();
    await expectHeadingOutline(page, '共享目录');
    await assertThemesClean(page, '共享目录页');
  });

  test('已连接客户端页：双主题 axe 与视图标签键盘切换', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page);
    await clickNav(page, '已连接客户端');
    await expect(page.getByText('办公室电脑', { exact: true })).toBeVisible();
    await expect(page.getByText('离线设备', { exact: true })).toBeVisible();
    await expectHeadingOutline(page, '已连接客户端');
    await assertThemesClean(page, '已连接客户端页');

    const clientsTab = page.getByRole('tab', { name: /客户端列表/ });
    const logsTab = page.getByRole('tab', { name: /活动日志/ });
    await clientsTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(logsTab).toHaveAttribute('aria-selected', 'true');
    await expect(logsTab).toBeFocused();
    await expect(page.getByText('D:\\Shared\\docs\\report.pdf', { exact: true })).toBeVisible();
    await assertThemesClean(page, '活动日志视图');
  });

  test('吊销确认框：双主题 axe、初始焦点与 Escape 归还焦点', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page);
    await clickNav(page, '已连接客户端');
    await expect(page.getByText('办公室电脑', { exact: true })).toBeVisible();
    const trigger = page.getByRole('button', { name: '吊销', exact: true }).first();
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: '吊销「办公室电脑」的会话？' });
    await expect(dialog).toBeVisible();
    const cancel = dialog.getByRole('button', { name: '取消' });
    await expect(cancel).toBeFocused();
    await assertThemesClean(page, '吊销确认框');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('消息中心页：双主题 axe 与键盘 Enter 发送', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page);
    await clickNav(page, '消息中心');
    await expect(page.getByText('你好，请帮我确认文件。', { exact: true })).toBeVisible();
    await expect(page.getByText('季度报告.pdf', { exact: true })).toBeVisible();
    await expect(page.locator('main')).toHaveCount(1);
    await expectHeadingOutline(page, '办公室电脑');
    await assertThemesClean(page, '消息中心页');

    const input = page.getByPlaceholder('输入消息…');
    await input.fill('键盘发送测试');
    await input.press('Enter');
    await expect(page.getByText('键盘发送测试', { exact: true })).toBeVisible();
    await expect(page.getByText('已提交', { exact: true })).toBeVisible();
    await expect(input).toHaveValue('');
    await assertThemesClean(page, '消息中心（发送后）');
  });

  test('安全审计页：双主题 axe', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page);
    await clickNav(page, '安全审计');
    await expect(page.getByText('共 3 条记录', { exact: true })).toBeVisible();
    // 过滤下拉里也有同名 option（不可见），只断言表格中的可见徽标
    await expect(page.locator('table').getByText('路径访问被阻止').first()).toBeVisible();
    await expectHeadingOutline(page, '安全审计日志');
    await assertThemesClean(page, '安全审计页');
  });

  test('设置页各分组：双主题 axe 与开关键盘操作', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page);
    await clickNav(page, '设置');
    const nav = page.getByRole('complementary', { name: '设置导航' });
    await expect(nav).toBeVisible();

    for (const section of ['通用', '外观', '连接', '文件处理', '关于', '本地 Relay']) {
      await nav.getByRole('button', { name: section, exact: true }).click();
      await expect(page.getByRole('heading', { name: section, exact: true })).toBeVisible();
      await expect(page.locator('main')).toHaveCount(1);
      await expectHeadingOutline(page, section);
      if (section === '连接') {
        const privacy = page.getByRole('button', { name: /隐私与 P2P 说明/ });
        await expect(privacy).toBeVisible();
        const decoration = await privacy.evaluate((el) => getComputedStyle(el).textDecorationLine);
        expect(decoration).toContain('underline');
      }
      await assertThemesClean(page, `设置-${section}`);
    }

    await nav.getByRole('button', { name: '通用', exact: true }).click();
    const autoStart = page.getByRole('switch', { name: '开机自启' });
    await expect(autoStart).toHaveAttribute('aria-checked', 'false');
    await autoStart.focus();
    await page.keyboard.press('Space');
    await expect(autoStart).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('开机自启已保存并立即生效')).toBeVisible();
  });

  test('首次启动引导：双主题 axe 与焦点圈闭', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page, { firstLaunch: true, connected: false });
    const dialog = page.getByRole('dialog', { name: '欢迎使用 RemoteBridge' });
    await expect(dialog).toBeVisible();
    const goSettings = dialog.getByRole('button', { name: '去设置配置连接' });
    const later = dialog.getByRole('button', { name: '稍后' });
    await expect(goSettings).toBeFocused();
    await assertThemesClean(page, '首次启动引导');

    await page.keyboard.press('Tab');
    await expect(later).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(goSettings).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('首次启动时已连接 Relay 不弹出引导', async ({ page }) => {
    await openDesktopRenderer(page, { firstLaunch: true, connected: true });
    await expect(page.getByRole('dialog', { name: '欢迎使用 RemoteBridge' })).toBeHidden();
    await expect(page.getByRole('heading', { name: '连接状态', exact: true })).toBeVisible();
  });

  test('更新横幅：双主题 axe', async ({ page }) => {
    test.slow();
    await openDesktopRenderer(page, {
      updateStatus: { state: 'available', version: '3.1.0', releaseNotes: '' },
    });
    await expect(page.getByText('发现新版本')).toBeVisible();
    await assertThemesClean(page, '更新横幅');
  });
});
