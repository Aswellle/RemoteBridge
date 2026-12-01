import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ResourceRegistry,
  PREVIEW_MAX_USES,
} from '../src/routes/resource-registry';

afterEach(() => {
  vi.useRealTimers();
});

function createDownload(reg: ResourceRegistry): string {
  const id = reg.create('/data/file.txt', 'session-1', 'host-1', 'client-1', 'download');
  expect(id).toBeTruthy();
  return id as string;
}

describe('ResourceRegistry', () => {
  it('binds a grant to the creating client and session', () => {
    const reg = new ResourceRegistry();
    const id = createDownload(reg);

    expect(reg.consume(id, 'client-2', 'session-1')).toBeUndefined();
    expect(reg.consume(id, 'client-1', 'session-2')).toBeUndefined();

    const record = reg.consume(id, 'client-1', 'session-1');
    expect(record).toMatchObject({
      filePath: '/data/file.txt',
      hostId: 'host-1',
      clientId: 'client-1',
      sessionId: 'session-1',
      mode: 'download',
    });
  });

  it('invalidates a single grant by id', () => {
    const reg = new ResourceRegistry();
    const id = createDownload(reg);

    expect(reg.invalidate(id)).toBe(true);
    expect(reg.resolve(id)).toBeUndefined();
    expect(reg.invalidate(id)).toBe(false);
  });

  it('consumes a download grant only once', () => {
    const reg = new ResourceRegistry();
    const id = createDownload(reg);

    expect(reg.consume(id, 'client-1', 'session-1')).toBeDefined();
    expect(reg.consume(id, 'client-1', 'session-1')).toBeUndefined();
    expect(reg.size).toBe(0);
  });

  it('does not consume the grant for a mismatched client', () => {
    const reg = new ResourceRegistry();
    const id = createDownload(reg);

    expect(reg.consume(id, 'attacker', 'session-1')).toBeUndefined();
    expect(reg.consume(id, 'client-1', 'session-1')).toBeDefined();
  });

  it('allows a preview grant to be reused up to its limit', () => {
    const reg = new ResourceRegistry();
    const id = reg.create('/data/pic.png', 's', 'h', 'c', 'preview') as string;

    for (let i = 0; i < PREVIEW_MAX_USES; i++) {
      expect(reg.consume(id, 'c', 's')).toBeDefined();
    }
    expect(reg.consume(id, 'c', 's')).toBeUndefined();
    expect(reg.size).toBe(0);
  });

  it('expires grants after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const reg = new ResourceRegistry(50);
    const id = createDownload(reg);

    vi.setSystemTime(1_049);
    expect(reg.resolve(id)).toBeDefined();

    vi.setSystemTime(1_050);
    expect(reg.resolve(id)).toBeUndefined();
    expect(reg.size).toBe(0);
  });

  it('rejects new grants at capacity and recovers after cleanup', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const reg = new ResourceRegistry(50, 2);

    expect(reg.create('/a', 's', 'h', 'c', 'download')).toBeTruthy();
    expect(reg.create('/b', 's', 'h', 'c', 'download')).toBeTruthy();
    expect(reg.create('/c', 's', 'h', 'c', 'download')).toBeNull();

    vi.setSystemTime(1_100);
    expect(reg.create('/c', 's', 'h', 'c', 'download')).toBeTruthy();
    expect(reg.size).toBe(1);
  });

  it('invalidates grants by session, host and client', () => {
    const reg = new ResourceRegistry();
    reg.create('/a', 'session-1', 'host-1', 'client-1', 'download');
    reg.create('/b', 'session-1', 'host-1', 'client-2', 'download');
    reg.create('/c', 'session-2', 'host-2', 'client-3', 'download');

    expect(reg.invalidateSession('session-1')).toBe(2);
    expect(reg.size).toBe(1);

    expect(reg.invalidateClient('client-3')).toBe(1);
    expect(reg.size).toBe(0);

    reg.create('/d', 'session-3', 'host-3', 'client-4', 'download');
    expect(reg.invalidateHost('host-3')).toBe(1);
    expect(reg.size).toBe(0);
  });

  it('cleanup removes only expired grants', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const reg = new ResourceRegistry(100);
    reg.create('/old', 's', 'h', 'c', 'download');

    vi.setSystemTime(1_050);
    reg.create('/fresh', 's', 'h', 'c', 'download');

    vi.setSystemTime(1_149);
    expect(reg.cleanup()).toBe(1);
    expect(reg.size).toBe(1);
  });
});
