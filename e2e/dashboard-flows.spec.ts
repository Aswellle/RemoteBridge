import { expect, test, type Page } from '@playwright/test';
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
        sessionId: 'e2e-session-0001',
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

    // 翻历史期间到达的新消息通过浮动按钮提示，点击后回到底部并清除提示
    const jump = page.getByRole('button', { name: /有新消息（\d+ 条），跳到最新/ });
    await expect(jump).toBeVisible();
    await expect(jump).toContainText('有新消息（1 条）');
    await jump.click();
    await expect(jump).toHaveCount(0);
    await expect
      .poll(async () => log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeLessThanOrEqual(4);
  });
});

test.describe('messages — 移动端输入区', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test.beforeEach(async ({ page }) => {
    // Next.js 开发态浮标停在左下角，小视口下会盖住底部左侧的附件按钮
    await page.addInitScript(() => {
      const style = document.createElement('style');
      style.textContent = 'nextjs-portal { display: none !important; }';
      document.addEventListener('DOMContentLoaded', () => document.head.appendChild(style));
    });
  });

  test('输入区贴合安全区，软键盘弹出时消息页收缩到键盘上方', async ({ page }) => {
    await page.addInitScript(() => {
      // 模拟 iOS Safari 软键盘：只缩小 visualViewport，布局视口保持不变
      const listeners = new Map<string, Set<() => void>>();
      const state = { height: window.innerHeight, offsetTop: 0 };
      const fake = {
        get height() {
          return state.height;
        },
        get width() {
          return window.innerWidth;
        },
        get offsetTop() {
          return state.offsetTop;
        },
        get offsetLeft() {
          return 0;
        },
        get scale() {
          return 1;
        },
        addEventListener(type: string, listener: () => void) {
          const set = listeners.get(type) ?? new Set<() => void>();
          set.add(listener);
          listeners.set(type, set);
        },
        removeEventListener(type: string, listener: () => void) {
          listeners.get(type)?.delete(listener);
        },
      };
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
      (window as unknown as { __setKeyboardInset: (inset: number) => void }).__setKeyboardInset = (inset) => {
        state.height = window.innerHeight - inset;
        for (const listener of listeners.get('resize') ?? []) listener();
      };
    });

    await seedSession(page);
    await mockRest(page);
    await mockWs(page);
    await openMobileConnected(page, '/dashboard/messages');

    const input = page.getByLabel('消息输入');
    const attach = page.getByRole('button', { name: '发送文件', exact: true });
    const send = page.getByRole('button', { name: '发送', exact: true });
    await expect(input).toBeVisible();
    await expect(attach).toBeVisible();
    await expect(send).toBeVisible();

    // 输入区三个控件完整落在 390px 视口内，页面不产生横向滚动
    for (const box of [await attach.boundingBox(), await input.boundingBox(), await send.boundingBox()]) {
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // 底部输入栏预留 iOS home indicator 安全区（桌面模拟下 env() 为 0，仍保留 12px 基础留白）
    const composerPaddingBottom = await page.evaluate(() => {
      const form = document.querySelector('main form');
      return form?.parentElement ? getComputedStyle(form.parentElement).paddingBottom : '';
    });
    expect(parseFloat(composerPaddingBottom)).toBeGreaterThanOrEqual(12);

    const rootHeight = () =>
      page.evaluate(() => {
        const root = Array.from(document.querySelectorAll('main > div')).find((el) =>
          el.textContent?.includes('消息中心'),
        ) as HTMLElement | undefined;
        return root ? root.style.height : null;
      });

    // 键盘弹出（可视高度减少 300px）：消息页收缩，输入栏上移后仍完整可见
    await page.evaluate(() => {
      (window as unknown as { __setKeyboardInset: (inset: number) => void }).__setKeyboardInset(300);
    });
    await expect.poll(rootHeight).toBe('calc(100% - 300px)');
    await expect
      .poll(async () => {
        const box = await input.boundingBox();
        return box ? Math.round(box.y + box.height) : Infinity;
      })
      .toBeLessThanOrEqual(844 - 300);

    // 键盘收起后恢复原高度
    await page.evaluate(() => {
      (window as unknown as { __setKeyboardInset: (inset: number) => void }).__setKeyboardInset(0);
    });
    await expect.poll(rootHeight).toBe('');
  });

  test('移动端可通过附件入口选择文件并打开适配视口的发送确认框', async ({ page }) => {
    await page.addInitScript(() => {
      // 强制走隐藏 input 路径：File System Access 选择器无法由 Playwright 驱动
      Object.defineProperty(window, 'showOpenFilePicker', { configurable: true, value: undefined });
    });

    await seedSession(page);
    await mockRest(page);
    const ws = await mockWs(page);
    await openMobileConnected(page, '/dashboard/messages');
    const socket = await ws.route;

    const attach = page.getByRole('button', { name: '发送文件', exact: true });
    await expect(attach).toBeVisible();
    const chooserPromise = page.waitForEvent('filechooser');
    await attach.click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });

    const dialog = page.getByRole('dialog', { name: '发送文件' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('report.txt', { exact: true })).toBeVisible();

    // 开发态 StrictMode 会双调用 effect，同一协商请求可能发出两次带不同 requestId 的帧，
    // 逐个按 requestId 回应，生产构建下的单次请求同样适用
    const answered = new Set<string>();
    const answerPending = async () => {
      for (const frame of ws.sent) {
        const requestId = frame.payload?.requestId;
        if (typeof requestId !== 'string' || answered.has(`${frame.type}:${requestId}`)) continue;
        answered.add(`${frame.type}:${requestId}`);
        if (frame.type === 'CMD_LIST_UPLOAD_TARGETS') {
          await socket.send(
            JSON.stringify({
              id: `upload-targets-${answered.size}`,
              type: 'RESP_UPLOAD_TARGETS',
              payload: {
                requestId,
                targets: [{ category: 'documents', path: 'D:\\Uploads\\documents' }],
              },
              timestamp: Date.now(),
            }),
          );
        } else if (frame.type === 'CMD_UPLOAD_PRECHECK') {
          await socket.send(
            JSON.stringify({
              id: `upload-precheck-${answered.size}`,
              type: 'RESP_UPLOAD_PRECHECK',
              payload: { requestId, fileName: 'report.txt', exists: false },
              timestamp: Date.now(),
            }),
          );
        }
      }
    };
    await expect
      .poll(
        async () => {
          await answerPending();
          return dialog.getByText('无冲突', { exact: true }).isVisible();
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    const startButton = dialog.getByRole('button', { name: '发送 1 个', exact: true });
    await expect(startButton).toBeEnabled();

    // 统一 Dialog 行为：初始焦点在对话框内，Tab/Shift+Tab 在对话框内圈闭
    const focusInDialog = () =>
      page.evaluate(() => {
        const dialogEl = document.querySelector('[role="dialog"][aria-label="发送文件"]');
        return !!dialogEl && !!document.activeElement && dialogEl.contains(document.activeElement);
      });
    await expect.poll(focusInDialog).toBe(true);
    const closeButton = dialog.getByRole('button', { name: '关闭' });
    await startButton.focus();
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(startButton).toBeFocused();

    // 确认框在移动端视口内完整可见，不超出上下左右边界
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);

    // Escape 关闭确认框，焦点回到附件入口，不产生上传请求帧
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(attach).toBeFocused();
    await expect(page.getByLabel('消息输入')).toBeVisible();
    expect(ws.sent.some((f) => f.type === 'UPLOAD_START')).toBe(false);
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

  test('清理暂存先确认后果，Escape 取消，确认后清除占用并归还焦点', async ({ page }) => {
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);

    await openConnected(page, '/dashboard/settings');
    await expect(page.getByRole('heading', { name: '下载暂存' })).toBeVisible({ timeout: 10_000 });

    // 写入一条与 opfs-staging 相同结构的未完成下载记录（STAGING_DB / STAGING_STORE）
    await page.evaluate(async () => {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('rb-download-staging', 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('staging')) {
            db.createObjectStore('staging', { keyPath: 'downloadId' });
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('staging', 'readwrite');
          tx.objectStore('staging').put({
            downloadId: 'e2e-staging-1',
            fileName: 'partial.bin',
            totalBytes: 4096,
            bytesWritten: 2048,
            updatedAt: Date.now(),
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      });
    });

    await page.getByRole('button', { name: '刷新下载暂存占用' }).click();
    const clearButton = page.getByRole('button', { name: '清理下载暂存' });
    await expect(clearButton).toBeEnabled({ timeout: 5_000 });
    await expect(page.getByText('1 个 · 2 KB')).toBeVisible();

    await clearButton.click();
    const dialog = page.getByRole('dialog', { name: '清理下载暂存？' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('将取消进行中的下载');
    await expect(dialog).toContainText('1 个');
    await expect(dialog).toContainText('2 KB');
    await expect(dialog).toContainText('无法撤销');

    const cancel = dialog.getByRole('button', { name: '取消' });
    const confirm = dialog.getByRole('button', { name: '确认清理' });
    // 危险操作默认聚焦取消；Tab / Shift+Tab 圈闭在对话框内
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(confirm).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cancel).toBeFocused();

    // Escape 取消：不清理暂存，焦点回到触发按钮
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(clearButton).toBeFocused();
    await expect(page.getByText('1 个 · 2 KB')).toBeVisible();

    // 确认清理：成功后关闭对话框、刷新占用并禁用按钮
    await clearButton.click();
    await dialog.getByRole('button', { name: '确认清理' }).click();
    await expect(dialog).toBeHidden();
    await expect(clearButton).toBeDisabled({ timeout: 5_000 });
    await expect(page.getByText('0 个 · 0 B')).toBeVisible();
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

test.describe('navigation — 桌面侧栏悬停与选中', () => {
  test('悬停与选中只做颜色过渡，不产生位移动画', async ({ page }) => {
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);
    await openConnected(page, '/dashboard/files');

    const filesLink = page.getByRole('link', { name: '文件浏览', exact: true });
    const messagesLink = page.getByRole('link', { name: '消息', exact: true });

    const structure = await messagesLink.evaluate((el) => {
      const nav = el.closest('nav') as HTMLElement;
      const style = getComputedStyle(el);
      return {
        directChild: el.parentElement === nav,
        transitionProperty: style.transitionProperty,
        transitionDuration: style.transitionDuration,
      };
    });
    // 导航项直接挂在 nav 下，不再套 framer-motion 位移包裹层，只过渡颜色相关属性
    expect(structure.directChild).toBe(true);
    expect(structure.transitionProperty).not.toContain('transform');
    expect(structure.transitionProperty).not.toContain('all');
    expect(parseFloat(structure.transitionDuration)).toBeLessThanOrEqual(0.2);

    await messagesLink.hover();
    await page.waitForTimeout(200);
    const hoverTransform = await messagesLink.evaluate((el) => getComputedStyle(el).transform);
    expect(['none', 'matrix(1, 0, 0, 1, 0, 0)']).toContain(hoverTransform);

    // 当前页选中态由背景色与静态左侧条表达，链接本身不产生位移
    await expect(filesLink).toHaveAttribute('aria-current', 'page');
    const activeState = await filesLink.evaluate((el) => ({
      hasStaticBar: !!el.querySelector(':scope > span[aria-hidden="true"]'),
      linkTransform: getComputedStyle(el).transform,
    }));
    expect(activeState.hasStaticBar).toBe(true);
    expect(activeState.linkTransform).toBe('none');
  });
});

test.describe('files — 移动端传输面板', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  const FILE_ENTRIES = [
    {
      name: 'docs',
      path: '/docs',
      type: 'dir',
      size: 0,
      modifiedAt: 1_700_000_000,
      extension: '',
      isPreviewable: false,
      permission: 'readonly',
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      name: `report-${String(i + 1).padStart(2, '0')}.pdf`,
      path: `/report-${String(i + 1).padStart(2, '0')}.pdf`,
      type: 'file',
      size: 1024 * (i + 1),
      modifiedAt: 1_700_000_000 + i,
      extension: 'pdf',
      isPreviewable: true,
      permission: 'download',
    })),
  ];

  /** 打开文件页并返回白名单根目录列表，等待文件行渲染 */
  async function openFilesPage(page: Page, mobile: boolean) {
    await seedSession(page);
    await mockRest(page);
    const ws = await mockWs(page);
    if (mobile) {
      await openMobileConnected(page, '/dashboard/files');
    } else {
      await openConnected(page, '/dashboard/files');
    }
    const frame = await waitForFrame(ws.sent, 'CMD_LIST_ALLOWED');
    const socket = await ws.route;
    await socket.send(
      JSON.stringify({
        id: 'dir-list-1',
        type: 'RESP_DIR_LIST',
        payload: {
          requestId: frame.payload?.requestId,
          path: null,
          entries: FILE_ENTRIES,
          parentPath: null,
        },
        timestamp: Date.now(),
      }),
    );
    await expect(page.getByText('report-01.pdf', { exact: true })).toBeVisible({ timeout: 10_000 });
  }

  function transferTrigger(page: Page) {
    return page.locator('button[aria-controls="mobile-transfer-sheet"]');
  }

  test('390px 宽度下文件列表占据首屏且传输面板默认收起', async ({ page }) => {
    await openFilesPage(page, true);

    const trigger = transferTrigger(page);
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toContainText('传输中心');

    const dialog = page.getByRole('dialog', { name: '传输中心' });
    await expect(dialog).toBeHidden();

    // 首屏直接显示文件列表与首批文件行，而不是被固定 420px 的传输面板挤到下方
    const list = page.locator('ul').first();
    await expect(list).toBeVisible();
    const listBox = await list.boundingBox();
    const firstRowBox = await page.getByText('report-01.pdf', { exact: true }).boundingBox();
    const barBox = await trigger.boundingBox();
    expect(listBox).not.toBeNull();
    expect(firstRowBox).not.toBeNull();
    expect(barBox).not.toBeNull();
    expect(listBox!.y).toBeLessThan(844 * 0.6);
    // 第一条文件行完整位于底部摘要条上方
    expect(firstRowBox!.y + firstRowBox!.height).toBeLessThanOrEqual(barBox!.y + 1);
  });

  test('360px 短屏下首屏仍保留文件浏览空间', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await openFilesPage(page, true);

    const trigger = transferTrigger(page);
    await expect(trigger).toBeVisible();
    await expect(page.getByText('report-01.pdf', { exact: true })).toBeVisible();
    await expect(page.getByText('report-02.pdf', { exact: true })).toBeVisible();

    const firstRowBox = await page.getByText('report-01.pdf', { exact: true }).boundingBox();
    const secondRowBox = await page.getByText('report-02.pdf', { exact: true }).boundingBox();
    const barBox = await trigger.boundingBox();
    expect(firstRowBox).not.toBeNull();
    expect(secondRowBox).not.toBeNull();
    expect(barBox).not.toBeNull();
    expect(secondRowBox!.y + secondRowBox!.height).toBeLessThanOrEqual(barBox!.y + 1);
  });

  test('文件大小列在窄屏与缩放宽度下完整显示且不换行', async ({ page }) => {
    await openFilesPage(page, true);

    const measureSizeCell = () =>
      page.evaluate(() => {
        const btn = [...document.querySelectorAll('ul li button')].find(
          (b) => b.textContent?.trim() === 'report-01.pdf',
        );
        const row = btn?.closest('li')?.firstElementChild as HTMLElement | null;
        if (!row) return null;
        const sizeCell = [...row.children].find((c) => /\d\s?(B|KB|MB|GB)$/.test((c.textContent || '').trim())) as
          | HTMLElement
          | undefined;
        if (!sizeCell) return null;
        const cs = getComputedStyle(sizeCell);
        const rect = sizeCell.getBoundingClientRect();
        return {
          text: (sizeCell.textContent || '').trim(),
          whiteSpace: cs.whiteSpace,
          scrollWidth: sizeCell.scrollWidth,
          clientWidth: sizeCell.clientWidth,
          height: rect.height,
          right: rect.right,
          rowRight: row.getBoundingClientRect().right,
        };
      });

    // 640px 约为 1280 宽窗口 200% 缩放后的 CSS 视口；360/320 覆盖最窄移动视口
    for (const width of [640, 390, 360, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const info = await measureSizeCell();
      expect(info, `${width}px 下未找到大小列`).not.toBeNull();
      expect(info!.text, `${width}px 下大小文本`).toMatch(/\d\s?(B|KB|MB|GB)$/);
      expect(info!.whiteSpace, `${width}px 下大小列换行策略`).toBe('nowrap');
      expect(info!.scrollWidth, `${width}px 下大小列不应溢出`).toBeLessThanOrEqual(info!.clientWidth + 1);
      expect(info!.height, `${width}px 下大小文本应单行显示`).toBeLessThan(30);
      expect(info!.right, `${width}px 下大小列不应超出文件行`).toBeLessThanOrEqual(info!.rowRight + 1);
    }
  });

  test('传输面板打开后焦点圈闭、可关闭并保留面板状态', async ({ page }) => {
    await openFilesPage(page, true);

    const trigger = transferTrigger(page);
    await trigger.click();

    const dialog = page.getByRole('dialog', { name: '传输中心' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');

    // 背景文件区域 inert，强制聚焦背景会被拦截
    await expect
      .poll(() =>
        page.evaluate(() => !!document.querySelector('input[aria-label="搜索当前目录"]')?.closest('[inert]')),
      )
      .toBe(true);
    const backgroundFocusBlocked = await page.evaluate(() => {
      const background = document.querySelector('input[aria-label="搜索当前目录"]') as HTMLElement | null;
      if (!background) return true;
      background.focus();
      const dialogEl = document.getElementById('mobile-transfer-sheet');
      return !!dialogEl && !!document.activeElement && dialogEl.contains(document.activeElement);
    });
    expect(backgroundFocusBlocked).toBe(true);

    const closeButton = dialog.getByRole('button', { name: '关闭传输中心' });
    await expect(closeButton).toBeVisible();

    // 焦点在面板容器按 Shift+Tab 进入末项，末项 Tab 回到首项（关闭按钮）
    await page.keyboard.press('Shift+Tab');
    const focusInsideDialog = await page.evaluate(() => {
      const dialogEl = document.getElementById('mobile-transfer-sheet');
      return !!dialogEl && !!document.activeElement && dialogEl.contains(document.activeElement);
    });
    expect(focusInsideDialog).toBe(true);
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();

    // 切换面板内标签后关闭再打开，状态仍然保留（面板常驻挂载）
    const historyTab = dialog.getByRole('button', { name: /^历史/ });
    await historyTab.click();
    await expect(historyTab).toHaveAttribute('aria-pressed', 'true');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect
      .poll(() =>
        page.evaluate(() => !!document.querySelector('input[aria-label="搜索当前目录"]')?.closest('[inert]')),
      )
      .toBe(false);

    await trigger.click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^历史/ })).toHaveAttribute('aria-pressed', 'true');

    // 关闭按钮同样关闭并把焦点归还摘要条
    await dialog.getByRole('button', { name: '关闭传输中心' }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('桌面断点保留右侧传输中心并隐藏移动摘要条', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openFilesPage(page, false);

    await expect(transferTrigger(page)).toBeHidden();
    await expect(page.getByRole('heading', { name: '传输中心' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: '传输中心' })).toBeHidden();

    // 根目录视图同时有权限列：列头与单元格都不能换行或被挤压溢出
    const columns = await page.evaluate(() => {
      const header = [...document.querySelectorAll('div[aria-hidden="true"]')].find((el) =>
        /修改时间/.test(el.textContent || ''),
      );
      if (!header) return null;
      const headerCells = [...header.children].map((c) => {
        const el = c as HTMLElement;
        const range = document.createRange();
        range.selectNodeContents(el);
        return {
          text: (el.textContent || '').trim(),
          lines: range.getClientRects().length,
          height: el.getBoundingClientRect().height,
        };
      });
      const btn = [...document.querySelectorAll('ul li button')].find(
        (b) => b.textContent?.trim() === 'report-01.pdf',
      );
      const row = btn?.closest('li')?.firstElementChild as HTMLElement | null;
      if (!row) return null;
      const rowCells = [...row.children].map((c) => {
        const el = c as HTMLElement;
        return {
          text: (el.textContent || '').trim(),
          lines: el.getClientRects().length,
          height: el.getBoundingClientRect().height,
          whiteSpace: getComputedStyle(el).whiteSpace,
          overflowing: el.scrollWidth > el.clientWidth + 1,
        };
      });
      return { headerCells, rowCells, rowWidth: row.getBoundingClientRect().width };
    });
    expect(columns, '未找到文件列表列头或文件行').not.toBeNull();
    // 每列标签单行显示（换行时高度会超过一行 20px）
    for (const cell of columns!.headerCells) {
      expect(cell.height, `列头「${cell.text}」应单行显示`).toBeLessThan(30);
    }
    // 类型列（report-01.pdf 为 .pdf）同样保持单行且不溢出；按精确文本定位，
    // 避免命中名称列里同样包含 “pdf” 的文件名
    const typeCell = columns!.rowCells.find((c) => c.text.toLowerCase() === '.pdf');
    expect(typeCell, '未找到类型列').toBeTruthy();
    expect(typeCell!.whiteSpace).toBe('nowrap');
    expect(typeCell!.height).toBeLessThan(30);
    expect(typeCell!.overflowing).toBe(false);
  });

  test('桌面端文件页固定双栏，左右各自滚动且不使用悬浮阴影', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openFilesPage(page, false);

    const metrics = await page.evaluate(() => {
      const files = document.querySelector('section[aria-label="文件浏览"]') as HTMLElement | null;
      const transfer = document.querySelector('aside[aria-label="传输中心"]') as HTMLElement | null;
      const main = document.querySelector('main') as HTMLElement | null;
      const h1 = document.querySelector('main h1') as HTMLElement | null;
      const list = document.querySelector('ul') as HTMLElement | null;
      const filePanel = list?.parentElement?.parentElement as HTMLElement | null;
      const transferRoot = transfer?.firstElementChild as HTMLElement | null;
      const transferScroll = transferRoot
        ? Array.from(transferRoot.children).find((child) =>
            (child as HTMLElement).className.includes('overflow-y-auto'),
          ) as HTMLElement | undefined
        : undefined;
      if (!files || !transfer || !main || !h1 || !filePanel || !transferRoot || !transferScroll) {
        return null;
      }
      const h1Rect = h1.getBoundingClientRect();
      const transferRect = transfer.getBoundingClientRect();
      const filePanelStyle = getComputedStyle(filePanel);
      const transferRootStyle = getComputedStyle(transferRoot);
      return {
        h1Text: h1.textContent,
        h1Width: h1Rect.width,
        h1Height: h1Rect.height,
        transferTop: transferRect.top,
        transferBottom: transferRect.bottom,
        transferLeftBorder: parseFloat(getComputedStyle(transfer).borderLeftWidth),
        transferRootShadow: transferRootStyle.boxShadow,
        filePanelShadow: filePanelStyle.boxShadow,
        filePanelBorder: parseFloat(filePanelStyle.borderTopWidth),
        mainOverflow:
          main.scrollHeight > main.clientHeight + 1 || main.scrollWidth > main.clientWidth + 1,
        filesOverflowY: getComputedStyle(files).overflowY,
        filesScrollable: files.scrollHeight > files.clientHeight + 1,
        transferScrollOverflowY: getComputedStyle(transferScroll).overflowY,
        winH: window.innerHeight,
      };
    });
    expect(metrics, '未找到文件浏览或传输中心区域').not.toBeNull();

    // 一级标题仅供读屏，不占据首屏可见行
    expect(metrics!.h1Text).toBe('文件浏览');
    expect(metrics!.h1Width).toBeLessThanOrEqual(1);
    expect(metrics!.h1Height).toBeLessThanOrEqual(1);

    // 传输中心贴齐视口上下边缘，用扁平竖向分隔线与左侧划界，不使用悬浮阴影
    expect(metrics!.transferTop).toBeGreaterThanOrEqual(-1);
    expect(metrics!.transferBottom).toBeLessThanOrEqual(metrics!.winH + 1);
    expect(metrics!.transferBottom).toBeGreaterThanOrEqual(metrics!.winH - 2);
    expect(metrics!.transferLeftBorder).toBeGreaterThanOrEqual(1);
    expect(metrics!.transferRootShadow).toBe('none');
    expect(metrics!.filePanelShadow).toBe('none');
    expect(metrics!.filePanelBorder).toBeGreaterThanOrEqual(1);

    // 整页不滚动：左侧文件区与传输列表各自维护独立滚动容器
    expect(metrics!.mainOverflow).toBe(false);
    expect(metrics!.filesOverflowY).toBe('auto');
    expect(metrics!.filesScrollable).toBe(true);
    expect(metrics!.transferScrollOverflowY).toBe('auto');

    // 滚动左侧文件区后，右侧传输中心位置保持不变
    const afterScroll = await page.evaluate(() => {
      const files = document.querySelector('section[aria-label="文件浏览"]') as HTMLElement;
      const transfer = document.querySelector('aside[aria-label="传输中心"]') as HTMLElement;
      files.scrollTop = 160;
      return {
        filesScrollTop: files.scrollTop,
        transferTop: transfer.getBoundingClientRect().top,
        mainScrollTop: (document.querySelector('main') as HTMLElement).scrollTop,
      };
    });
    expect(afterScroll.filesScrollTop).toBeGreaterThan(0);
    expect(afterScroll.transferTop).toBe(metrics!.transferTop);
    expect(afterScroll.mainScrollTop).toBe(0);
  });

  test('1024px–1279px 区间文件列表独占整行，不并排固定传输侧栏', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await openFilesPage(page, false);

    // xl 以下使用底部摘要条，右侧固定侧栏隐藏，避免 12 列文件表被压到 300px 左右
    await expect(transferTrigger(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: '传输中心' })).toBeHidden();

    const layout = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('ul li button')].find(
        (b) => b.textContent?.trim() === 'report-01.pdf',
      );
      const row = btn?.closest('li')?.firstElementChild as HTMLElement | null;
      const ul = document.querySelector('ul');
      const panel = ul?.parentElement?.parentElement as HTMLElement | null;
      const main = document.querySelector('main');
      return {
        rowWidth: row ? row.getBoundingClientRect().width : 0,
        panelWidth: panel ? panel.getBoundingClientRect().width : 0,
        mainWidth: main ? main.getBoundingClientRect().width : 0,
        viewport: window.innerWidth,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    expect(layout.overflow).toBe(false);
    // 文件区占满主内容列（扣掉主内容区内边距），而不是被 384px 传输侧栏挤压
    expect(layout.panelWidth).toBeGreaterThan(layout.mainWidth - 80);
    expect(layout.rowWidth).toBeGreaterThanOrEqual(layout.panelWidth - 4);
    expect(layout.rowWidth).toBeGreaterThan(600);
  });
});

test.describe('transfer — 非文件页的全局入口', () => {
  test('桌面侧栏提供传输中心入口，打开后可关闭并归还焦点', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);
    await openConnected(page, '/dashboard/messages');

    // 传输不再只是文件页的能力：换成消息页仍能从侧栏看到并打开进行中的任务
    const entry = page.getByRole('button', { name: '打开传输中心' });
    await expect(entry).toBeVisible();
    await expect(entry).toContainText('传输中心');
    await expect(entry).toContainText('空闲');

    await entry.click();
    const dialog = page.getByRole('dialog', { name: '传输中心' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeFocused();
    await expect(dialog.getByRole('heading', { name: '传输中心' })).toBeVisible();

    // 背景主内容 inert，键盘用户不会 Tab 到面板后面
    await expect
      .poll(() => page.evaluate(() => document.querySelector('main')?.hasAttribute('inert') ?? false))
      .toBe(true);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(entry).toBeFocused();
  });

  test('移动端顶部入口打开底部抽屉，Escape 关闭并归还焦点', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);
    await openMobileConnected(page, '/dashboard/messages');

    const entry = page.getByRole('button', { name: '打开传输中心' });
    await expect(entry).toBeVisible();
    await entry.click();

    const dialog = page.getByRole('dialog', { name: '传输中心' });
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    // 抽屉贴合视口底部，横向铺满
    expect(box!.y + box!.height).toBeGreaterThanOrEqual(844 - 1);
    expect(box!.x).toBeLessThanOrEqual(1);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(entry).toBeFocused();
  });

  test('文件页不重复挂全局入口，仍使用自带的固定侧栏', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await seedSession(page);
    await mockRest(page);
    await mockWs(page);
    await openConnected(page, '/dashboard/files');

    // 文件页右侧已有常驻传输中心，侧栏不再重复一个入口
    await expect(page.getByRole('button', { name: '打开传输中心' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '传输中心' })).toBeVisible();
  });
});

