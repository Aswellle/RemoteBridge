import { describe, expect, it } from 'vitest';
import { buildBrowserIceConfig, parseStunUrls } from '../src/lib/peer/ice-config';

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
});
