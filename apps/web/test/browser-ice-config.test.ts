import { describe, expect, it, vi } from 'vitest';
import {
  buildBrowserIceConfig,
  buildBrowserIceConfigFromApi,
  classifyBrowserIceFailure,
  fetchBrowserIceConfig,
  hasTurnServer,
  isBrowserIceConfigUsable,
  parseStunUrls,
  pickNextRegion,
} from '../src/lib/peer/ice-config';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('web ICE config', () => {
  it('defaults to no ICE servers and all candidates', () => {
    expect(buildBrowserIceConfig()).toEqual({ iceServers: [] });
    expect(buildBrowserIceConfig('', 'weird')).toEqual({ iceServers: [] });
  });

  it('parses stun urls, deduplicates and rejects other protocols', () => {
    expect(parseStunUrls(' stun:a:3478 , stuns:b:5349, turn:c:3478, stun:a:3478 ')).toEqual([
      'stun:a:3478',
      'stuns:b:5349',
    ]);
  });

  it('builds an RTCIceServer entry and relay policy', () => {
    expect(buildBrowserIceConfig('stun:a:3478', 'relay')).toEqual({
      iceServers: [{ urls: ['stun:a:3478'] }],
      iceTransportPolicy: 'relay',
    });
  });

  it('sanitizes server ICE responses and keeps short-lived TURN credentials', () => {
    const config = buildBrowserIceConfigFromApi({
      iceServers: [
        { urls: ['stun:a:3478', 'http://evil'] },
        {
          urls: ['turn:t:3478?transport=udp'],
          username: 'u',
          credential: 'c',
        },
        { urls: ['turn:no-cred:3478'] },
      ],
      expiresAt: Date.now() + 600_000,
      policy: 'all',
      turnEnabled: true,
      ttlSeconds: 600,
    });
    expect(config.iceServers).toEqual([
      { urls: ['stun:a:3478'] },
      { urls: ['turn:t:3478?transport=udp'], username: 'u', credential: 'c' },
    ]);
    expect(hasTurnServer(config)).toBe(true);
    expect(isBrowserIceConfigUsable(config)).toBe(true);
  });

  it('fails closed for relay-only without TURN, and cannot be loosened by env', () => {
    const relay = buildBrowserIceConfigFromApi({
      iceServers: [{ urls: ['stun:a:3478'] }],
      expiresAt: 0,
      policy: 'relay',
      turnEnabled: false,
      ttlSeconds: 0,
    });
    expect(relay.iceTransportPolicy).toBe('relay');
    expect(isBrowserIceConfigUsable(relay)).toBe(false);

    const envRelay = buildBrowserIceConfigFromApi({
      iceServers: [{ urls: ['stun:a:3478'] }],
      expiresAt: 0,
      policy: 'all',
      turnEnabled: false,
      ttlSeconds: 0,
    }, 'relay');
    expect(envRelay.iceTransportPolicy).toBe('relay');
  });

  it('fetches ICE config with cookies and validates the response', async () => {
    const fetchMock = vi.fn(async () => response({
      success: true,
      data: {
        iceServers: [
          { urls: ['stun:a:3478'] },
          { urls: ['turn:t:3478'], username: 'u', credential: 'c' },
        ],
        expiresAt: Date.now() + 600_000,
        policy: 'all',
        turnEnabled: true,
        ttlSeconds: 600,
      },
    }));
    const result = await fetchBrowserIceConfig('http://relay/api/v1/', fetchMock as any);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://relay/api/v1/network/ice-config',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(result.config.iceServers).toHaveLength(2);
    expect(result.refreshAt).toBeGreaterThan(Date.now());

    await expect(fetchBrowserIceConfig(
      'http://relay/api/v1',
      vi.fn(async () => response({ success: false }, 503)) as any,
    )).rejects.toThrow('HTTP 503');
  });

  it('sends the configured TURN region when NEXT_PUBLIC_RTC_TURN_REGION is set', async () => {
    process.env.NEXT_PUBLIC_RTC_TURN_REGION = 'cn';
    try {
      const fetchMock = vi.fn(async () => response({
        success: true,
        data: { iceServers: [], expiresAt: 0, policy: 'all', turnEnabled: false, ttlSeconds: 0 },
      }));
      await fetchBrowserIceConfig('http://relay/api/v1', fetchMock as any);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://relay/api/v1/network/ice-config?region=cn',
        expect.anything(),
      );
    } finally {
      delete process.env.NEXT_PUBLIC_RTC_TURN_REGION;
    }
  });
});

