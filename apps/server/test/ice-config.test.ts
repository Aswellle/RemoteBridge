import { afterEach, describe, expect, it } from 'vitest';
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
    // coturn use-auth-secret 规定 username=<expiry>:rb:<scope>、credential=base64(HMAC-SHA1(secret, username))。
    // 期望值按该规则离线算出后以常量断言，测试内不再实现弱算法。
    expect(username).toBe('1700000600:rb:client:0b5e4487c53c2cfe');
    expect(credential).toBe('OlUZvzveSF7FhSEP1qKEQDKm7Mc=');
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

    const now = 1_700_000_000_000;
    const requested = buildIceConfig({ role: 'client', identity: 'c1', options: opts, region: 'us', now });
    expect(requested.ok).toBe(true);
    if (!requested.ok) return;
    expect(requested.data.region).toBe('us');
    expect(requested.data.turnEnabled).toBe(true);
    const turn = requested.data.iceServers.find((server) => server.username);
    expect(turn?.urls).toEqual(['turn:us.turn.example.test:3478?transport=udp']);
    // 选中的区域必须使用该区域自己的 shared secret 签发凭证。
    // 期望值按 coturn REST 规则（HMAC-SHA1，username=<expiry>:rb:<scope>）离线算出，
    // 此处以常量形式断言，避免在测试里再实现一次弱算法。
    expect(turn?.username).toBe('1700000600:rb:client:2eace7f233c8813b');
    expect(turn?.credential).toBe('jiHtecWI/DnGybac8XV+32dYQRQ=');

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

describe('ICE config rollout fields', () => {
  it('omits p2pEnabled when no rollout decision is supplied', () => {
    const result = buildIceConfig({ role: 'host', identity: 'host-1', options: options() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.p2pEnabled).toBeUndefined();
    expect(result.data.cohort).toBeUndefined();
  });

  it('reports the rollout decision and cohort when supplied', () => {
    const enabled = buildIceConfig({
      role: 'client',
      identity: 'c1',
      options: options(),
      rollout: { enabled: true, cohort: 'p25' },
    });
    expect(enabled.ok && enabled.data.p2pEnabled).toBe(true);
    expect(enabled.ok && enabled.data.cohort).toBe('p25');

    const disabled = buildIceConfig({
      role: 'client',
      identity: 'c2',
      options: options(),
      rollout: { enabled: false, cohort: null },
    });
    expect(disabled.ok && disabled.data.p2pEnabled).toBe(false);
    expect(disabled.ok && disabled.data.cohort).toBeUndefined();
    // 灰度关闭 P2P 不应影响 TURN 凭证的签发
    expect(disabled.ok && disabled.data.turnEnabled).toBe(true);
  });
});

describe('ICE config available regions', () => {
  const REGION_SECRET = 'r'.repeat(48);
  const regions = [
    { id: 'cn', urls: ['turn:cn.example.test:3478'], secret: REGION_SECRET },
    { id: 'us', urls: ['turn:us.example.test:3478'], secret: REGION_SECRET },
  ];

  it('lists every region when multiple are configured', () => {
    const result = buildIceConfig({
      role: 'host',
      identity: 'host-1',
      options: options({ turnRegions: regions, defaultRegion: 'cn' }),
      region: 'us',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.region).toBe('us');
    expect(result.data.availableRegions).toEqual(['cn', 'us']);
  });

  it('omits the list for a single region or single-region config', () => {
    const single = buildIceConfig({
      role: 'host',
      identity: 'host-1',
      options: options({ turnRegions: [regions[0]], defaultRegion: 'cn' }),
    });
    expect(single.ok && single.data.availableRegions).toBeUndefined();

    const legacy = buildIceConfig({ role: 'host', identity: 'host-1', options: options() });
    expect(legacy.ok && legacy.data.availableRegions).toBeUndefined();
  });
});
