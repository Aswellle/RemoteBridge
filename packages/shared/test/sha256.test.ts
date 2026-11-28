import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { Sha256, createSha256, sha256Hex } from '../src/hash';

function nodeSha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('Sha256 — known vectors', () => {
  it('hashes the empty input', () => {
    expect(sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('hashes "abc"', () => {
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('hashes the 448-bit test vector', () => {
    const input = new TextEncoder().encode(
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    );
    expect(sha256Hex(input)).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('hashes one million "a" bytes split across blocks', () => {
    const input = new Uint8Array(1_000_000).fill(0x61);
    expect(sha256Hex(input)).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });
});

describe('Sha256 — equivalence with node:crypto', () => {
  const sizes = [0, 1, 3, 55, 56, 57, 63, 64, 65, 127, 128, 129, 1000, 65_536, 1_048_576];

  for (const size of sizes) {
    it(`matches node:crypto for ${size} bytes`, () => {
      const data = new Uint8Array(randomBytes(size));
      expect(sha256Hex(data)).toBe(nodeSha256(data));
    });
  }

  it('matches node:crypto for random chunked updates', () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const data = new Uint8Array(randomBytes(300_000));
    const hasher = createSha256();

    let offset = 0;
    while (offset < data.length) {
      const size = 1 + Math.floor(rand() * 70_000);
      hasher.update(data.subarray(offset, offset + size));
      offset += size;
    }

    expect(hasher.digestHex()).toBe(nodeSha256(data));
  });

  it('accepts ArrayBuffer input', () => {
    const data = new TextEncoder().encode('buffer input');
    const copy = new Uint8Array(data);
    expect(sha256Hex(copy.buffer)).toBe(nodeSha256(data));
  });
});

describe('Sha256 — state guards', () => {
  it('rejects update after digest', () => {
    const hasher = new Sha256();
    hasher.update(new Uint8Array([1]));
    hasher.digest();
    expect(() => hasher.update(new Uint8Array([2]))).toThrow(/update\(\) after digest/);
  });

  it('rejects a second digest call', () => {
    const hasher = new Sha256();
    hasher.update(new Uint8Array([1]));
    hasher.digest();
    expect(() => hasher.digest()).toThrow(/already called/);
  });

  it('returns a 32-byte digest and a lowercase hex string', () => {
    const hasher = createSha256();
    expect(hasher.digest()).toHaveLength(32);

    const hex = sha256Hex(new TextEncoder().encode('abc'));
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
  });
});
