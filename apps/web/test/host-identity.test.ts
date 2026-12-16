import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign, webcrypto, type KeyObject } from 'node:crypto';
import type { RtcHostIdentityProof } from '@remotebridge/shared';
import {
  buildHostIdentityPayload,
  clearPinnedHostIdentity,
  extractSdpFingerprint,
  generateIdentityChallenge,
  loadPinnedHostIdentity,
  verifyAndPinHostIdentity,
  verifyHostIdentityProof,
} from '../src/lib/peer/host-identity';

const FINGERPRINT = `sha-256 ${Array.from({ length: 32 }, (_, i) =>
  i.toString(16).padStart(2, '0').toUpperCase(),
).join(':')}`;

interface TestHostIdentity {
  publicKeySpkiBase64Url: string;
  privateKey: KeyObject;
}

function createHostIdentity(): TestHostIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKeySpkiBase64Url: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey,
  };
}

function makeProof(
  identity: TestHostIdentity,
  input: { sessionId: string; clientId?: string; challenge: string; fingerprint?: string },
): RtcHostIdentityProof {
  const fingerprint = input.fingerprint ?? FINGERPRINT;
  const payload = buildHostIdentityPayload({
    sessionId: input.sessionId,
    clientId: input.clientId,
    challenge: input.challenge,
    fingerprint,
  });
  return {
    version: 1,
    algorithm: 'ecdsa-p256-sha256',
    publicKey: identity.publicKeySpkiBase64Url,
    fingerprint,
    signature: sign('sha256', Buffer.from(payload, 'utf8'), {
      key: identity.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url'),
  };
}

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number { return this.data.size; }
  clear(): void { this.data.clear(); }
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string): void { this.data.delete(key); }
  setItem(key: string, value: string): void { this.data.set(key, value); }
}

const ANSWER_SDP = `v=0\r\na=fingerprint:sha-256 ${FINGERPRINT.slice(8)}\r\n`;

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('host identity verification', () => {
  it('generates random base64url challenges', () => {
    const first = generateIdentityChallenge();
    const second = generateIdentityChallenge();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
  });

  it('extracts and normalizes sha-256 fingerprints from SDP', () => {
    expect(extractSdpFingerprint(ANSWER_SDP)).toBe(FINGERPRINT);
    expect(extractSdpFingerprint('v=0\r\na=fingerprint:sha-1 AA:BB\r\n')).toBeNull();
    expect(extractSdpFingerprint('v=0\r\n')).toBeNull();
  });

  it('verifies a valid proof and rejects invalid or mismatched ones', async () => {
    const identity = createHostIdentity();
    const challenge = generateIdentityChallenge();
    const proof = makeProof(identity, { sessionId: 'session-1', clientId: 'client-1', challenge });

    await expect(verifyHostIdentityProof({
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge,
      sdp: ANSWER_SDP,
      proof,
    })).resolves.toEqual({ ok: true, status: 'verified' });

    await expect(verifyHostIdentityProof({
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge,
      sdp: ANSWER_SDP,
      proof: undefined,
    })).resolves.toEqual({ ok: false, reason: 'missing' });

    await expect(verifyHostIdentityProof({
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge,
      sdp: ANSWER_SDP,
      proof: { ...proof, fingerprint: FINGERPRINT.replace(/^sha-256 ./, 'sha-256 00:') },
    })).resolves.toEqual({ ok: false, reason: 'fingerprint_mismatch' });

    await expect(verifyHostIdentityProof({
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge: generateIdentityChallenge(),
      sdp: ANSWER_SDP,
      proof,
    })).resolves.toEqual({ ok: false, reason: 'invalid' });

    await expect(verifyHostIdentityProof({
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge,
      sdp: ANSWER_SDP,
      proof: { ...proof, algorithm: 'rsa-sha1' as RtcHostIdentityProof['algorithm'] },
    })).resolves.toEqual({ ok: false, reason: 'invalid' });
  });

  it('pins the host key on first use and rejects a changed key', async () => {
    const storage = new MemoryStorage();
    const identity = createHostIdentity();
    const challenge = generateIdentityChallenge();
    const proof = makeProof(identity, { sessionId: 'session-1', clientId: 'client-1', challenge });
    const input = {
      hostId: 'host-1',
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge,
      sdp: ANSWER_SDP,
      proof,
      storage,
    };

    await expect(verifyAndPinHostIdentity(input)).resolves.toEqual({ ok: true, status: 'pinned' });
    expect(loadPinnedHostIdentity('host-1', storage)?.publicKey).toBe(identity.publicKeySpkiBase64Url);
    await expect(verifyAndPinHostIdentity(input)).resolves.toEqual({ ok: true, status: 'verified' });

    const other = createHostIdentity();
    await expect(verifyAndPinHostIdentity({
      ...input,
      proof: makeProof(other, { sessionId: 'session-1', clientId: 'client-1', challenge }),
    })).resolves.toEqual({ ok: false, reason: 'pinned_key_mismatch' });

    clearPinnedHostIdentity('host-1', storage);
    expect(loadPinnedHostIdentity('host-1', storage)).toBeNull();
  });
});
