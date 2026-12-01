/**
 * Opaque Resource Handle registry.
 *
 * Maps opaque UUIDs to file resource metadata (filePath, session, host, client).
 * Prevents filePath exposure in URLs and provides a traversal-safe
 * indirection layer for file access.
 *
 * Semantics:
 * - download grants are single-use (consumed atomically before the tunnel starts)
 * - preview grants are reusable for a bounded number of requests within the TTL
 * - every lookup verifies clientId + sessionId binding
 * - session/host revocation invalidates the associated grants
 * - the map is process-local; multi-instance deployments are not supported
 */

import { randomUUID } from 'node:crypto';

export const RESOURCE_TTL_MS = 30 * 60 * 1000;
export const MAX_RESOURCES = 1000;
export const DOWNLOAD_MAX_USES = 1;
export const PREVIEW_MAX_USES = 10;

export interface ResourceRecord {
  resourceId: string;
  filePath: string;
  sessionId: string;
  hostId: string;
  clientId: string;
  mode: 'download' | 'preview';
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  uses: number;
}

export class ResourceRegistry {
  private resources = new Map<string, ResourceRecord>();
  private readonly ttlMs: number;
  private readonly maxResources: number;

  constructor(ttlMs: number = RESOURCE_TTL_MS, maxResources: number = MAX_RESOURCES) {
    this.ttlMs = ttlMs;
    this.maxResources = maxResources;
  }

  /**
   * Create an opaque resource ID for a file path.
   * Returns null when the registry is at capacity (caller must not treat the
   * request as if a handle exists).
   */
  create(
    filePath: string,
    sessionId: string,
    hostId: string,
    clientId: string,
    mode: 'download' | 'preview',
  ): string | null {
    this.cleanup();
    if (this.resources.size >= this.maxResources) {
      return null;
    }

    const now = Date.now();
    const resourceId = randomUUID();
    this.resources.set(resourceId, {
      resourceId,
      filePath,
      sessionId,
      hostId,
      clientId,
      mode,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      maxUses: mode === 'download' ? DOWNLOAD_MAX_USES : PREVIEW_MAX_USES,
      uses: 0,
    });
    return resourceId;
  }

  /** Look up a resource without consuming it. Returns undefined if missing/expired. */
  resolve(resourceId: string): ResourceRecord | undefined {
    const record = this.resources.get(resourceId);
    if (!record) return undefined;
    if (Date.now() >= record.expiresAt) {
      this.resources.delete(resourceId);
      return undefined;
    }
    return record;
  }

  /**
   * Atomically consume a resource for a specific client/session.
   *
   * Download grants are deleted on success so a concurrent second request
   * cannot reuse them. Preview grants stay until maxUses/TTL is reached.
   * A wrong clientId/sessionId never consumes the grant (prevents denial of
   * service against the legitimate holder).
   */
  consume(
    resourceId: string,
    clientId: string,
    sessionId: string,
  ): ResourceRecord | undefined {
    const record = this.resolve(resourceId);
    if (!record) return undefined;
    if (record.clientId !== clientId || record.sessionId !== sessionId) {
      return undefined;
    }

    record.uses += 1;
    if (record.uses >= record.maxUses) {
      this.resources.delete(resourceId);
    }
    return record;
  }

  /** Remove one grant by id. Returns true when a grant existed. */
  invalidate(resourceId: string): boolean {
    return this.resources.delete(resourceId);
  }

  /** Invalidate all grants belonging to a revoked session. Returns number removed. */
  invalidateSession(sessionId: string): number {
    let count = 0;
    for (const [id, record] of this.resources) {
      if (record.sessionId === sessionId) {
        this.resources.delete(id);
        count++;
      }
    }
    return count;
  }

  /** Invalidate all grants for a host that went offline. Returns number removed. */
  invalidateHost(hostId: string): number {
    let count = 0;
    for (const [id, record] of this.resources) {
      if (record.hostId === hostId) {
        this.resources.delete(id);
        count++;
      }
    }
    return count;
  }

  /** Invalidate all grants for a client connection that closed. Returns number removed. */
  invalidateClient(clientId: string): number {
    let count = 0;
    for (const [id, record] of this.resources) {
      if (record.clientId === clientId) {
        this.resources.delete(id);
        count++;
      }
    }
    return count;
  }

  /** Clean up expired resources. Returns number cleaned. */
  cleanup(): number {
    const now = Date.now();
    let count = 0;
    for (const [id, record] of this.resources) {
      if (now >= record.expiresAt) {
        this.resources.delete(id);
        count++;
      }
    }
    return count;
  }

  /** Resource count (for monitoring). */
  get size(): number {
    return this.resources.size;
  }
}

/** Singleton resource registry */
export const resourceRegistry = new ResourceRegistry();
