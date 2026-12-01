// 预览资源上限：文件大小限制之外，还要防止单张图片/单个视频在浏览器里
// 申请过大的解码缓冲。阈值按像素与时长计算，不读取完整文件。
export const MAX_IMAGE_PIXELS = 100_000_000; // 100 MP
export const MAX_VIDEO_PIXELS = 100_000_000;
export const MAX_VIDEO_DURATION_SEC = 24 * 60 * 60;

export interface ImageDimensions {
  width: number;
  height: number;
}

function readU16BE(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}

function readU32BE(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function readU16LE(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

/**
 * 从文件头解析常见图片的像素尺寸。只读取头部字节，不解码图片。
 * 无法识别或数据不足时返回 null（调用方保持原有行为）。
 */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR width/height
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: readU32BE(bytes, 16), height: readU32BE(bytes, 20) };
  }

  // GIF87a / GIF89a
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: readU16LE(bytes, 6), height: readU16LE(bytes, 8) };
  }

  // BMP
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const width = Math.abs(new DataView(bytes.buffer, bytes.byteOffset).getInt32(18, true));
    const height = Math.abs(new DataView(bytes.buffer, bytes.byteOffset).getInt32(22, true));
    return { width, height };
  }

  // JPEG: scan markers for SOF0/1/2/3/5/6/7/9/10/11/13/14/15
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = bytes[i + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const length = readU16BE(bytes, i + 2);
      if (length < 2) return null;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return { height: readU16BE(bytes, i + 5), width: readU16BE(bytes, i + 7) };
      }
      i += 2 + length;
    }
    return null;
  }

  // WebP (VP8X / VP8 lossy)
  if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width, height };
    }
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      const width = readU16LE(bytes, 26) & 0x3fff;
      const height = readU16LE(bytes, 28) & 0x3fff;
      return { width, height };
    }
  }

  return null;
}

export function isImageTooLarge(dimensions: ImageDimensions | null): boolean {
  return dimensions !== null && dimensions.width * dimensions.height > MAX_IMAGE_PIXELS;
}

export function isVideoMetadataTooLarge(width: number, height: number, durationSec: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  if (width * height > MAX_VIDEO_PIXELS) return true;
  return Number.isFinite(durationSec) && durationSec > MAX_VIDEO_DURATION_SEC;
}
