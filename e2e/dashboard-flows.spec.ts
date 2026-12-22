import { expect, test } from '@playwright/test';
import { mockRest, mockWs, openConnected, openMobileConnected, seedSession, waitForFrame } from './support';

/**
 * 仪表盘交互流程的浏览器端 E2E。
 *
 * 与 `a11y-smoke.spec.ts` 互补：那边只检查「页面能渲染且无障碍合规」，
 * 这里验证近期新增的交互语义——消息 outbox 的三段式投递状态、对端消息的
 * 送达确认、消息列表的滚动粘性，以及设置页的下载暂存面板。
 *
 * 不依赖真实 Relay/Host：`page.route` 接管 REST，`page.routeWebSocket`
 * 接管 WS。这样每条用例都能确定性地驱动状态迁移，也不会因为网络抖动变红。
 * 真实链路（真 Relay + 真 Host）由 `scripts/` 下的联调脚本覆盖。
 */

test.describe('messages — outbox 投递状态', () => {
  test('sending a message walks 待发送 → 已保存 → 已送达', async ({ page }) => {
    await seedSession(page);
    await mockRest(page);
    const ws = await mockWs(page);

    await openConnected(page, '/dashboard/messages');
    const socket = await ws.route;

    await page.getByLabel('消息输入').fill('hello outbox');
    // exact: 侧栏还有「发送文件」按钮，模糊匹配会命中两个
    await page.getByRole('button', { name: '发送', exact: true }).click();

    // 发出即入本地 outbox，此时还没有服务端确认
    await expect(page.getByText('hello outbox', { exact: true })).toBeVisible();
    await expect(page.getByText('待发送', { exact: true })).toBeVisible();

    // 发出去的帧必须带幂等键（与消息 id 相同），服务端据此去重
    const frame = await waitForFrame(ws.sent, 'MSG_TEXT');
    expect(frame.payload?.idempotencyKey).toBe(frame.id);

    // Relay 落库成功后回 MSG_ACCEPTED
    await socket.send(
      JSON.stringify({
        id: 'accepted-1',
        type: 'MSG_ACCEPTED',
        payload: { messageId: frame.id, seq: 7, acceptedAt: Date.now() },
        timestamp: Date.now(),
      }),
    );
    await expect(page.getByText('已保存', { exact: true })).toBeVisible({ timeout: 5_000 });

    // 对端本地持久化后回 MSG_DELIVERY_RECEIPT
    await socket.send(
      JSON.stringify({
        id: 'receipt-1',
        type: 'MSG_DELIVERY_RECEIPT',
        payload: { messageId: frame.id, deliveredAt: Date.now() },
        timestamp: Date.now(),
      }),
    );
    await expect(page.getByText('已送达', { exact: true })).toBeVisible({ timeout: 5_000 });
  });

  test('an inbound host message is acknowledged back to the relay', async ({ page }) => {
    await seedSession(page);
    await mockRest(page);
    const ws = await mockWs(page);

    await openConnected(page, '/dashboard/messages');
    const socket = await ws.route;

    await socket.send(
      JSON.stringify({
        id: 'host-msg-1',
        type: 'MSG_TEXT',
        payload: { content: 'from the host', messageId: 'host-msg-1', senderType: 'host', seq: 9 },
        timestamp: Date.now(),
      }),
    );

    await expect(page.getByText('from the host', { exact: true })).toBeVisible({ timeout: 5_000 });

    // 收到对端消息后必须回 MSG_DELIVERED，否则发送端永远停在「已保存」
    const ack = await waitForFrame(ws.sent, 'MSG_DELIVERED');
    expect(ack.payload?.messageId).toBe('host-msg-1');
  });

  test('a new message does not pull the view back down when the user scrolled up', async ({ page }) => {
    await seedSession(page);
    // 先铺满历史，保证列表可滚动
    await mockRest(page, {
      history: Array.from({ length: 60 }, (_, i) => ({
        id: `hist-${i}`,
        content: `历史消息 ${i}`,
        direction: 'host_to_client',
        type: 'text',
        createdAt: Math.floor(Date.now() / 1000) - (60 - i),
      })),
    });
    const ws = await mockWs(page);

    await openConnected(page, '/dashboard/messages');
    const socket = await ws.route;
    const log = page.getByRole('log', { name: '消息列表' });
    await expect(log.getByText('历史消息 59', { exact: true })).toBeVisible({ timeout: 5_000 });

    // 用户向上翻到历史顶部。
    // 先等历史加载触发的平滑滚动停下：程序化设置 scrollTop 取消不了进行中的
    // 平滑动画，并行跑（时序更快）时会把它当成偶发失败。真实滚轮手势会取消
    // 动画，也更贴近这条用例要覆盖的用户行为。
    await expect
      .poll(async () => {
        const first = await log.evaluate((el) => el.scrollTop);
        await page.waitForTimeout(100);
        const second = await log.evaluate((el) => el.scrollTop);
        return Math.abs(first - second) < 1;
      }, { timeout: 10_000 })
      .toBe(true);

    await log.hover();
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, -2000);
        return log.evaluate((el) => el.scrollTop);
      }, { timeout: 10_000 })
      .toBeLessThan(4);
    const before = await log.evaluate((el) => el.scrollTop);
    expect(before).toBeLessThan(4);

    await socket.send(
      JSON.stringify({
        id: 'new-msg-1',
        type: 'MSG_TEXT',
        payload: { content: '新到达的消息', messageId: 'new-msg-1', senderType: 'host' },
        timestamp: Date.now(),
      }),
    );
    await expect(log.getByText('新到达的消息', { exact: true })).toBeVisible({ timeout: 5_000 });

    // 滚动位置必须留在用户原处，不能被新消息拽回底部
    const after = await log.evaluate((el) => el.scrollTop);
    expect(Math.abs(after - before)).toBeLessThanOrEqual(4);
  });
});

