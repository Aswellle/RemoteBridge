import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { hashFileSha256, FileTooLargeError } from '../src/lib/file-hash';
import { MAX_UPLOAD_FILE_BYTES } from '@remotebridge/shared';

function nodeSha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('hashFileSha256', () => {
  it('matches node:crypto for a small file', async () => {
    const data = new Uint8Array(randomBytes(3));
    const blob = new Blob([data]);
    expect(await hashFileSha256(blob)).toBe(nodeSha256(data));
  });

  it('matches node:crypto across chunk boundaries', async () => {
    for (const size of [256 * 1024, 256 * 1024 + 1, 600 * 1024]) {
      const data = new Uint8Array(randomBytes(size));
      const blob = new Blob([data]);
      expect(await hashFileSha256(blob)).toBe(nodeSha256(data));
    }
  });

  it('hashes an empty file', async () => {
    expect(await hashFileSha256(new Blob([]))).toBe(nodeSha256(new Uint8Array(0)));
  });

  it('reports progress up to the total size', async () => {
    const data = new Uint8Array(randomBytes(300 * 1024));
    const progress: Array<[number, number]> = [];
    await hashFileSha256(new Blob([data]), {
      onProgress: (hashed, total) => progress.push([hashed, total]),
    });
    expect(progress.at(-1)).toEqual([data.length, data.length]);
  });

  it('rejects files above the shared upload limit without reading them', async () => {
    let sliced = false;
    const oversized = {
      size: MAX_UPLOAD_FILE_BYTES + 1,
      slice: () => {
        sliced = true;
        throw new Error('slice should not be called');
      },
    } as unknown as Blob;

    await expect(hashFileSha256(oversized)).rejects.toBeInstanceOf(FileTooLargeError);
    expect(sliced).toBe(false);
  });

  it('aborts when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    await expect(hashFileSha256(blob, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});
