import { describe, it, expect } from 'vitest';
import { ConnectionLimiter } from '../src/ws/connection-limits';

describe('ConnectionLimiter', () => {
  it('enforces the per-IP cap and releases slots', () => {
    const limiter = new ConnectionLimiter({ maxPerIp: 2, maxTotal: 10, maxClientsPerHost: 10 });
    const first = limiter.acquire('1.1.1.1');
    const second = limiter.acquire('1.1.1.1');
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(limiter.acquire('1.1.1.1')).toBeNull();
    expect(limiter.totalCount).toBe(2);

    first!.release();
    expect(limiter.acquire('1.1.1.1')).not.toBeNull();
    expect(limiter.totalCount).toBe(2);
  });

  it('enforces the global cap across IPs', () => {
    const limiter = new ConnectionLimiter({ maxPerIp: 5, maxTotal: 2, maxClientsPerHost: 10 });
    expect(limiter.acquire('a')).not.toBeNull();
    expect(limiter.acquire('b')).not.toBeNull();
    expect(limiter.acquire('c')).toBeNull();
  });

  it('enforces the per-host client cap and releases slots', () => {
    const limiter = new ConnectionLimiter({ maxPerIp: 10, maxTotal: 10, maxClientsPerHost: 1 });
    const first = limiter.acquireHostSlot('host-1');
    expect(first).not.toBeNull();
    expect(limiter.acquireHostSlot('host-1')).toBeNull();
    expect(limiter.clientCountForHost('host-1')).toBe(1);

    first!.release();
    expect(limiter.acquireHostSlot('host-1')).not.toBeNull();
  });

  it('release is idempotent', () => {
    const limiter = new ConnectionLimiter({ maxPerIp: 1, maxTotal: 1, maxClientsPerHost: 1 });
    const lease = limiter.acquire('a')!;
    lease.release();
    lease.release();
    expect(limiter.totalCount).toBe(0);
    expect(limiter.acquire('a')).not.toBeNull();
  });
});
