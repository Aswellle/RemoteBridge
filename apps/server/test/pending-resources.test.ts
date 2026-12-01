import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  MAX_PENDING_RESOURCES,
  PENDING_RESOURCE_TTL_MS,
  clearPendingResources,
  dropPendingResource,
  dropPendingResourcesForClient,
  dropPendingResourcesForSession,
  getPendingResource,
  pendingResourceCount,
  sweepPendingResources,
  takePendingResource,
  trackPendingResource,
} from '../src/ws/pending-resources';
import { resourceRegistry } from '../src/routes/resource-registry';

beforeEach(() => {
  clearPendingResources();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('pending resource tracking', () => {
  it('stores and removes a grant by requestId', () => {
    trackPendingResource('req-1', 'res-1', 'session-1', 'client-1');

    expect(getPendingResource('req-1')).toMatchObject({
      resourceId: 'res-1',
      sessionId: 'session-1',
      clientId: 'client-1',
    });

    const taken = takePendingResource('req-1');
    expect(taken?.resourceId).toBe('res-1');
    expect(getPendingResource('req-1')).toBeUndefined();
    expect(pendingResourceCount()).toBe(0);
  });

  it('drops entries by session and client', () => {
    trackPendingResource('req-1', 'res-1', 'session-1', 'client-1');
    trackPendingResource('req-2', 'res-2', 'session-1', 'client-2');
    trackPendingResource('req-3', 'res-3', 'session-2', 'client-3');

    expect(dropPendingResourcesForSession('session-1')).toBe(2);
    expect(pendingResourceCount()).toBe(1);

    expect(dropPendingResourcesForClient('client-3')).toBe(1);
    expect(pendingResourceCount()).toBe(0);
  });

  it('removes a single entry on error', () => {
    trackPendingResource('req-1', 'res-1', 'session-1', 'client-1');
    expect(dropPendingResource('req-1')).toBe(true);
    expect(dropPendingResource('req-1')).toBe(false);
  });

  it('sweeps entries that never received a Host response', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    trackPendingResource('req-1', 'res-1', 'session-1', 'client-1');

    vi.setSystemTime(1_000 + PENDING_RESOURCE_TTL_MS - 1);
    expect(sweepPendingResources()).toBe(0);

    vi.setSystemTime(1_000 + PENDING_RESOURCE_TTL_MS);
    expect(sweepPendingResources()).toBe(1);
    expect(pendingResourceCount()).toBe(0);
  });

  it('invalidates the grant when a pending entry expires or is dropped', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    const sweptId = resourceRegistry.create('/data/swept.txt', 'session-1', 'host-1', 'client-1', 'download');
    expect(sweptId).toBeTruthy();
    trackPendingResource('req-swept', sweptId as string, 'session-1', 'client-1');

    const droppedId = resourceRegistry.create('/data/dropped.txt', 'session-1', 'host-1', 'client-1', 'download');
    expect(droppedId).toBeTruthy();
    trackPendingResource('req-dropped', droppedId as string, 'session-1', 'client-1');

    expect(dropPendingResource('req-dropped')).toBe(true);
    expect(resourceRegistry.resolve(droppedId as string)).toBeUndefined();

    vi.setSystemTime(1_000 + PENDING_RESOURCE_TTL_MS);
    expect(sweepPendingResources()).toBe(1);
    expect(resourceRegistry.resolve(sweptId as string)).toBeUndefined();
  });

  it('keeps the map bounded by evicting the oldest entry', () => {
    for (let i = 0; i < MAX_PENDING_RESOURCES + 5; i++) {
      trackPendingResource('req-' + i, 'res-' + i, 'session-1', 'client-1');
    }

    expect(pendingResourceCount()).toBe(MAX_PENDING_RESOURCES);
    expect(getPendingResource('req-0')).toBeUndefined();
    expect(getPendingResource('req-' + (MAX_PENDING_RESOURCES + 4))).toBeDefined();
  });
});
