/**
 * POST /auth/host-token-refresh — Host JWT 轮换与版本撤销测试 (02a-S13)
 * 验证：有效 token 换取新 token；旧版本仅在宽限窗口内可用；更早版本被拒绝。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { API_BASE } from './helpers.js';

interface RegisteredHost {
  hostId: string;
  token: string;
}

async function registerHost(name: string): Promise<RegisteredHost> {
  const res = await fetch(API_BASE + '/auth/register-host', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  const body = await res.json() as { data: RegisteredHost };
  return body.data;
}

async function refresh(token?: string): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(API_BASE + '/auth/host-token-refresh', {
    method: 'POST',
    headers,
    body: '{}',
  });
  return { status: res.status, data: await res.json() };
}

async function hostStatus(hostId: string, token: string): Promise<number> {
  const res = await fetch(`${API_BASE}/hosts/${hostId}/status`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.status;
}

describe('POST /auth/host-token-refresh (02a-S13)', () => {
  let host: RegisteredHost;

  beforeEach(async () => {
    host = await registerHost('host-token-rotation-test');
  });

  it('有效 host token → 返回新 token、expiresAt 和递增版本', async () => {
    const res = await refresh(host.token);
    expect(res.status).toBe(200);
    expect(res.data.success).toBe(true);
    expect(typeof res.data.data.token).toBe('string');
    expect(typeof res.data.data.expiresAt).toBe('number');

    const payload = jwt.decode(res.data.data.token) as { exp: number; type: string; ver: number };
    expect(payload.type).toBe('host');
    expect(payload.ver).toBe(1);
    expect(payload.exp).toBeGreaterThan(Math.floor(Date.now() / 1000) + 85 * 86400);
  });

  it('新 token 的 hostId 与旧 token 相同（不改变主机身份）', async () => {
    const res = await refresh(host.token);
    const newPayload = jwt.decode(res.data.data.token) as { sub: string };
    expect(newPayload.sub).toBe(host.hostId);
  });

  it('上一版 token 在宽限窗口内仍可访问 Host 路由', async () => {
    const first = await refresh(host.token);
    expect(first.status).toBe(200);
    expect(await hostStatus(host.hostId, host.token)).toBe(200);
  });

  it('落后两个版本的 token 被拒绝，最新 token 可用', async () => {
    // 连续轮换两次：v0 -> v1 -> v2
    const first = await refresh(host.token);
    const second = await refresh(first.data.data.token);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    expect(await hostStatus(host.hostId, host.token)).toBe(401);
    expect(await hostStatus(host.hostId, second.data.data.token)).toBe(200);
  });

  it('无 token → 401 MISSING_TOKEN', async () => {
    const res = await refresh();
    expect(res.status).toBe(401);
    expect(res.data.error.code).toBe('MISSING_TOKEN');
  });

  it('伪造/损坏 token → 401 INVALID_TOKEN', async () => {
    const res = await refresh('invalid.token.here');
    expect(res.status).toBe(401);
    expect(res.data.error.code).toBe('INVALID_TOKEN');
  });
});
