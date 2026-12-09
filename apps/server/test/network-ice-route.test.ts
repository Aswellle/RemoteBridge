import { beforeAll, describe, expect, it } from 'vitest';
import { API_BASE, post } from './helpers';

interface IceResponse {
  success: boolean;
  data?: {
    iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
    expiresAt: number;
    policy: 'all' | 'relay';
    turnEnabled: boolean;
    ttlSeconds: number;
  };
  error?: { code: string };
}

let hostToken = '';

beforeAll(async () => {
  const reg = await post('/auth/register-host', {
    name: 'ice-route-host',
    os: process.platform,
    version: '3.0.0',
  });
  hostToken = reg.data.token;
});

async function getIce(path = '/network/ice-config', headers: Record<string, string> = {}) {
  const res = await fetch(`${API_BASE}${path}`, { headers });
  return { status: res.status, body: await res.json() as IceResponse };
}

describe('GET /network/ice-config', () => {
  it('rejects unauthenticated requests', async () => {
    const { status } = await getIce();
    expect(status).toBe(401);
  });

  it('returns a sanitized ICE config for a host token', async () => {
    const { status, body } = await getIce('/network/ice-config', {
      Authorization: `Bearer ${hostToken}`,
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data?.policy).toBe('all');
    for (const server of body.data?.iceServers ?? []) {
      for (const url of server.urls) {
        expect(url).toMatch(/^(stun|stuns|turn|turns):/);
      }
      if (urlsAreTurn(server.urls)) {
        expect(server.username).toBeTruthy();
        expect(server.credential).toBeTruthy();
        expect(server.username).not.toContain(hostToken);
      }
    }
  });

  it('fails closed for relay-only when the test relay has no TURN', async () => {
    const { status, body } = await getIce('/network/ice-config?policy=relay', {
      Authorization: `Bearer ${hostToken}`,
    });
    if (body.data?.turnEnabled) {
      // 本地/CI 显式配置了 TURN：relay-only 应成功且只包含 TURN
      expect(status).toBe(200);
      expect(body.data.policy).toBe('relay');
    } else {
      expect(status).toBe(503);
      expect(body.error?.code).toBe('ICE_CONFIG_UNAVAILABLE');
    }
  });

  it('exposes aggregated RTC metrics only to a host token', async () => {
    const unauthorized = await fetch(`${API_BASE}/metrics/rtc`);
    expect(unauthorized.status).toBe(401);

    const res = await fetch(`${API_BASE}/metrics/rtc`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data).toMatchObject({
      signaling: expect.any(Object),
      iceConfig: expect.any(Object),
      turn: expect.any(Object),
      connections: expect.any(Object),
    });
  });
});

function urlsAreTurn(urls: string[]): boolean {
  return urls.some((url) => url.startsWith('turn:') || url.startsWith('turns:'));
}
