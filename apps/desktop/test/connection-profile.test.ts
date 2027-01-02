import { describe, expect, it } from 'vitest';
import {
  CONNECTION_PROFILE_VERSION,
  deriveModeFromUrls,
  migrateLegacyRelayConfig,
  normalizeConnectionProfile,
  resolveConnectionProfile,
} from '../src/main/config/connection-profile';

const LEGACY_LOCAL = {
  relayUrl: 'ws://127.0.0.1:3002/ws',
  relayApiUrl: 'http://127.0.0.1:3002/api/v1',
};

const LEGACY_REMOTE = {
  relayUrl: 'wss://relay.example.com/ws',
  relayApiUrl: 'https://relay.example.com/api/v1',
};

describe('connection profile migration', () => {
  it('maps loopback relay urls to local', () => {
    const profile = migrateLegacyRelayConfig(LEGACY_LOCAL);
    expect(profile).toMatchObject({
      mode: 'local',
      wsUrl: LEGACY_LOCAL.relayUrl,
      apiUrl: LEGACY_LOCAL.relayApiUrl,
      transferPolicy: 'legacy-ws',
      rtcEnabled: false,
    });
  });

  it('maps non-loopback relay urls to custom', () => {
    expect(migrateLegacyRelayConfig(LEGACY_REMOTE).mode).toBe('custom');
  });

  it('treats a mixed setup as custom', () => {
    expect(
      migrateLegacyRelayConfig({
        relayUrl: 'ws://127.0.0.1:3002/ws',
        relayApiUrl: 'https://relay.example.com/api/v1',
      }).mode,
    ).toBe('custom');
  });

  it('falls back to the provided urls when legacy values are invalid', () => {
    const profile = migrateLegacyRelayConfig(
      { relayUrl: 'ftp://bad', relayApiUrl: 'not-a-url' },
      { fallback: LEGACY_LOCAL },
    );
    expect(profile.wsUrl).toBe(LEGACY_LOCAL.relayUrl);
    expect(profile.apiUrl).toBe(LEGACY_LOCAL.relayApiUrl);
    expect(profile.mode).toBe('local');
  });

  it('canonicalizes localhost / ::1 to 127.0.0.1 for local mode', () => {
    const profile = migrateLegacyRelayConfig({
      relayUrl: 'ws://localhost:3002/ws',
      relayApiUrl: 'http://[::1]:3002/api/v1',
    });
    expect(profile.mode).toBe('local');
    expect(profile.wsUrl).toBe('ws://127.0.0.1:3002/ws');
    expect(profile.apiUrl).toBe('http://127.0.0.1:3002/api/v1');

    const normalized = normalizeConnectionProfile({
      mode: 'local',
      wsUrl: 'ws://localhost:3002/ws',
      apiUrl: 'http://localhost:3002/api/v1',
      transferPolicy: 'legacy-ws',
      rtcEnabled: false,
    });
    expect(normalized?.wsUrl).toBe('ws://127.0.0.1:3002/ws');
    expect(normalized?.apiUrl).toBe('http://127.0.0.1:3002/api/v1');
  });

  it('derives local only when both hosts are loopback', () => {
    expect(deriveModeFromUrls('wss://localhost/ws', 'https://localhost/api/v1')).toBe('local');
    expect(deriveModeFromUrls('ws://[::1]:3002/ws', 'http://[::1]:3002/api/v1')).toBe('local');
    expect(deriveModeFromUrls('wss://relay.example.com/ws', 'https://relay.example.com/api/v1')).toBe('custom');
  });
});

