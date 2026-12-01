import { describe, it, expect } from 'vitest';
import {
  MAX_IMAGE_PIXELS,
  isImageTooLarge,
  isVideoMetadataTooLarge,
  readImageDimensions,
} from '../src/lib/preview-limits';

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function gif(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(10);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  bytes[6] = width & 0xff;
  bytes[7] = width >> 8;
  bytes[8] = height & 0xff;
  bytes[9] = height >> 8;
  return bytes;
}

describe('preview limits', () => {
  it('reads PNG dimensions from the header', () => {
    expect(readImageDimensions(png(640, 480))).toEqual({ width: 640, height: 480 });
  });

  it('reads GIF dimensions from the header', () => {
    expect(readImageDimensions(gif(320, 200))).toEqual({ width: 320, height: 200 });
  });

  it('rejects images above the pixel cap', () => {
    expect(isImageTooLarge({ width: 20_000, height: 20_000 })).toBe(true);
    expect(isImageTooLarge({ width: 1000, height: 1000 })).toBe(false);
    expect(isImageTooLarge(null)).toBe(false);
    expect(MAX_IMAGE_PIXELS).toBe(100_000_000);
  });

  it('rejects oversized or overlong video metadata', () => {
    expect(isVideoMetadataTooLarge(20_000, 20_000, 60)).toBe(true);
    expect(isVideoMetadataTooLarge(3840, 2160, 60)).toBe(false);
    expect(isVideoMetadataTooLarge(3840, 2160, 25 * 60 * 60)).toBe(true);
    expect(isVideoMetadataTooLarge(0, 0, 60)).toBe(false);
  });
});
