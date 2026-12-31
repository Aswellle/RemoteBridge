import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/main/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/main/config/store', () => ({
  config: {
    getRelayApiUrl: () => 'http://127.0.0.1:3002/api/v1',
    getHostToken: () => 'host-token',
    getRtcEnabled: () => true,
  },
}));

import {
  fetchHostIceConfig,
  isHostP2pEnabled,
  resetHostIceConfigForTests,
  resolveHostIceConfig,
  startHostIceRefresh,
  stopHostIceRefresh,
} from '../src/main/peer/ice-config-client';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const turnBody = {
  success: true,
  data: {
    iceServers: [
      { urls: ['stun:stun.example.test:3478'] },
      {
        urls: ['turn:turn.example.test:3478?transport=udp'],
        username: '1700000000:rb:host:abc',
        credential: 'cred',
      },
    ],
    expiresAt: Date.now() + 600_000,
    policy: 'all',
    turnEnabled: true,
    ttlSeconds: 600,
  },
};

describe('desktop ICE config client', () => {
  beforeEach(() => {
    resetHostIceConfigForTests();
    vi.unstubAllGlobals();
    delete process.env.RTC_STUN_URLS;
    delete process.env.RTC_ICE_POLICY;
    delete process.env.RTC_TURN_REGION;
  });

  it('sends the configured TURN region when RTC_TURN_REGION is set', async () => {
    process.env.RTC_TURN_REGION = 'us';
    try {
      const fetchMock = vi.fn(async () => response(turnBody));
      await fetchHostIceConfig('http://relay/api/v1', 'token', fetchMock as any);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://relay/api/v1/network/ice-config?region=us',
        expect.anything(),
      );
    } finally {
      delete process.env.RTC_TURN_REGION;
    }
  });

  it('fetches structured TURN credentials and computes refresh time', async () => {
    const fetchMock = vi.fn(async () => response(turnBody));
    const result = await fetchHostIceConfig('http://relay/api/v1/', 'token', fetchMock as any);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://relay/api/v1/network/ice-config',
      expect.objectContaining({
        headers: { Authorization: 'Bearer token' },
      }),
    );
    expect(result.config.iceServers).toHaveLength(2);
    expect(result.refreshAt).toBeLessThan(turnBody.data.expiresAt);
    expect(result.refreshAt).toBeGreaterThan(Date.now());
  });

  it('caches until refresh time and supports forced refresh', async () => {
    const fetchMock = vi.fn(async () => response(turnBody));
    vi.stubGlobal('fetch', fetchMock);

    const first = await resolveHostIceConfig();
    const second = await resolveHostIceConfig();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    await resolveHostIceConfig(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('falls back to env STUN when the server is unavailable', async () => {
    process.env.RTC_STUN_URLS = 'stun:fallback.example.test:3478';
    vi.stubGlobal('fetch', vi.fn(async () => response({ success: false }, 503)));

    const config = await resolveHostIceConfig();
    expect(config).toEqual({
      iceServers: ['stun:fallback.example.test:3478'],
      iceTransportPolicy: 'all',
    });
  });

  it('rejects an invalid relay-only response and falls back', async () => {
    process.env.RTC_STUN_URLS = 'stun:fallback.example.test:3478';
    vi.stubGlobal('fetch', vi.fn(async () => response({
      success: true,
      data: {
        iceServers: [{ urls: ['stun:stun.example.test:3478'] }],
        expiresAt: 0,
        policy: 'relay',
        turnEnabled: false,
        ttlSeconds: 0,
      },
    })));

    const config = await resolveHostIceConfig();
    expect(config.iceServers).toEqual(['stun:fallback.example.test:3478']);
  });

  it('refreshes periodically through the registered callback', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async () => response(turnBody));
      vi.stubGlobal('fetch', fetchMock);
      const applied: unknown[] = [];
      startHostIceRefresh((config) => applied.push(config), 50);
      await vi.advanceTimersByTimeAsync(60);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(applied).toHaveLength(1);
      stopHostIceRefresh();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('host P2P rollout', () => {
  afterEach(() => {
    resetHostIceConfigForTests();
  });

  it('treats a missing p2pEnabled field as allowed', async () => {
    const fetchMock = vi.fn(async () => response({
      success: true,
      data: {
        iceServers: [{ urls: ['turn:turn.example.test:3478'], username: 'u', credential: 'c' }],
        policy: 'all',
        expiresAt: Date.now() + 600_000,
      },
    }));
    const result = await fetchHostIceConfig('http://relay/api/v1', 'token', fetchMock as any);
    expect(result.p2pAllowed).toBe(true);
    expect(isHostP2pEnabled()).toBe(true);
  });

  it('records the server decision when P2P is disabled', async () => {
    const fetchMock = vi.fn(async () => response({
      success: true,
      data: {
        iceServers: [{ urls: ['turn:turn.example.test:3478'], username: 'u', credential: 'c' }],
        policy: 'all',
        expiresAt: Date.now() + 600_000,
        p2pEnabled: false,
        cohort: null,
      },
    }));
    const result = await fetchHostIceConfig('http://relay/api/v1', 'token', fetchMock as any);
    expect(result.p2pAllowed).toBe(false);
    expect(isHostP2pEnabled()).toBe(false);
  });

  it('fails closed when the server ICE config cannot be fetched', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ success: false }, 503)));
    expect(isHostP2pEnabled()).toBe(false);
    await resolveHostIceConfig();
    expect(isHostP2pEnabled()).toBe(false);
  });
});