test.describe('files — 拖拽与按钮上传', () => {
  const ROOT_ENTRIES = [
    {
      name: 'docs',
      path: 'D:\\Shared\\docs',
      type: 'dir',
      size: 0,
      modifiedAt: 1_700_000_000,
      extension: '',
      isPreviewable: false,
      permission: 'readonly',
    },
    {
      name: 'readme.md',
      path: 'D:\\Shared\\readme.md',
      type: 'file',
      size: 128,
      modifiedAt: 1_700_000_100,
      extension: 'md',
      isPreviewable: true,
      permission: 'download',
    },
  ];

  async function openFilesRoot(page: Page) {
    await seedSession(page);
    await mockRest(page);
    const ws = await mockWs(page);
    await openConnected(page, '/dashboard/files');
    const frame = await waitForFrame(ws.sent, 'CMD_LIST_ALLOWED');
    const socket = await ws.route;
    await socket.send(
      JSON.stringify({
        id: 'dir-list-1',
        type: 'RESP_DIR_LIST',
        payload: { requestId: frame.payload?.requestId, path: null, entries: ROOT_ENTRIES, parentPath: null },
        timestamp: Date.now(),
      }),
    );
    await expect(page.getByText('readme.md', { exact: true })).toBeVisible({ timeout: 10_000 });
    return { ws, socket };
  }

  test('拖入文件显示投放提示并进入上传确认框，取消不产生上传请求', async ({ page }) => {
    const { ws, socket } = await openFilesRoot(page);

    // 拖入文件：文件浏览区覆盖「松开即可上传」提示
    await page.evaluate(() => {
      const section = document.querySelector('section[aria-label="文件浏览"]') as HTMLElement;
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['hello'], 'dropped.txt', { type: 'text/plain' }));
      section.dispatchEvent(
        new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer }),
      );
    });
    await expect(page.getByText('松开即可上传')).toBeVisible();

    await page.evaluate(() => {
      const section = document.querySelector('section[aria-label="文件浏览"]') as HTMLElement;
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['hello'], 'dropped.txt', { type: 'text/plain' }));
      section.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    });

    // 与附件入口同一套确认流程：先选保存位置与同名策略，再开始发送
    const dialog = page.getByRole('dialog', { name: '发送文件' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('dropped.txt', { exact: true })).toBeVisible();
    await expect(page.getByText('松开即可上传')).toBeHidden();

    // 开发态 StrictMode 会重复发起协商，按 requestId 去重逐个回应
    const answered = new Set<string>();
    await expect
      .poll(
        async () => {
          for (const frame of ws.sent) {
            const requestId = frame.payload?.requestId;
            if (typeof requestId !== 'string' || answered.has(`${frame.type}:${requestId}`)) continue;
            answered.add(`${frame.type}:${requestId}`);
            if (frame.type === 'CMD_LIST_UPLOAD_TARGETS') {
              await socket.send(
                JSON.stringify({
                  id: `upload-targets-${answered.size}`,
                  type: 'RESP_UPLOAD_TARGETS',
                  payload: {
                    requestId,
                    targets: [{ category: 'documents', path: 'D:\\Uploads\\documents' }],
                  },
                  timestamp: Date.now(),
                }),
              );
            } else if (frame.type === 'CMD_UPLOAD_PRECHECK') {
              await socket.send(
                JSON.stringify({
                  id: `upload-precheck-${answered.size}`,
                  type: 'RESP_UPLOAD_PRECHECK',
                  payload: { requestId, fileName: 'dropped.txt', exists: false },
                  timestamp: Date.now(),
                }),
              );
            }
          }
          return dialog.getByText('无冲突', { exact: true }).isVisible();
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    // Escape 关闭确认框，且不产生任何上传帧
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(ws.sent.some((f) => f.type === 'UPLOAD_START')).toBe(false);
  });

  test('拖拽之外仍可通过上传按钮选择文件，关闭后焦点回到按钮', async ({ page }) => {
    // 强制走隐藏 input 路径：File System Access 选择器无法由 Playwright 驱动
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showOpenFilePicker', { configurable: true, value: undefined });
    });
    const { ws } = await openFilesRoot(page);

    const button = page.getByRole('button', { name: '上传文件', exact: true });
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();

    const chooserPromise = page.waitForEvent('filechooser');
    await button.click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: 'picked.txt', mimeType: 'text/plain', buffer: Buffer.from('picked') });

    const dialog = page.getByRole('dialog', { name: '发送文件' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('picked.txt', { exact: true })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(button).toBeFocused();
    expect(ws.sent.some((f) => f.type === 'UPLOAD_START')).toBe(false);
  });
});
