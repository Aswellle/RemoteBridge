import { expect, type Page, type WebSocketRoute } from '@playwright/test';
import { WSMessageType, type ApiResponse, type Message, type WSMessage } from '@remotebridge/shared';

/**
 * E2E 共用装置：用 `page.route` / `page.routeWebSocket` 完全接管 Relay，
 * 让交互类用例不依赖真实后端。真实链路（真 Relay + 真 Host）由 `scripts/`
 * 下的联调脚本覆盖。
 */

export const API_ORIGIN = 'http://localhost:3002';
export const SESSION_ID = 'e2e-session-0001';
export const CLIENT_ID = 'e2e-client-0001';

/** 与 shared WSMessage 对齐的线上帧；payload 以宽松记录暴露给断言使用 */
export interface WireFrame extends Omit<WSMessage, 'type' | 'payload'> {
  type: WSMessageType | string;
  payload?: Record<string, unknown>;
}

/** 构造 Relay → 页面方向的测试帧，避免手写缺字段的 mock */
export function serverFrame(
  type: WSMessageType,
  payload: Record<string, unknown> = {},
  overrides: Partial<WireFrame> = {},
): WireFrame {
  return {
    id: `srv-${type}-${Date.now()}`,
    type,
    payload,
    timestamp: Date.now(),
    ...overrides,
  };
}

/** 会话与 Host 信息是 dashboard 建连的前置条件（store 从 localStorage 恢复） */
export async function seedSession(page: Page): Promise<void> {
  await page.addInitScript(
    ({ sessionId, clientId }) => {
      localStorage.setItem('sessionId', sessionId);
      localStorage.setItem('clientId', clientId);
      localStorage.setItem(
        'hostInfo',
        JSON.stringify({
          hostId: 'e2e-host-0001',
          name: 'E2E Host',
          os: 'win32',
          online: true,
        }),
      );
    },
    { sessionId: SESSION_ID, clientId: CLIENT_ID },
  );
}

/**
 * 接管 REST：只实现页面会调用的几个端点。
 *
 * 跨源请求需要 CORS 头，否则浏览器会在 `page.route` 返回后仍判为失败。
 * 回显请求自带的 Origin，避免把端口写死（CI 与本地端口可能不同）。
 */
export async function mockRest(
  page: Page,
  overrides: { history?: Message[] } & Record<string, unknown> = {},
): Promise<void> {
  await page.route(`${API_ORIGIN}/api/v1/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const origin = request.headers()['origin'] ?? '*';
    const cors = {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'access-control-expose-headers': 'Content-Range, Content-Length, ETag',
      'content-type': 'application/json',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const ok = (data: unknown) => {
      const body: ApiResponse<unknown> = { success: true, data, error: null, timestamp: Date.now() };
      return route.fulfill({ status: 200, headers: cors, body: JSON.stringify(body) });
    };

    if (url.pathname.endsWith('/auth/ws-ticket')) return ok({ ticket: 'e2e-ticket' });
    if (url.pathname.endsWith('/messages/client/history')) {
      return ok(overrides['history'] ?? []);
    }
    if (url.pathname.endsWith('/read')) return ok({ updated: 0 });
    if (url.pathname.endsWith('/metrics/overview')) {
      return ok({
        connections: { hostsOnline: 1, clientsOnline: 1 },
        sessions: { active: 1 },
        transfers: { active: 0 },
        rtc: {
          connections: {
            total: 0,
            byPath: {},
            directSharePct: 0,
            turnSharePct: 0,
            relaySharePct: 0,
            failurePct: 0,
          },
        },
        limits: {},
      });
    }
    return ok(null);
  });
}

/** 接管 WS：返回路由句柄与「页面发出去的帧」列表 */
export async function mockWs(
  page: Page,
): Promise<{ route: Promise<WebSocketRoute>; sent: WireFrame[] }> {
  const sent: WireFrame[] = [];
  let resolveRoute!: (r: WebSocketRoute) => void;
  const routePromise = new Promise<WebSocketRoute>((resolve) => {
    resolveRoute = resolve;
  });
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    ws.onMessage((message) => {
      const text = typeof message === 'string' ? message : message.toString();
      try {
        sent.push(JSON.parse(text) as WireFrame);
      } catch {
        // 非 JSON 帧（上传二进制块）不参与这些用例的断言
      }
    });
    resolveRoute(ws);
  });
  return { route: routePromise, sent };
}

/** 把仪表盘拉到「已连接」状态：先渲染，再等 WS 握手完成 */
export async function openConnected(page: Page, path: string): Promise<void> {
  await page.goto(path);
  // 连接状态文案由侧栏的 aria-live 区域承载
  await expect(page.getByText('已连接', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
}

/**
 * 移动端布局下的「已连接」判定。
 *
 * 桌面侧栏在 `lg` 断点以下不渲染，连接状态文案只存在于抽屉里，
 * 因此先打开抽屉确认已连接，再关掉，把页面交还给用例。
 */
export async function openMobileConnected(page: Page, path: string): Promise<void> {
  await page.goto(path);
  const hamburger = page.getByRole('button', { name: '打开导航菜单' });
  await expect(hamburger).toBeVisible({ timeout: 15_000 });
  const drawer = page.getByRole('dialog', { name: '导航菜单' });
  // 服务端渲染的汉堡按钮可能在 hydration 完成前就可见，此时点击不会打开抽屉；
  // 在 toPass 中重试点击，避免并行负载下偶发未打开。
  await expect(async () => {
    if (!(await drawer.isVisible())) await hamburger.click();
    await expect(drawer).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(drawer.getByText('已连接', { exact: true })).toBeVisible({ timeout: 15_000 });

  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(hamburger).toBeFocused();
}

/** 等待页面发出指定类型的帧并返回它 */
export async function waitForFrame(sent: WireFrame[], type: WSMessageType | string): Promise<WireFrame> {
  await expect
    .poll(() => sent.filter((f) => f.type === type).length, { timeout: 10_000 })
    .toBeGreaterThan(0);
  return sent.filter((f) => f.type === type)[0];
}

/** 跨源 mock 响应必备的 CORS 头（`page.route` 的响应不经过 Relay 的 CORS 插件） */
export function corsHeaders(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    'access-control-expose-headers':
      'Content-Range, Content-Length, Content-Disposition, Accept-Ranges, ETag, Last-Modified',
  };
}
