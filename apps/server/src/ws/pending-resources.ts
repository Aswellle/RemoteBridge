import { resourceRegistry } from '../routes/resource-registry';

/**
 * Pending resource map: requestId -> resource grant waiting for the Host's
 * RESP_*_READY response.
 *
 * Every terminal path (ready, error, timeout sweep, client/host disconnect,
 * session revocation) must remove the entry, otherwise the grant and its
 * memory stay alive until the resource TTL expires.
 */

export const PENDING_RESOURCE_TTL_MS = 60_000;
export const MAX_PENDING_RESOURCES = 1000;

export interface PendingResource {
  requestId: string;
  resourceId: string;
  sessionId: string;
  clientId: string;
  createdAt: number;
}

const pending = new Map<string, PendingResource>();

/** Discard a grant whose response can no longer reach the client. */
function discardGrant(entry: PendingResource): void {
  resourceRegistry.invalidate(entry.resourceId);
}

/** Remove entries whose Host response never arrived. Returns number swept. */
export function sweepPendingResources(now: number = Date.now()): number {
  let count = 0;
  for (const [requestId, entry] of pending) {
    if (now - entry.createdAt >= PENDING_RESOURCE_TTL_MS) {
      pending.delete(requestId);
      discardGrant(entry);
      count++;
    }
  }
  return count;
}

/**
 * Register a grant for a request. The map is bounded: when full, the oldest
 * entry is evicted (its grant stays valid until the normal TTL, but the
 * response will no longer receive a resourceId).
 */
export function trackPendingResource(
  requestId: string,
  resourceId: string,
  sessionId: string,
  clientId: string,
): void {
  sweepPendingResources();
  if (pending.size >= MAX_PENDING_RESOURCES) {
    const oldest = pending.keys().next().value;
    if (oldest !== undefined) {
      const evicted = pending.get(oldest);
      pending.delete(oldest);
      if (evicted) discardGrant(evicted);
    }
  }
  pending.set(requestId, {
    requestId,
    resourceId,
    sessionId,
    clientId,
    createdAt: Date.now(),
  });
}

export function getPendingResource(requestId: string): PendingResource | undefined {
  return pending.get(requestId);
}

/** Remove and return the entry (success path and explicit cleanup). */
export function takePendingResource(requestId: string): PendingResource | undefined {
  const entry = pending.get(requestId);
  if (entry) pending.delete(requestId);
  return entry;
}

export function dropPendingResource(requestId: string): boolean {
  const entry = pending.get(requestId);
  if (!entry) return false;
  pending.delete(requestId);
  discardGrant(entry);
  return true;
}

export function dropPendingResourcesForSession(sessionId: string): number {
  let count = 0;
  for (const [requestId, entry] of pending) {
    if (entry.sessionId === sessionId) {
      pending.delete(requestId);
      discardGrant(entry);
      count++;
    }
  }
  return count;
}

export function dropPendingResourcesForClient(clientId: string): number {
  let count = 0;
  for (const [requestId, entry] of pending) {
    if (entry.clientId === clientId) {
      pending.delete(requestId);
      discardGrant(entry);
      count++;
    }
  }
  return count;
}

export function pendingResourceCount(): number {
  return pending.size;
}

/** Test helper: clear all entries. */
export function clearPendingResources(): void {
  pending.clear();
}
