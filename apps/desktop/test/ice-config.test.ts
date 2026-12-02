import { describe, expect, it } from 'vitest';
import { getRtcIceConfig, parseStunUrls } from '../src/main/peer/ice-config';

describe('parseStunUrls', () => {
  it('returns no servers by default', () => {
    expect(parseStunUrls(undefined)).toEqual([]);
    expect(parseStunUrls('')).toEqual([]);
  });

  it('accepts stun/stuns urls and trims whitespace', () => {
    expect(parseStunUrls(' stun:stun.example.test:3478 , stuns:stun.example.test:5349 ')).toEqual([
      'stun:stun.example.test:3478',
      'stuns:stun.example.test:5349',
    ]);
  });

  it('rejects turn/plain urls and deduplicates', () => {
    expect(parseStunUrls('turn:turn.example.test:3478,http://x,stun:a:1,stun:a:1')).toEqual([
      'stun:a:1',
    ]);
  });
});

describe('getRtcIceConfig', () => {
  it('defaults to all candidates and no servers', () => {
    expect(getRtcIceConfig({})).toEqual({ iceServers: [], iceTransportPolicy: 'all' });
  });

  it('reads stun urls and relay-only policy', () => {
    expect(getRtcIceConfig({
      RTC_STUN_URLS: 'stun:stun.example.test:3478',
      RTC_ICE_POLICY: 'relay',
    })).toEqual({
      iceServers: ['stun:stun.example.test:3478'],
      iceTransportPolicy: 'relay',
    });
  });

  it('falls back to all for unknown policies', () => {
    expect(getRtcIceConfig({ RTC_ICE_POLICY: 'weird' }).iceTransportPolicy).toBe('all');
  });
});
