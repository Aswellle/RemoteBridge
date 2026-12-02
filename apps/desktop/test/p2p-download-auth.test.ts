import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import {
  consumeP2pDownloadAuthorization,
  createP2pDownloadAuthorization,
  isP2pDownloadAuthorizationEnabled,
  p2pDownloadAuthorizationCount,
  resetP2pDownloadAuthorizationsForTests,
  setP2pDownloadAuthorizationEnabled,
} from '../src/main/transfer/p2p-download-auth';

const auth = {
  token: 'download-token',
  clientId: 'client-1',
  sessionId: 'session-1',
  expiresAt: 0,
};

describe('p2p download authorization handles', () => {
  beforeEach(() => {
    resetP2pDownloadAuthorizationsForTests();
    setP2pDownloadAuthorizationEnabled(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('issues a handle only when enabled', () => {
    const handle = createP2pDownloadAuthorization({ ...auth, expiresAt: Date.now() + 60_000 });
    expect(handle).toBeTruthy();
    expect(isP2pDownloadAuthorizationEnabled()).toBe(true);

    setP2pDownloadAuthorizationEnabled(false);
    expect(createP2pDownloadAuthorization({ ...auth, expiresAt: Date.now() + 60_000 })).toBeNull();
    expect(p2pDownloadAuthorizationCount()).toBe(0);
  });

  it('consumes the handle once for the bound client and session', () => {
    const handle = createP2pDownloadAuthorization({ ...auth, expiresAt: Date.now() + 60_000 })!;

    expect(consumeP2pDownloadAuthorization(handle, 'client-2', 'session-1')).toBeNull();
    expect(consumeP2pDownloadAuthorization(handle, 'client-1', 'session-2')).toBeNull();
    expect(consumeP2pDownloadAuthorization(handle, 'client-1', 'session-1')).toBe('download-token');
    // 单次使用
    expect(consumeP2pDownloadAuthorization(handle, 'client-1', 'session-1')).toBeNull();
  });

  it('expires handles with the download token TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const handle = createP2pDownloadAuthorization({
      ...auth,
      expiresAt: Date.now() + 1000,
    })!;
    vi.advanceTimersByTime(1500);
    expect(consumeP2pDownloadAuthorization(handle, 'client-1', 'session-1')).toBeNull();
  });

  it('caps the handle table by evicting the oldest entry', () => {
    const expiresAt = Date.now() + 60_000;
    for (let i = 0; i < 513; i++) {
      createP2pDownloadAuthorization({ ...auth, expiresAt });
    }
    expect(p2pDownloadAuthorizationCount()).toBeLessThanOrEqual(512);
  });
});
