import { describe, it, expect } from 'vitest';
import { API_BASE } from './helpers.js';

function postWithCookie(origin?: string, referer?: string): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Cookie: ['rb_' + 'access', 'invalid-token'].join('='),
  };
  if (origin) headers.Origin = origin;
  if (referer) headers.Referer = referer;
  return fetch(`${API_BASE}/messages/session-csrf-test`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content: 'csrf probe' }),
  });
}

describe('CSRF origin guard', () => {
  it('rejects a cookie-authenticated state change from a foreign origin', async () => {
    const res = await postWithCookie('https://evil.example');
    expect(res.status).toBe(403);
    const body = await res.json() as { error?: { code?: string } };
    expect(body.error?.code).toBe('CSRF_ORIGIN_REJECTED');
  });

  it('rejects a foreign referer when origin is absent', async () => {
    const res = await postWithCookie(undefined, 'https://evil.example/page');
    expect(res.status).toBe(403);
  });

  it('lets an allowlisted origin reach the auth layer', async () => {
    const res = await postWithCookie('http://localhost:3000');
    // 没有有效 token，路由应返回 401 而不是 CSRF 403
    expect(res.status).toBe(401);
  });

  it('lets non-browser clients without Origin/Referer reach the auth layer', async () => {
    const res = await postWithCookie();
    expect(res.status).toBe(401);
  });
});