describe('normalizeConnectionProfile', () => {
  it('accepts a valid profile and defaults invalid transfer policies', () => {
    const profile = normalizeConnectionProfile({
      mode: 'custom',
      wsUrl: 'wss://relay.example.com/ws',
      apiUrl: 'https://relay.example.com/api/v1',
      transferPolicy: 'not-a-policy',
      rtcEnabled: true,
      webOrigin: 'https://web.example.com/some/path',
    });
    expect(profile).toMatchObject({
      mode: 'custom',
      transferPolicy: 'legacy-ws',
      rtcEnabled: true,
      webOrigin: 'https://web.example.com',
    });
  });

  it('rejects disallowed protocols, embedded credentials and unknown modes', () => {
    expect(normalizeConnectionProfile({
      mode: 'custom',
      wsUrl: 'http://relay.example.com/ws',
      apiUrl: 'https://relay.example.com/api/v1',
    })).toBeNull();

    expect(normalizeConnectionProfile({
      mode: 'custom',
      wsUrl: 'wss://user:pass@relay.example.com/ws',
      apiUrl: 'https://relay.example.com/api/v1',
    })).toBeNull();

    expect(normalizeConnectionProfile({
      mode: 'peer',
      wsUrl: 'wss://relay.example.com/ws',
      apiUrl: 'https://relay.example.com/api/v1',
    })).toBeNull();
  });
});

