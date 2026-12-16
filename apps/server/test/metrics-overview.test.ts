import { describe, expect, it } from 'vitest';
import { buildMetricsOverview } from '../src/metrics/overview';
import { API_BASE, post } from './helpers';

describe('metrics overview builder', () => {
  it('aggregates connections, sessions, transfers, rtc and limits', async () => {
    const overview = await buildMetricsOverview({
      countActiveSessions: async () => 7,
      now: () => 1_700_000_000_000,
    });
    expect(overview.timestamp).toBe(1_700_000_000_000);
    expect(overview.sessions.active).toBe(7);
    expect(overview.connections).toEqual({ hostsOnline: 0, clientsOnline: 0 });
    expect(overview.transfers.active).toBeGreaterThanOrEqual(0);
    expect(overview.rtc.connections.byPath).toMatchObject({
      direct: expect.any(Object),
      turn: expect.any(Object),
      relay: expect.any(Object),
      failed: expect.any(Object),
    });
    expect(overview.limits.maxConnectionsPerIp).toBeGreaterThan(0);
    expect(overview.limits.maxActiveSessionsPerHost).toBeGreaterThan(0);
    expect(overview.limits.maxActiveSessionsPerClient).toBeGreaterThan(0);
    expect(overview.limits.turnCredentialMaxPerHour).toBeGreaterThan(0);
  });
});

describe('GET /metrics/overview', () => {
  it('requires authentication', async () => {
    const res = await fetch(`${API_BASE}/metrics/overview`);
    expect(res.status).toBe(401);
  });

  it('returns the overview for an authenticated host token', async () => {
    const reg = await post('/auth/register-host', {
      name: 'overview-host',
      os: process.platform,
      version: '3.0.0',
    });
    const res = await fetch(`${API_BASE}/metrics/overview`, {
      headers: { Authorization: `Bearer ${reg.data.token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      connections: {
        hostsOnline: expect.any(Number),
        clientsOnline: expect.any(Number),
      },
      transfers: { active: expect.any(Number) },
      limits: {
        maxActiveSessionsPerHost: expect.any(Number),
        maxActiveSessionsPerClient: expect.any(Number),
        wsMessageRatePerMin: expect.any(Number),
      },
    });
    expect(body.data.rtc.connections.byPath).toBeDefined();
  });
});
