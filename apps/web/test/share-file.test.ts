import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SHARE_MAX_BYTES,
  canShareFile,
  isShareSupported,
  mimeTypeForExtension,
  shareFileData,
} from '../src/lib/share-file';

function defineShare(impl: (data?: ShareData) => Promise<void>) {
  const mock = vi.fn(impl);
  Object.defineProperty(navigator, 'share', {
    value: mock,
    configurable: true,
    writable: true,
  });
  return mock;
}

function defineCanShare(value: boolean) {
  Object.defineProperty(navigator, 'canShare', {
    value: vi.fn(() => value),
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  delete (navigator as unknown as Record<string, unknown>).share;
  delete (navigator as unknown as Record<string, unknown>).canShare;
});

describe('share-file', () => {
  it('reports unsupported when the browser has no Web Share API', () => {
    expect(isShareSupported()).toBe(false);
    expect(canShareFile(1024, false)).toBe(false);
  });

  it('enforces the size and partial-preview limits', () => {
    defineShare(async () => {});
    defineCanShare(true);

    expect(canShareFile(1024, false)).toBe(true);
    expect(canShareFile(SHARE_MAX_BYTES, false)).toBe(true);
    expect(canShareFile(SHARE_MAX_BYTES + 1, false)).toBe(false);
    expect(canShareFile(1024, true)).toBe(false);
    expect(canShareFile(0, false)).toBe(false);
    expect(canShareFile(Number.NaN, false)).toBe(false);
  });

  it('never allows sharing when download is disallowed (read-only share)', () => {
    defineShare(async () => {});
    defineCanShare(true);

    expect(canShareFile(1024, false, false)).toBe(false);
    expect(canShareFile(1024, false, true)).toBe(true);
  });

  it('shares a File built from the loaded bytes', async () => {
    const share = defineShare(async () => {});
    defineCanShare(true);

    const result = await shareFileData({
      fileName: 'photo.png',
      mimeType: 'image/png',
      data: new Uint8Array([1, 2, 3]).buffer,
    });

    expect(result).toBe(true);
    expect(share).toHaveBeenCalledTimes(1);
    const shared = share.mock.calls[0][0]!.files![0];
    expect(shared.name).toBe('photo.png');
    expect(shared.type).toBe('image/png');
    expect(shared.size).toBe(3);
  });

  it('does not call share when canShare rejects files', async () => {
    const share = defineShare(async () => {});
    defineCanShare(false);

    const result = await shareFileData({
      fileName: 'a.bin',
      mimeType: 'application/octet-stream',
      data: new ArrayBuffer(1),
    });

    expect(result).toBe(false);
    expect(share).not.toHaveBeenCalled();
  });

  it('treats user cancellation as a non-error', async () => {
    defineShare(async () => {
      throw new DOMException('cancelled', 'AbortError');
    });

    await expect(shareFileData({
      fileName: 'a.txt',
      mimeType: 'text/plain',
      data: new ArrayBuffer(1),
    })).resolves.toBe(false);
  });

  it('propagates unexpected share failures', async () => {
    defineShare(async () => {
      throw new Error('share exploded');
    });

    await expect(shareFileData({
      fileName: 'a.txt',
      mimeType: 'text/plain',
      data: new ArrayBuffer(1),
    })).rejects.toThrow('share exploded');
  });

  it('maps common extensions to mime types', () => {
    expect(mimeTypeForExtension('png')).toBe('image/png');
    expect(mimeTypeForExtension('.PDF')).toBe('application/pdf');
    expect(mimeTypeForExtension('unknown-ext')).toBe('application/octet-stream');
  });
});