describe('resolveConnectionProfile', () => {
  it('migrates a fresh or legacy install without changing behavior', () => {
    const resolution = resolveConnectionProfile({
      stored: null,
      storedVersion: 0,
      legacy: LEGACY_LOCAL,
    });
    expect(resolution.migrated).toBe(true);
    expect(resolution.persist).toBe(true);
    expect(resolution.warning).toBeUndefined();
    expect(resolution.profile.mode).toBe('local');
    expect(resolution.profile.wsUrl).toBe(LEGACY_LOCAL.relayUrl);
  });

  it('keeps a valid stored profile and forces rtc off while the flag is off', () => {
    const stored = {
      mode: 'custom',
      wsUrl: LEGACY_REMOTE.relayUrl,
      apiUrl: LEGACY_REMOTE.relayApiUrl,
      transferPolicy: 'auto',
      rtcEnabled: true,
    };
    const resolution = resolveConnectionProfile({
      stored,
      storedVersion: CONNECTION_PROFILE_VERSION,
      legacy: LEGACY_LOCAL,
      rtcEnabled: false,
    });
    expect(resolution.migrated).toBe(false);
    expect(resolution.persist).toBe(false);
    expect(resolution.profile.mode).toBe('custom');
    expect(resolution.profile.transferPolicy).toBe('auto');
    expect(resolution.profile.rtcEnabled).toBe(false);
  });

  it('treats the env flag as the master switch for a stored profile', () => {
    const stored = {
      mode: 'custom',
      wsUrl: LEGACY_REMOTE.relayUrl,
      apiUrl: LEGACY_REMOTE.relayApiUrl,
      transferPolicy: 'legacy-ws',
      rtcEnabled: false,
    };
    const resolution = resolveConnectionProfile({
      stored,
      storedVersion: CONNECTION_PROFILE_VERSION,
      legacy: LEGACY_LOCAL,
      rtcEnabled: true,
    });
    expect(resolution.profile.rtcEnabled).toBe(true);
  });

  it('does not use a cloud profile until official endpoints are configured', () => {
    const resolution = resolveConnectionProfile({
      stored: {
        mode: 'cloud',
        wsUrl: LEGACY_REMOTE.relayUrl,
        apiUrl: LEGACY_REMOTE.relayApiUrl,
        transferPolicy: 'auto',
        rtcEnabled: true,
      },
      storedVersion: CONNECTION_PROFILE_VERSION,
      legacy: LEGACY_LOCAL,
    });
    expect(resolution.cloudAvailable).toBe(false);
    expect(resolution.persist).toBe(false);
    expect(resolution.profile.mode).toBe('custom');
    expect(resolution.warning).toContain('Connect');
  });

  it('accepts a cloud profile when official endpoints are provided', () => {
    const resolution = resolveConnectionProfile({
      stored: {
        mode: 'cloud',
        wsUrl: 'wss://connect.example.com/ws',
        apiUrl: 'https://connect.example.com/api/v1',
        transferPolicy: 'auto',
        rtcEnabled: false,
      },
      storedVersion: CONNECTION_PROFILE_VERSION,
      legacy: LEGACY_LOCAL,
      cloudEndpoints: {
        wsUrl: 'wss://connect.example.com/ws',
        apiUrl: 'https://connect.example.com/api/v1',
      },
    });
    expect(resolution.cloudAvailable).toBe(true);
    expect(resolution.profile.mode).toBe('connect');
    expect(resolution.profile.webOrigin).toBe('https://connect.example.com');
  });

  it('normalizes the legacy cloud mode to connect', () => {
    const resolution = resolveConnectionProfile({
      stored: {
        mode: 'cloud',
        wsUrl: 'wss://connect.example.com/ws',
        apiUrl: 'https://connect.example.com/api/v1',
        transferPolicy: 'auto',
        rtcEnabled: false,
      },
      storedVersion: CONNECTION_PROFILE_VERSION,
      legacy: LEGACY_LOCAL,
      cloudEndpoints: {
        wsUrl: 'wss://connect.example.com/ws',
        apiUrl: 'https://connect.example.com/api/v1',
      },
    });
    expect(resolution.profile.mode).toBe('connect');
  });

  it('defaults a fresh install to Connect when enabled', () => {
    const resolution = resolveConnectionProfile({
      stored: null,
      storedVersion: 0,
      legacy: LEGACY_LOCAL,
      cloudEndpoints: {
        wsUrl: 'wss://connect.example.com/ws',
        apiUrl: 'https://connect.example.com/api/v1',
        webOrigin: 'https://connect.example.com',
      },
      defaultConnect: true,
      rtcEnabled: true,
    });
    expect(resolution.migrated).toBe(true);
    expect(resolution.persist).toBe(true);
    expect(resolution.profile).toMatchObject({
      mode: 'connect',
      wsUrl: 'wss://connect.example.com/ws',
      apiUrl: 'https://connect.example.com/api/v1',
      webOrigin: 'https://connect.example.com',
      transferPolicy: 'auto',
      rtcEnabled: true,
    });
  });

  it('does not reset an existing self-hosted URL when Connect default is enabled', () => {
    const resolution = resolveConnectionProfile({
      stored: null,
      storedVersion: 0,
      legacy: LEGACY_REMOTE,
      cloudEndpoints: {
        wsUrl: 'wss://connect.example.com/ws',
        apiUrl: 'https://connect.example.com/api/v1',
      },
      defaultConnect: true,
    });
    expect(resolution.profile.mode).toBe('custom');
    expect(resolution.profile.wsUrl).toBe(LEGACY_REMOTE.relayUrl);
  });

  it('falls back to the local profile when Connect endpoints are unavailable', () => {
    const resolution = resolveConnectionProfile({
      stored: null,
      storedVersion: 0,
      legacy: LEGACY_LOCAL,
      defaultConnect: true,
    });
    expect(resolution.profile.mode).toBe('local');
    expect(resolution.cloudAvailable).toBe(false);
  });

  it('warns and migrates when a stored profile has an old version', () => {
    const resolution = resolveConnectionProfile({
      stored: { mode: 'custom' },
      storedVersion: 0,
      legacy: LEGACY_REMOTE,
    });
    expect(resolution.migrated).toBe(true);
    expect(resolution.profile.mode).toBe('custom');
    expect(resolution.warning).toBeDefined();
  });

  it('carries the rtc flag only when explicitly enabled', () => {
    const enabled = resolveConnectionProfile({
      stored: null,
      storedVersion: 0,
      legacy: LEGACY_LOCAL,
      rtcEnabled: true,
    });
    expect(enabled.profile.rtcEnabled).toBe(true);
  });
});
