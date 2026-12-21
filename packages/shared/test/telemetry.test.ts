import { describe, it, expect } from 'vitest';
import {
  TELEMETRY_SCHEMA_VERSION,
  TelemetrySampler,
  buildTelemetryCorrelation,
  isTelemetryEnabled,
  sanitizeTelemetryText,
  scrubTelemetrySample,
} from '../src/telemetry';

describe('scrubTelemetrySample — 只保留白名单字段', () => {
  it('drops unknown fields such as fileName / filePath / content / token', () => {
    const sample = scrubTelemetrySample({
      schemaVersion: 1,
      path: 'direct',
      fileName: 'secret-plan.docx',
      filePath: 'C:/Users/me/Documents/secret-plan.docx',
      content: 'hello',
      token: 'abc.def.ghi',
      cookie: ['rb', '_access', '=', 'sample'].join(''),
      correlation: { connectionId: 'conn-1' },
      handshakeMs: 120,
    });
    expect(sample).toEqual({
      schemaVersion: 1,
      path: 'direct',
      correlation: { connectionId: 'conn-1' },
      handshakeMs: 120,
    });
    const raw = JSON.stringify(sample);
    expect(raw).not.toContain('secret-plan');
    expect(raw).not.toContain('rb_access');
  });

  it('rejects invalid path values', () => {
    const sample = scrubTelemetrySample({ path: 'not-a-path' });
    expect(sample.path).toBeUndefined();
  });

  it('keeps all allowed correlation ids with generation', () => {
    const sample = scrubTelemetrySample({
      correlation: {
        connectionId: 'c-1',
        sessionId: 's-1',
        transferId: 't-1',
        attemptId: 'a-1',
        peerGeneration: 3,
        extra: 'ignored',
      },
    });
    expect(sample.correlation).toEqual({
      connectionId: 'c-1',
      sessionId: 's-1',
      transferId: 't-1',
      attemptId: 'a-1',
      peerGeneration: 3,
    });
  });

  it('rejects unsafe correlation ids (paths, whitespace)', () => {
    const sample = scrubTelemetrySample({
      correlation: { connectionId: '../etc/passwd', sessionId: 'has space', transferId: 'ok-1' },
    });
    expect(sample.correlation).toEqual({ transferId: 'ok-1' });
  });

  it('clamps metric values and drops negative/non-finite', () => {
    const sample = scrubTelemetrySample({
      handshakeMs: -1,
      iceMs: Number.NaN,
      ttfbMs: Number.POSITIVE_INFINITY,
      throughputBps: 1.9,
      rttMs: 7 * 24 * 60 * 60 * 1000 * 10,
    });
    expect(sample.handshakeMs).toBeUndefined();
    expect(sample.iceMs).toBeUndefined();
    expect(sample.ttfbMs).toBeUndefined();
    expect(sample.throughputBps).toBe(1);
    expect(sample.rttMs).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('sanitizes fallbackReason text', () => {
    const sample = scrubTelemetrySample({
      fallbackReason: 'connect failed /home/alice/secret.txt from 192.168.1.5:54321',
    });
    expect(sample.fallbackReason).toBeDefined();
    expect(sample.fallbackReason).not.toContain('/home/alice');
    expect(sample.fallbackReason).not.toContain('192.168.1.5');
    expect(sample.fallbackReason?.toLowerCase()).toContain('[redacted]');
  });

  it('always stamps the schema version', () => {
    expect(scrubTelemetrySample(null).schemaVersion).toBe(TELEMETRY_SCHEMA_VERSION);
    expect(scrubTelemetrySample('garbage').schemaVersion).toBe(TELEMETRY_SCHEMA_VERSION);
  });
});

describe('sanitizeTelemetryText — 隐私脱敏', () => {
  it('redacts Windows paths', () => {
    const out = sanitizeTelemetryText('open C:\\Users\\welle\\secret\\a.txt failed');
    expect(out).not.toContain('welle');
    expect(out).not.toContain('a.txt');
    expect(out).toContain('[redacted]');
  });

  it('redacts JWT-looking tokens and long base64', () => {
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
    const out = sanitizeTelemetryText(`failed token ${jwt}`);
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });

  it('redacts IPv4 and bracketed IPv6 addresses', () => {
    const out = sanitizeTelemetryText('candidate from [2001:db8::1]:3478 and 10.0.0.7:9');
    expect(out).not.toContain('2001:db8');
    expect(out).not.toContain('10.0.0.7');
  });

  it('keeps short human-readable text', () => {
    expect(sanitizeTelemetryText('ice timeout')).toBe('ice timeout');
  });

  it('truncates to max length and strips control chars', () => {
    const out = sanitizeTelemetryText('word '.repeat(100), 32);
    expect(out?.length).toBe(32);
    expect(sanitizeTelemetryText('bad\u0000text')).toBe('bad text');
  });
});

describe('buildTelemetryCorrelation — 上报侧组装', () => {
  it('keeps the ids the caller supplied and drops the rest', () => {
    expect(buildTelemetryCorrelation({ connectionId: 'conn-1', sessionId: 'sess-1' })).toEqual({
      connectionId: 'conn-1',
      sessionId: 'sess-1',
    });
  });

  it('omits fields that are null, empty or undefined', () => {
    // 可选字段带 undefined 会干扰按字段等值筛选的查询，必须整条不写
    expect(buildTelemetryCorrelation({ connectionId: null, sessionId: undefined, transferId: '' })).toEqual({});
  });

  it('applies the same id rules as scrubTelemetrySample', () => {
    const input = {
      connectionId: 'has space',
      sessionId: 'ok-session',
      transferId: '../etc/passwd',
      attemptId: 'attempt-1',
      peerGeneration: 2,
    };
    // 两端同一套规则：上报时被丢弃的 ID，落进样本时也必须是丢弃状态
    expect(buildTelemetryCorrelation(input)).toEqual({
      sessionId: 'ok-session',
      attemptId: 'attempt-1',
      peerGeneration: 2,
    });
  });

  it('treats generation 0 as a real value', () => {
    // 0 是有效的「第 0 代」，不能被当成缺失值丢掉
    expect(buildTelemetryCorrelation({ peerGeneration: 0 })).toEqual({ peerGeneration: 0 });
  });
});

describe('TelemetrySampler — 采样限频', () => {
  it('samples once per key per interval', () => {
    let now = 1000;
    const sampler = new TelemetrySampler({ minIntervalMs: 1000, now: () => now });
    expect(sampler.shouldSample('conn-1')).toBe(true);
    expect(sampler.shouldSample('conn-1')).toBe(false);
    now += 1000;
    expect(sampler.shouldSample('conn-1')).toBe(true);
    expect(sampler.shouldSample('conn-2')).toBe(true);
    expect(sampler.sampleCount).toBe(3);
  });

  it('stops after maxSamples', () => {
    const sampler = new TelemetrySampler({ minIntervalMs: 0, maxSamples: 2 });
    expect(sampler.shouldSample('a')).toBe(true);
    expect(sampler.shouldSample('b')).toBe(true);
    expect(sampler.shouldSample('c')).toBe(false);
  });
});

describe('isTelemetryEnabled — 可关闭', () => {
  it('defaults on and accepts explicit off values', () => {
    expect(isTelemetryEnabled(undefined)).toBe(true);
    expect(isTelemetryEnabled('')).toBe(true);
    expect(isTelemetryEnabled('0')).toBe(false);
    expect(isTelemetryEnabled('false')).toBe(false);
    expect(isTelemetryEnabled('OFF')).toBe(false);
    expect(isTelemetryEnabled('1')).toBe(true);
  });
});
