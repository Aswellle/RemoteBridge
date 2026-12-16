/**
 * Browser 端 Host 身份校验与 TOFU 固定（M8）。
 *
 * Host 在 answer 中附带 ECDSA P-256 签名（RtcHostIdentityProof），签名覆盖
 * 规范化字符串：
 *   rb-host-identity-v1\n{sessionId}\n{clientId ?? ''}\n{challenge}\n{fingerprint}
 * Browser 从 answer SDP 解析 `a=fingerprint:sha-256 ...`，与 proof.fingerprint
 * 比对并用公钥验签；首次见到该 hostId 时固定公钥（TOFU），之后公钥变化即拒绝。
 *
 * 首次连接仍无法抵御“首次即被中间人”；TOFU 只能检测后续的公钥变化。
 */
import type { RtcHostIdentityProof } from '@remotebridge/shared';

export const HOST_IDENTITY_ALGORITHM = 'ecdsa-p256-sha256' as const;

const SDP_FINGERPRINT_LINE = /^a=fingerprint:(sha-256)\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31})\s*$/i;
const FINGERPRINT_VALUE = /^sha-256\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31})$/i;
const PIN_STORAGE_PREFIX = 'rb-host-identity:';

export interface PinnedHostIdentity {
  version: 1;
  publicKey: string;
  pinnedAt: number;
}

export type HostIdentityVerifyFailure =
  | 'missing'
  | 'invalid'
  | 'fingerprint_mismatch';

export type HostIdentityCheck =
  | { ok: true; status: 'pinned' | 'verified' }
  | { ok: false; reason: HostIdentityVerifyFailure | 'pinned_key_mismatch' };

export interface VerifyHostIdentityInput {
  sessionId: string;
  clientId?: string;
  challenge: string;
  sdp: string;
  proof?: RtcHostIdentityProof;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 每次 offer 生成新的 32 字节随机挑战（base64url）。 */
export function generateIdentityChallenge(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function normalizeFingerprint(raw: string): string | null {
  const match = FINGERPRINT_VALUE.exec(raw.trim());
  if (!match) return null;
  return `sha-256 ${match[1].toUpperCase()}`;
}

export function extractSdpFingerprint(sdp: string): string | null {
  for (const line of sdp.split(/\r?\n/)) {
    const match = SDP_FINGERPRINT_LINE.exec(line.trim());
    if (match) {
      return `sha-256 ${match[2].toUpperCase()}`;
    }
  }
  return null;
}

export function buildHostIdentityPayload(input: {
  sessionId: string;
  clientId?: string;
  challenge: string;
  fingerprint: string;
}): string {
  return [
    'rb-host-identity-v1',
    input.sessionId,
    input.clientId ?? '',
    input.challenge,
    input.fingerprint,
  ].join('\n');
}

/** 校验 Host 在 answer 中附带的指纹签名（不涉及 TOFU 存储）。 */
export async function verifyHostIdentityProof(
  input: VerifyHostIdentityInput,
): Promise<HostIdentityCheck> {
  const proof = input.proof;
  if (!proof) return { ok: false, reason: 'missing' };
  if (proof.version !== 1 || proof.algorithm !== HOST_IDENTITY_ALGORITHM) {
    return { ok: false, reason: 'invalid' };
  }
  const sdpFingerprint = extractSdpFingerprint(input.sdp);
  const proofFingerprint = normalizeFingerprint(proof.fingerprint);
  if (!sdpFingerprint || !proofFingerprint || sdpFingerprint !== proofFingerprint) {
    return { ok: false, reason: 'fingerprint_mismatch' };
  }

  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return { ok: false, reason: 'invalid' };
    const publicKey = await subtle.importKey(
      'spki',
      base64UrlToBytes(proof.publicKey),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const payload = buildHostIdentityPayload({
      sessionId: input.sessionId,
      clientId: input.clientId,
      challenge: input.challenge,
      fingerprint: proofFingerprint,
    });
    const valid = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      base64UrlToBytes(proof.signature),
      new TextEncoder().encode(payload),
    );
    return valid ? { ok: true, status: 'verified' } : { ok: false, reason: 'invalid' };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

function getStorage(storage?: Storage): Storage | null {
  if (storage) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function hostIdentityStorageKey(hostId: string): string {
  return `${PIN_STORAGE_PREFIX}${hostId}`;
}

export function loadPinnedHostIdentity(hostId: string, storage?: Storage): PinnedHostIdentity | null {
  const store = getStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(hostIdentityStorageKey(hostId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PinnedHostIdentity>;
    if (parsed?.version !== 1 || typeof parsed.publicKey !== 'string' || !parsed.publicKey) {
      return null;
    }
    return {
      version: 1,
      publicKey: parsed.publicKey,
      pinnedAt: typeof parsed.pinnedAt === 'number' ? parsed.pinnedAt : 0,
    };
  } catch {
    return null;
  }
}

export function savePinnedHostIdentity(hostId: string, publicKey: string, storage?: Storage): void {
  const store = getStorage(storage);
  if (!store) return;
  try {
    const value: PinnedHostIdentity = { version: 1, publicKey, pinnedAt: Date.now() };
    store.setItem(hostIdentityStorageKey(hostId), JSON.stringify(value));
  } catch {
    // 存储不可用（隐私模式/配额）时不阻断连接，但下次仍需重新 TOFU
  }
}

export function clearPinnedHostIdentity(hostId: string, storage?: Storage): void {
  const store = getStorage(storage);
  if (!store) return;
  try {
    store.removeItem(hostIdentityStorageKey(hostId));
  } catch {
    // ignore
  }
}

/**
 * 校验 proof 并执行 TOFU：首次固定公钥，之后公钥必须一致。
 * 任何失败都返回 ok:false，调用方应拒绝 answer（fail closed）。
 */
export async function verifyAndPinHostIdentity(
  input: VerifyHostIdentityInput & { hostId: string; storage?: Storage },
): Promise<HostIdentityCheck> {
  const verified = await verifyHostIdentityProof(input);
  if (!verified.ok) return verified;
  const proof = input.proof!;
  const pinned = loadPinnedHostIdentity(input.hostId, input.storage);
  if (!pinned) {
    savePinnedHostIdentity(input.hostId, proof.publicKey, input.storage);
    return { ok: true, status: 'pinned' };
  }
  if (pinned.publicKey !== proof.publicKey) {
    return { ok: false, reason: 'pinned_key_mismatch' };
  }
  return { ok: true, status: 'verified' };
}
