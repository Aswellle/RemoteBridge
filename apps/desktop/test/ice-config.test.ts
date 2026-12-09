import { describe, expect, it } from 'vitest';
import {
  buildRtcIceConfigFromApi,
  getRtcIceConfig,
  hasTurnServer,
  isIceConfigUsable,
  parseStunUrls,
  parseTurnServer,
} from '../src/main/peer/ice-config';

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

describe('desktop ICE config', () => {
  it('defaults to all candidates and no servers', () => {
    expect(getRtcIceConfig({})).toEqual({ iceServers: [], iceTransportPolicy: 'all' });
  });

  it('falls back to all for unknown policies', () => {
    expect(getRtcIceConfig({ RTC_ICE_POLICY: 'weird' }).iceTransportPolicy).toBe('all');
  });
  it('parses turn/turns URLs into node-datachannel servers', () => {
    expect(parseTurnServer('turn:turn.example.test:3478?transport=udp', 'u', 'p')).toEqual({
      hostname: 'turn.example.test',
      port: 3478,
      relayType: 'TurnUdp',
      username: 'u',
      password: 'p',
    });
    expect(parseTurnServer('turn:turn.example.test?transport=tcp')).toMatchObject({
      port: 3478,
      relayType: 'TurnTcp',
    });
    expect(parseTurnServer('turns:turn.example.test:5349?transport=tcp')).toMatchObject({
      port: 5349,
      relayType: 'TurnTls',
    });
    expect(parseTurnServer('turns:turn.example.test')).toMatchObject({
      port: 5349,
      relayType: 'TurnTls',
    });
    expect(parseTurnServer('turn:[2001:db8::1]:3478')).toMatchObject({
      hostname: '2001:db8::1',
      port: 3478,
    });
    expect(parseTurnServer('ftp://turn.example.test')).toBeNull();
    expect(parseTurnServer('turn:')).toBeNull();
    expect(parseTurnServer('turn:host:99999')).toBeNull();
  });

  it('reads static env fallback including TURN credentials', () => {
    const config = getRtcIceConfig({
      RTC_STUN_URLS: 'stun:stun.example.test:3478, ftp://bad',
      RTC_TURN_URLS: 'turn:turn.example.test:3478?transport=tcp',
      RTC_TURN_USERNAME: 'user',
      RTC_TURN_PASSWORD: 'pass',
      RTC_ICE_POLICY: 'relay',
    } as NodeJS.ProcessEnv);
    expect(config.iceTransportPolicy).toBe('relay');
    expect(config.iceServers).toEqual([
      'stun:stun.example.test:3478',
      {
        hostname: 'turn.example.test',
        port: 3478,
        relayType: 'TurnTcp',
        username: 'user',
        password: 'pass',
      },
    ]);
    expect(hasTurnServer(config)).toBe(true);
    expect(isIceConfigUsable(config)).toBe(true);
  });

  it('builds structured servers from the server ICE response', () => {
    const config = buildRtcIceConfigFromApi({
      iceServers: [
        { urls: ['stun:stun.example.test:3478'] },
        {
          urls: ['turn:turn.example.test:3478?transport=udp', 'turns:turn.example.test:5349'],
          username: '1700000000:rb:host:abc',
          credential: 'secret-credential',
        },
      ],
      policy: 'all',
    });
    expect(config.iceServers).toHaveLength(3);
    expect(config.iceServers[1]).toMatchObject({
      hostname: 'turn.example.test',
      relayType: 'TurnUdp',
      username: '1700000000:rb:host:abc',
      password: 'secret-credential',
    });
    expect(config.iceServers[2]).toMatchObject({ relayType: 'TurnTls' });
    expect(config.iceTransportPolicy).toBe('all');
  });

  it('keeps relay policy strict and marks configs without TURN unusable', () => {
    const relay = buildRtcIceConfigFromApi({
      iceServers: [{ urls: ['stun:stun.example.test:3478'] }],
      policy: 'relay',
    });
    expect(relay.iceTransportPolicy).toBe('relay');
    expect(isIceConfigUsable(relay)).toBe(false);

    const envRelay = buildRtcIceConfigFromApi(
      { iceServers: [], policy: 'all' },
      { RTC_ICE_POLICY: 'relay' } as NodeJS.ProcessEnv,
    );
    expect(envRelay.iceTransportPolicy).toBe('relay');
  });
});