describe('classifyBrowserIceFailure', () => {
  it('returns null when TURN is present', () => {
    expect(classifyBrowserIceFailure({
      iceServers: [{ urls: 'turn:turn.example.test:3478', username: 'u', credential: 'c' }],
    })).toBeNull();
  });

  it('reports RELAY_POLICY_NO_TURN for relay-only without TURN', () => {
    expect(classifyBrowserIceFailure({
      iceServers: [{ urls: 'stun:stun.example.test:3478' }],
      iceTransportPolicy: 'relay',
    })).toBe('RELAY_POLICY_NO_TURN');
  });

  it('reports TURN_UNAVAILABLE when nothing is configured', () => {
    expect(classifyBrowserIceFailure({ iceServers: [] })).toBe('TURN_UNAVAILABLE');
  });
});

describe('getBrowserIceConfigAsync rollout', () => {
  it('reports p2pAllowed from the server response', async () => {
    vi.resetModules();
    const fetchMock = vi.fn(async () => response({
      success: true,
      data: {
        iceServers: [],
        expiresAt: 0,
        policy: 'all',
        turnEnabled: false,
        ttlSeconds: 0,
        p2pEnabled: false,
      },
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const mod = await import('../src/lib/peer/ice-config');
      const result = await mod.getBrowserIceConfigAsync();
      expect(result.p2pAllowed).toBe(false);
      expect(result.config.iceServers).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('treats a missing p2pEnabled field as allowed', async () => {
    vi.resetModules();
    const fetchMock = vi.fn(async () => response({
      success: true,
      data: {
        iceServers: [],
        expiresAt: 0,
        policy: 'all',
        turnEnabled: false,
        ttlSeconds: 0,
      },
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const mod = await import('../src/lib/peer/ice-config');
      const result = await mod.getBrowserIceConfigAsync();
      expect(result.p2pAllowed).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('fails closed (p2pAllowed=false) when the ICE-config request fails', async () => {
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn(async () => response({ success: false }, 503)));
    try {
      const mod = await import('../src/lib/peer/ice-config');
      const result = await mod.getBrowserIceConfigAsync();
      expect(result.p2pAllowed).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe('TURN region failover', () => {
  it('picks the next region and wraps around', () => {
    expect(pickNextRegion('cn', ['cn', 'us', 'eu'])).toBe('us');
    expect(pickNextRegion('us', ['cn', 'us', 'eu'])).toBe('eu');
    expect(pickNextRegion('eu', ['cn', 'us', 'eu'])).toBe('cn');
  });

  it('returns null when there is nothing to switch to', () => {
    expect(pickNextRegion('cn', ['cn'])).toBeNull();
    expect(pickNextRegion(null, [])).toBeNull();
  });

  it('starts from the first region when the current one is unknown', () => {
    expect(pickNextRegion('ap', ['cn', 'us'])).toBe('cn');
    expect(pickNextRegion(null, ['cn', 'us'])).toBe('cn');
  });

  it('reads region and availableRegions from the server response', async () => {
    const fetchMock = vi.fn(async () => response({
      success: true,
      data: {
        iceServers: [],
        expiresAt: 0,
        policy: 'all',
        turnEnabled: false,
        ttlSeconds: 0,
        region: 'us',
        availableRegions: ['cn', 'us'],
      },
    }));
    const result = await fetchBrowserIceConfig('http://relay/api/v1', fetchMock as any);
    expect(result.region).toBe('us');
    expect(result.availableRegions).toEqual(['cn', 'us']);
  });

  it('requests the overridden region when one is passed', async () => {
    const fetchMock = vi.fn(async () => response({
      success: true,
      data: { iceServers: [], expiresAt: 0, policy: 'all', turnEnabled: false, ttlSeconds: 0 },
    }));
    await fetchBrowserIceConfig('http://relay/api/v1', fetchMock as any, 'us');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://relay/api/v1/network/ice-config?region=us',
      expect.anything(),
    );
  });
});
