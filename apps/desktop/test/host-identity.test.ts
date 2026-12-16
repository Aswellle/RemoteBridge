import { describe, expect, it } from 'vitest';
import {
  buildHostIdentityPayload,
  createHostIdentitySigner,
  extractSdpFingerprint,
  generateHostIdentityKey,
  normalizeFingerprint,
  signHostIdentity,
  verifyHostIdentitySignature,
} from '../src/main/peer/host-identity';

const FINGERPRINT = `sha-256 ${Array.from({ length: 32 }, (_, i) =>
  i.toString(16).padStart(2, '0').toUpperCase(),
).join(':')}`;

describe('host identity keys', () => {
  it('generates a P-256 key pair and verifies its signature', () => {
    const keyPair = generateHostIdentityKey();
    expect(keyPair.privateKeyPem).toContain('BEGIN PRIVATE KEY');
    expect(keyPair.publicKeySpkiBase64Url.length).toBeGreaterThan(32);

    const input = {
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge: 'c'.repeat(43),
      fingerprint: FINGERPRINT,
    };
    const signature = signHostIdentity({ ...input, privateKeyPem: keyPair.privateKeyPem });
    expect(verifyHostIdentitySignature({
      publicKeySpkiBase64Url: keyPair.publicKeySpkiBase64Url,
      payload: buildHostIdentityPayload(input),
      signatureBase64Url: signature,
    })).toBe(true);
  });

  it('rejects tampered payloads and other public keys', () => {
    const keyPair = generateHostIdentityKey();
    const other = generateHostIdentityKey();
    const input = {
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge: 'c'.repeat(43),
      fingerprint: FINGERPRINT,
    };
    const signature = signHostIdentity({ ...input, privateKeyPem: keyPair.privateKeyPem });
    const payload = buildHostIdentityPayload(input);

    expect(verifyHostIdentitySignature({
      publicKeySpkiBase64Url: keyPair.publicKeySpkiBase64Url,
      payload: buildHostIdentityPayload({ ...input, challenge: 'd'.repeat(43) }),
      signatureBase64Url: signature,
    })).toBe(false);

    expect(verifyHostIdentitySignature({
      publicKeySpkiBase64Url: other.publicKeySpkiBase64Url,
      payload,
      signatureBase64Url: signature,
    })).toBe(false);

    expect(verifyHostIdentitySignature({
      publicKeySpkiBase64Url: 'not-a-key',
      payload,
      signatureBase64Url: signature,
    })).toBe(false);
  });

  it('builds proofs through the signer bound to the key pair', () => {
    const keyPair = generateHostIdentityKey();
    const signer = createHostIdentitySigner(keyPair);
    const input = {
      sessionId: 'session-1',
      clientId: 'client-1',
      challenge: 'c'.repeat(43),
      fingerprint: FINGERPRINT,
    };
    const proof = signer.signAnswer(input);
    expect(proof).toMatchObject({
      version: 1,
      algorithm: 'ecdsa-p256-sha256',
      publicKey: keyPair.publicKeySpkiBase64Url,
      fingerprint: FINGERPRINT,
    });
    expect(verifyHostIdentitySignature({
      publicKeySpkiBase64Url: proof.publicKey,
      payload: buildHostIdentityPayload(input),
      signatureBase64Url: proof.signature,
    })).toBe(true);
  });

  it('extracts and normalizes sha-256 fingerprints from SDP', () => {
    const lower = `v=0\r\na=fingerprint:sha-256 ${FINGERPRINT.slice(8).toLowerCase()}\r\n`;
    expect(extractSdpFingerprint(lower)).toBe(FINGERPRINT);
    expect(extractSdpFingerprint('v=0\r\na=fingerprint:sha-1 AA:BB\r\n')).toBeNull();
    expect(extractSdpFingerprint('v=0\r\n')).toBeNull();
    expect(normalizeFingerprint(`SHA-256 ${FINGERPRINT.slice(8).toLowerCase()}`)).toBe(FINGERPRINT);
    expect(normalizeFingerprint('garbage')).toBeNull();
  });
});
