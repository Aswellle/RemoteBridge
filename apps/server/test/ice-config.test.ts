import { afterEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  buildIceConfig,
  buildTurnCredential,
  getIceConfigOptions,
  isTurnConfigured,
  parseTurnRegions,
  resolveTurnConfig,
  sanitizeIceUrls,
  validateTurnConfiguration,
  type IceConfigOptions,
} from '../src/rtc/ice-config';
import {
  checkTurnCredentialQuota,
  resetTurnCredentialQuotaForTests,
  trackedTurnIdentityCount,
} from '../src/rtc/credential-quota';
import {
  getRtcMetrics,
  recordIceConfig,
  recordRtcStats,
  recordSignaling,
  recordTurnCredential,
  resetRtcMetricsForTests,
} from '../src/rtc/metrics';

const SECRET = 's'.repeat(48);

function options(overrides: Partial<IceConfigOptions> = {}): IceConfigOptions {
  return {
    stunUrls: ['stun:stun.example.test:3478'],
    turnUrls: ['turn:turn.example.test:3478?transport=udp'],
    turnSecret: SECRET,
    policy: 'all',
    ttlSeconds: 600,
    ...overrides,
  };
}

describe('server ICE config', () => {
  afterEach(() => {
    resetTurnCredentialQuotaForTests();
    resetRtcMetricsForTests();
  });

  it('generates coturn REST-style credentials', () => {
    const expiresAt = 1_700_000_600_000;
    const { username, credential } = buildTurnCredential(SECRET, 'client', 'client-1', expiresAt);
    expect(username).toBe(`1700000600:rb:client:${username.split(':')[3]}`);
    expect(username.split(':')[3]).toMatch(/^[0-9a-f]{16}$/);
    // 被测实现必须用 HMAC-SHA1 才能与 coturn 的 use-auth-secret 对齐，
    // 这里按同一算法独立重算作为期望值。
    const expected = createHmac('sha1', SECRET).update(username).digest('base64');
    expect(credential).toBe(expected);
    // 不暴露原始 clientId
    expect(username).not.toContain('client-1');
  });

  it('returns STUN + short-lived TURN credentials', () => {
    const now = 1_700_000_000_000;
    const result = buildIceConfig({ role: 'host', identity: 'host-1', options: options(), now });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.policy).toBe('all');
    expect(result.data.turnEnabled).toBe(true);
    expect(result.data.expiresAt).toBe(now + 600_000);
    expect(result.data.iceServers).toHaveLength(2);
    expect(result.data.iceServers[1]).toMatchObject({
      urls: ['turn:turn.example.test:3478?transport=udp'],
      username: expect.stringContaining(':rb:host:'),
      credential: expect.any(String),
    });
  });

  it('returns STUN-only when TURN is not configured', () => {
    const result = buildIceConfig({
      role: 'client',
      identity: 'c1',
      options: options({ turnUrls: [], turnSecret: null }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.turnEnabled).toBe(false);
    expect(result.data.expiresAt).toBe(0);
    expect(result.data.iceServers).toEqual([{ urls: ['stun:stun.example.test:3478'] }]);
  });

  it('fails closed for partial TURN configuration or relay-only without TURN', () => {
    expect(buildIceConfig({
      role: 'client',
      identity: 'c1',
      options: options({ turnSecret: null }),
    })).toMatchObject({ ok: false, code: 'ICE_CONFIG_UNAVAILABLE' });

    expect(buildIceConfig({
      role: 'client',
      identity: 'c1',
      options: options({ turnSecret: 'short' }),
    })).toMatchObject({ ok: false, code: 'ICE_CONFIG_UNAVAILABLE' });

    expect(buildIceConfig({
      role: 'client',
      identity: 'c1',
      options: options({ turnUrls: [], turnSecret: null, policy: 'relay' }),
    })).toMatchObject({ ok: false, code: 'ICE_CONFIG_UNAVAILABLE' });
  });

  it('lets a request tighten to relay but never loosen a server relay policy', () => {
    const tightened = buildIceConfig({
      role: 'client',
      identity: 'c1',
      options: options(),
      policyOverride: 'relay',
    });
    expect(tightened.ok && tightened.data.policy).toBe('relay');

    const notLoosened = buildIceConfig({
      role: 'client',
      identity: 'c1',
      options: options({ policy: 'relay' }),
      policyOverride: 'all',
    });
    expect(notLoosened.ok && notLoosened.data.policy).toBe('relay');
  });

  it('validates and clamps options', () => {
    const opts = getIceConfigOptions({
      ICE_STUN_URLS: 'stun:a:3478, http://evil, stun:a:3478',
      ICE_TURN_URLS: 'turn:b:3478?transport=tcp, ftp://bad',
      TURN_SHARED_SECRET: SECRET,
      TURN_CREDENTIAL_TTL_SECONDS: '5',
      ICE_POLICY: 'relay',
    } as NodeJS.ProcessEnv);
    expect(sanitizeIceUrls(opts)).toEqual({
      stunUrls: ['stun:a:3478'],
      turnUrls: ['turn:b:3478?transport=tcp'],
    });
    expect(opts.ttlSeconds).toBe(60);
    expect(opts.policy).toBe('relay');
    expect(isTurnConfigured(opts)).toBe(true);
  });

  it('refuses incomplete TURN configuration in production', () => {
    expect(() => validateTurnConfiguration(
      options({ turnSecret: null }),
      'production',
    )).toThrow(/TURN 配置无效/);
    expect(() => validateTurnConfiguration(options(), 'production')).not.toThrow();
    expect(() => validateTurnConfiguration(options({ turnUrls: [], turnSecret: null }), 'production')).not.toThrow();
  });

  it('enforces per-identity and global credential quotas', () => {
    resetTurnCredentialQuotaForTests();
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      expect(checkTurnCredentialQuota('client:c1', { maxPerIdentityPerHour: 3, maxGlobalPerMinute: 10 }, now)).toEqual({ ok: true });
    }
    expect(checkTurnCredentialQuota('client:c1', { maxPerIdentityPerHour: 3, maxGlobalPerMinute: 10 }, now))
      .toEqual({ ok: false, reason: 'identity' });
    expect(checkTurnCredentialQuota('client:c2', { maxPerIdentityPerHour: 3, maxGlobalPerMinute: 3 }, now))
      .toEqual({ ok: false, reason: 'global' });
    expect(trackedTurnIdentityCount()).toBe(1);
  });

  it('aggregates path metrics without storing user data', () => {
    recordSignaling('forwarded');
    recordSignaling('rejected', 'RTC_RATE_LIMITED');
    recordIceConfig('turn_issued');
    recordTurnCredential('issued');
    recordRtcStats('client', {
      version: 1,
      path: 'turn',
      rttMs: 30,
      bytesSent: 100,
      bytesReceived: 200,
      durationMs: 1000,
    });
    recordRtcStats('host', {
      version: 1,
      path: 'direct',
      rttMs: 10,
      bytesSent: 50,
      bytesReceived: 60,
    });
    recordRtcStats('client', {
      version: 1,
      path: 'failed',
      fallbackReason: 'DataChannel 已关闭',
    });

    const metrics = getRtcMetrics();
    expect(metrics.signaling).toMatchObject({ forwarded: 1, rejected: 1 });
    expect(metrics.signaling.errorCodes.RTC_RATE_LIMITED).toBe(1);
    expect(metrics.iceConfig.turnIssued).toBe(1);
    expect(metrics.turn.credentialsIssued).toBe(1);
    expect(metrics.connections.total).toBe(3);
    expect(metrics.connections.byPath.turn).toMatchObject({
      count: 1,
      bytesSent: 100,
      avgRttMs: 30,
      avgDurationMs: 1000,
    });
    expect(metrics.connections.turnSharePct).toBe(33.3);
    expect(metrics.connections.failurePct).toBe(33.3);
    expect(metrics.connections.fallbackReasons['DataChannel 已关闭']).toBe(1);
  });
});

