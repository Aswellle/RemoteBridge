/**
 * Refresh token 轮换与重放检测（端到端，走真实 relay）。
 *
 * 版本推进规则：
 * - 当前版本 → 轮换，版本 +1
 * - 恰好落后一版且在 10s 宽限期内 → 接受（多标签页并发刷新）
 * - 其余旧版本 → 视为重放，吊销整个会话
 */
import { describe, expect, it } from 'vitest';
import { API_BASE, createSession } from './helpers';

async function refreshWithBody(refreshToken: string) {
  const res = await fetch(`${API_BASE}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });
  return { status: res.status, body: await res.json() };
}

async function refreshWithCookie(refreshToken: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  headers.Cookie = 'rb_refresh=' + encodeURIComponent(refreshToken);
  const res = await fetch(`${API_BASE}/auth/refresh`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  return { status: res.status, body: await res.json(), setCookies: res.headers.getSetCookie() };
}

describe('refresh token rotation', () => {
  it('rotates the refresh token and returns the new one on the body path', async () => {
    const session = await createSession('rotation-body');

    const first = await refreshWithBody(session.refreshToken);
    expect(first.status).toBe(200);
    expect(first.body.success).toBe(true);
    expect(first.body.data.accessToken).toMatch(/^ey/);
    expect(first.body.data.refreshToken).toMatch(/^ey/);
    expect(first.body.data.refreshToken).not.toBe(session.refreshToken);
  });

  it('issues the rotated token through Set-Cookie on the cookie path', async () => {
    const session = await createSession('rotation-cookie');

    const res = await refreshWithCookie(session.refreshToken);
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBe('');

    const cookie = res.setCookies.find((value) => value.startsWith('rb_refresh='));
    expect(cookie).toBeTruthy();
    const issued = decodeURIComponent(cookie!.split(';')[0].slice('rb_refresh='.length));
    expect(issued).not.toBe(session.refreshToken);
  });

  it('accepts the previous token inside the grace window, then revokes on replay', async () => {
    const session = await createSession('rotation-replay');

    // token0 → token1
    const first = await refreshWithBody(session.refreshToken);
    expect(first.status).toBe(200);
    const token1: string = first.body.data.refreshToken;
    expect(token1).toBeTruthy();

    // 另一个标签页拿着 token0 在宽限期内刷新：允许，且不推进版本
    const grace = await refreshWithBody(session.refreshToken);
    expect(grace.status).toBe(200);

    // token1 正常轮换到版本 2
    const second = await refreshWithBody(token1);
    expect(second.status).toBe(200);
    const token2: string = second.body.data.refreshToken;
    expect(token2).toBeTruthy();

    // token0 现在落后两版，即使仍在宽限期窗口内也算重放
    const replay = await refreshWithBody(session.refreshToken);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('REFRESH_TOKEN_REUSED');

    // 整个会话已被吊销：最新 token 也不能再用
    const afterRevoke = await refreshWithBody(token2);
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.body.error.code).toBe('SESSION_REVOKED');
  }, 20_000);
});
