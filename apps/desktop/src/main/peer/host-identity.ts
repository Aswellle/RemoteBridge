/**
 * Host 设备身份密钥与 DTLS 指纹签名（M8）。
 *
 * Host 使用一张长期 ECDSA P-256 设备密钥，对 answer SDP 中自己的
 * `a=fingerprint:sha-256` 指纹签名。Browser 用公钥校验并做 TOFU 固定，
 * 从而在后续连接中检测信令服务器替换 SDP 指纹的中间人行为。
 *
 * 签名编码使用 IEEE P1363（WebCrypto 的 ECDSA 校验格式），算法为
 * ECDSA P-256 + SHA-256。首次连接仍是 TOFU，不能抵御首次即被中间人。
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import type { RtcHostIdentityProof } from '@remotebridge/shared';

export const HOST_IDENTITY_ALGORITHM = 'ecdsa-p256-sha256' as const;

const SDP_FINGERPRINT_LINE = /^a=fingerprint:(sha-256)\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31})\s*$/i;
const FINGERPRINT_VALUE = /^sha-256\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31})$/i;

export interface HostIdentityKeyPair {
  privateKeyPem: string;
  publicKeySpkiBase64Url: string;
}

export interface HostIdentitySignInput {
  sessionId: string;
  clientId?: string;
  challenge: string;
  fingerprint: string;
}

/** Host 侧签名器：由 PeerManager 在生成 answer 时调用。 */
export interface HostIdentitySigner {
  signAnswer(input: HostIdentitySignInput): RtcHostIdentityProof;
}

/** 规范化指纹为 `sha-256 XX:XX:...`（大写十六进制）。 */
export function normalizeFingerprint(raw: string): string | null {
  const match = FINGERPRINT_VALUE.exec(raw.trim());
  if (!match) return null;
  return `sha-256 ${match[1].toUpperCase()}`;
}

/** 从 SDP 中提取 sha-256 DTLS 指纹并规范化；不存在或格式异常返回 null。 */
export function extractSdpFingerprint(sdp: string): string | null {
  for (const line of sdp.split(/\r?\n/)) {
    const match = SDP_FINGERPRINT_LINE.exec(line.trim());
    if (match) {
      return `sha-256 ${match[2].toUpperCase()}`;
    }
  }
  return null;
}

/**
 * 规范化待签名串。浏览器端必须使用完全相同的构造：
 * `rb-host-identity-v1\n{sessionId}\n{clientId ?? ''}\n{challenge}\n{fingerprint}`
 */
export function buildHostIdentityPayload(input: HostIdentitySignInput): string {
  return [
    'rb-host-identity-v1',
    input.sessionId,
    input.clientId ?? '',
    input.challenge,
    input.fingerprint,
  ].join('\n');
}

export function generateHostIdentityKey(): HostIdentityKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    privateKeyPem,
    publicKeySpkiBase64Url: Buffer.from(spkiDer).toString('base64url'),
  };
}

export function signHostIdentity(
  input: HostIdentitySignInput & { privateKeyPem: string },
): string {
  const privateKey = createPrivateKey(input.privateKeyPem);
  const payload = buildHostIdentityPayload(input);
  const signature = sign('sha256', Buffer.from(payload, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return signature.toString('base64url');
}

export function verifyHostIdentitySignature(input: {
  publicKeySpkiBase64Url: string;
  payload: string;
  signatureBase64Url: string;
}): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(input.publicKeySpkiBase64Url, 'base64url'),
      format: 'der',
      type: 'spki',
    });
    return verify(
      'sha256',
      Buffer.from(input.payload, 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(input.signatureBase64Url, 'base64url'),
    );
  } catch {
    return false;
  }
}

export function buildHostIdentityProof(input: {
  privateKeyPem: string;
  publicKeySpkiBase64Url: string;
  sessionId: string;
  clientId?: string;
  challenge: string;
  fingerprint: string;
}): RtcHostIdentityProof {
  return {
    version: 1,
    algorithm: HOST_IDENTITY_ALGORITHM,
    publicKey: input.publicKeySpkiBase64Url,
    fingerprint: input.fingerprint,
    signature: signHostIdentity(input),
  };
}

/** 创建绑定到固定密钥对的签名器（Host 启动时调用一次）。 */
export function createHostIdentitySigner(keyPair: HostIdentityKeyPair): HostIdentitySigner {
  return {
    signAnswer: (input) =>
      buildHostIdentityProof({
        privateKeyPem: keyPair.privateKeyPem,
        publicKeySpkiBase64Url: keyPair.publicKeySpkiBase64Url,
        ...input,
      }),
  };
}