test.describe('settings — 下载暂存面板', () => {
  test('shows the staging section with a disabled clear button when nothing is staged', async ({ page }) => {
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);

    await openConnected(page, '/dashboard/settings');

    await expect(page.getByRole('heading', { name: '下载暂存' })).toBeVisible({ timeout: 10_000 });
    // 没有暂存时清理按钮禁用，避免用户点了个什么都不会发生的按钮
    await expect(page.getByRole('button', { name: '清理下载暂存' })).toBeDisabled();
    // 面板要说明暂存的 TTL 语义，否则用户不知道这些字节会自己消失
    await expect(page.getByText(/小时未更新的暂存会自动清理/)).toBeVisible();
  });
});

test.describe('navigation — 移动端抽屉', () => {
  // 抽屉只在 lg 断点以下出现
  test.use({ viewport: { width: 420, height: 860 } });

  test('Escape closes the drawer and returns focus to the hamburger', async ({ page }) => {
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);

    await openMobileConnected(page, '/dashboard/messages');

    const hamburger = page.getByRole('button', { name: '打开导航菜单' });
    await expect(hamburger).toHaveAttribute('aria-expanded', 'false');
    await hamburger.click();

    const drawer = page.getByRole('dialog', { name: '导航菜单' });
    await expect(drawer).toBeVisible();
    await expect(hamburger).toHaveAttribute('aria-expanded', 'true');
    // 打开后焦点移入抽屉，键盘用户不会被留在遮罩后面的页面上
    await expect(drawer).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(drawer).toBeHidden();
    await expect(hamburger).toHaveAttribute('aria-expanded', 'false');
    // 关闭后焦点回到汉堡按钮，否则键盘用户要从头 Tab 一遍
    await expect(hamburger).toBeFocused();
  });

  test('a nav link inside the drawer navigates and closes it', async ({ page }) => {
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);

    await openMobileConnected(page, '/dashboard/messages');
    await page.getByRole('button', { name: '打开导航菜单' }).click();

    const drawer = page.getByRole('dialog', { name: '导航菜单' });
    await drawer.getByRole('link', { name: '设置' }).click();

    await expect(page).toHaveURL(/\/dashboard\/settings$/);
    await expect(drawer).toBeHidden();
  });

  test('Tab and Shift+Tab cycle inside the drawer while the page behind is inert', async ({ page }) => {
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);

    await openMobileConnected(page, '/dashboard/messages');

    const hamburger = page.getByRole('button', { name: '打开导航菜单' });
    await hamburger.click();

    const drawer = page.getByRole('dialog', { name: '导航菜单' });
    await expect(drawer).toBeVisible();
    await expect(drawer).toBeFocused();

    // 抽屉打开时背景（主内容区与汉堡按钮容器）不可聚焦、不可交互
    await expect
      .poll(() => page.evaluate(() => document.querySelector('main')?.hasAttribute('inert') ?? false))
      .toBe(true);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const trigger = document.querySelector('[aria-controls="mobile-nav-drawer"]');
          return trigger?.parentElement?.hasAttribute('inert') ?? false;
        }),
      )
      .toBe(true);
    const backgroundFocusBlocked = await page.evaluate(() => {
      const background = document.querySelector('main button, main a, main input') as HTMLElement | null;
      if (!background) return true;
      background.focus();
      const drawerEl = document.getElementById('mobile-nav-drawer');
      return !!drawerEl && !!document.activeElement && drawerEl.contains(document.activeElement);
    });
    expect(backgroundFocusBlocked).toBe(true);

    const focusables = drawer.locator('a[href], button:not([disabled])');
    const count = await focusables.count();
    expect(count).toBeGreaterThan(1);
    const closeButton = drawer.getByRole('button', { name: '关闭导航菜单' });
    const lastFocusable = focusables.nth(count - 1);

    // 焦点仍在抽屉容器上时按 Shift+Tab，应进入最后一项而不是遮罩后的页面
    await page.keyboard.press('Shift+Tab');
    await expect(lastFocusable).toBeFocused();

    // 最后一项 Tab 回到首项（关闭按钮，读屏可读出名称）
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();

    // 首项 Shift+Tab 回到最后一项
    await page.keyboard.press('Shift+Tab');
    await expect(lastFocusable).toBeFocused();

    // 从首项开始正向 Tab 完整一圈，焦点始终留在抽屉内并最终回到首项
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();
    for (let i = 0; i < count; i += 1) {
      await page.keyboard.press('Tab');
      const focusInsideDrawer = await page.evaluate(() => {
        const drawerEl = document.getElementById('mobile-nav-drawer');
        return !!drawerEl && !!document.activeElement && drawerEl.contains(document.activeElement);
      });
      expect(focusInsideDrawer).toBe(true);
    }
    await expect(closeButton).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(hamburger).toBeFocused();
    await expect
      .poll(() => page.evaluate(() => document.querySelector('main')?.hasAttribute('inert') ?? false))
      .toBe(false);

    // 打开抽屉后把窗口放大到桌面断点：抽屉自动关闭，主内容区恢复可交互
    await hamburger.click();
    await expect(drawer).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.querySelector('main')?.hasAttribute('inert') ?? false))
      .toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(drawer).toBeHidden();
    await expect
      .poll(() => page.evaluate(() => document.querySelector('main')?.hasAttribute('inert') ?? false))
      .toBe(false);
  });
});