describe('multi-region TURN configuration', () => {
  const REGION_A_SECRET = 'a'.repeat(48);
  const REGION_B_SECRET = 'b'.repeat(48);

  function regionOptions(overrides: Partial<IceConfigOptions> = {}): IceConfigOptions {
    return options({
      turnUrls: [],
      turnSecret: null,
      turnRegions: [
        { id: 'cn', urls: ['turn:cn.turn.example.test:3478?transport=udp'], secret: REGION_A_SECRET },
        { id: 'us', urls: ['turn:us.turn.example.test:3478?transport=udp'], secret: REGION_B_SECRET },
      ],
      defaultRegion: 'cn',
      ...overrides,
    });
  }

  it('parses TURN_REGIONS and rejects malformed entries', () => {
    const valid = parseTurnRegions(JSON.stringify([
      { id: 'CN', urls: 'turn:cn.example.test:3478?transport=udp, turns:cn.example.test:5349?transport=tcp', sharedSecret: REGION_A_SECRET },
    ]));
    expect(valid.error).toBeNull();
    expect(valid.regions).toEqual([{
      id: 'cn',
      urls: ['turn:cn.example.test:3478?transport=udp', 'turns:cn.example.test:5349?transport=tcp'],
      secret: REGION_A_SECRET,
    }]);
    expect(parseTurnRegions(undefined)).toEqual({ regions: [], error: null });
    expect(parseTurnRegions('not-json').error).toBeTruthy();
    expect(parseTurnRegions('[]').error).toBeTruthy();
    expect(parseTurnRegions(JSON.stringify([{ id: 'bad id', urls: ['turn:a:3478'], sharedSecret: REGION_A_SECRET }])).error).toBeTruthy();
    expect(parseTurnRegions(JSON.stringify([
      { id: 'cn', urls: ['turn:a:3478'], sharedSecret: REGION_A_SECRET },
      { id: 'cn', urls: ['turn:b:3478'], sharedSecret: REGION_B_SECRET },
    ])).error).toBeTruthy();
    expect(parseTurnRegions(JSON.stringify([{ id: 'cn', urls: ['stun:a:3478'], sharedSecret: REGION_A_SECRET }])).error).toBeTruthy();
    expect(parseTurnRegions(JSON.stringify([{ id: 'cn', urls: ['turn:a:3478'], sharedSecret: 'short' }])).error).toBeTruthy();
  });

  it('reads region options from the environment', () => {
    const opts = getIceConfigOptions({
      ICE_STUN_URLS: 'stun:stun.example.test:3478',
      TURN_REGIONS: JSON.stringify([
        { id: 'cn', urls: ['turn:cn.example.test:3478'], sharedSecret: REGION_A_SECRET },
        { id: 'us', urls: ['turn:us.example.test:3478'], sharedSecret: REGION_B_SECRET },
      ]),
      TURN_DEFAULT_REGION: 'US',
    } as NodeJS.ProcessEnv);
    expect(opts.turnRegions).toHaveLength(2);
    expect(opts.turnRegionsError).toBeNull();
    expect(opts.defaultRegion).toBe('us');
    expect(isTurnConfigured(opts)).toBe(true);
    expect(isTurnConfigured(opts, 'us')).toBe(true);
  });

  it('selects the requested region and falls back to the default region', () => {
    const opts = regionOptions();
    expect(resolveTurnConfig(opts, 'US')).toMatchObject({ region: 'us' });
    expect(resolveTurnConfig(opts, 'unknown')).toMatchObject({ region: 'cn' });

    const requested = buildIceConfig({ role: 'client', identity: 'c1', options: opts, region: 'us' });
    expect(requested.ok).toBe(true);
    if (!requested.ok) return;
    expect(requested.data.region).toBe('us');
    expect(requested.data.turnEnabled).toBe(true);
    const turn = requested.data.iceServers.find((server) => server.username);
    expect(turn?.urls).toEqual(['turn:us.turn.example.test:3478?transport=udp']);
    const expected = createHmac('sha1', REGION_B_SECRET).update(turn!.username!).digest('base64');
    expect(turn?.credential).toBe(expected);

    const fallback = buildIceConfig({ role: 'client', identity: 'c1', options: opts, region: 'unknown' });
    expect(fallback.ok).toBe(true);
    if (!fallback.ok) return;
    expect(fallback.data.region).toBe('cn');
    expect(fallback.data.iceServers.find((server) => server.username)?.urls)
      .toEqual(['turn:cn.turn.example.test:3478?transport=udp']);
  });

  it('fails closed when TURN_REGIONS is invalid and rejects bad defaults in production', () => {
    const broken = options({ turnRegions: [], turnRegionsError: 'TURN_REGIONS 不是合法 JSON' });
    const result = buildIceConfig({ role: 'host', identity: 'h1', options: broken });
    expect(result).toMatchObject({ ok: false, code: 'ICE_CONFIG_UNAVAILABLE' });
    expect(isTurnConfigured(broken)).toBe(false);

    const opts = regionOptions({ defaultRegion: 'missing' });
    expect(() => validateTurnConfiguration(opts, 'production')).toThrow(/TURN_DEFAULT_REGION/);
    expect(() => validateTurnConfiguration(regionOptions(), 'production')).not.toThrow();
    expect(() => validateTurnConfiguration(broken, 'production')).toThrow(/TURN 配置无效/);
  });
});
