import { describe, it, expect } from 'vitest';
import {
  SIGNATURE_PROBE_BYTES,
  checkExtensionContent,
  detectSignature,
  looksLikePdf,
} from '../src/file-signature';

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

function ascii(text: string): Uint8Array {
  return new Uint8Array([...text].map((c) => c.charCodeAt(0)));
}

const PDF_HEADER = ascii('%PDF-1.7\n');
const PNG_HEADER = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00);
const JPEG_HEADER = bytes(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10);
const GIF_HEADER = ascii('GIF89a');
const WEBP_HEADER = bytes(
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x24, 0x00, 0x00, 0x00, // size
  0x57, 0x45, 0x42, 0x50, // WEBP
);
const MP4_HEADER = bytes(0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d);
const WEBM_HEADER = bytes(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81);

describe('detectSignature', () => {
  it('recognizes the supported binary formats', () => {
    expect(detectSignature(PDF_HEADER)?.kind).toBe('pdf');
    expect(detectSignature(PNG_HEADER)?.kind).toBe('png');
    expect(detectSignature(JPEG_HEADER)?.kind).toBe('jpeg');
    expect(detectSignature(GIF_HEADER)?.kind).toBe('gif');
    expect(detectSignature(WEBP_HEADER)?.kind).toBe('webp');
    expect(detectSignature(MP4_HEADER)?.kind).toBe('mp4');
    expect(detectSignature(WEBM_HEADER)?.kind).toBe('webm');
  });

  it('reports the mime type alongside the kind', () => {
    expect(detectSignature(PDF_HEADER)?.mime).toBe('application/pdf');
    expect(detectSignature(MP4_HEADER)?.mime).toBe('video/mp4');
  });

  it('returns null for text and empty input', () => {
    expect(detectSignature(ascii('hello world'))).toBeNull();
    expect(detectSignature(new Uint8Array(0))).toBeNull();
    expect(detectSignature(null)).toBeNull();
    expect(detectSignature(undefined)).toBeNull();
  });

  it('returns null when the header is shorter than the signature', () => {
    expect(detectSignature(bytes(0x25, 0x50))).toBeNull();
    // ftyp 需要偏移 4 起的 4 字节，只给 5 字节不足以判定
    expect(detectSignature(bytes(0x00, 0x00, 0x00, 0x18, 0x66))).toBeNull();
  });

  it('accepts an ArrayBuffer as well as a Uint8Array', () => {
    const buffer = PDF_HEADER.slice().buffer;
    expect(detectSignature(buffer)?.kind).toBe('pdf');
  });

  it('probes no more than the documented header size', () => {
    expect(SIGNATURE_PROBE_BYTES).toBeGreaterThanOrEqual(12);
  });
});

describe('looksLikePdf', () => {
  it('accepts a plain PDF header', () => {
    expect(looksLikePdf(PDF_HEADER)).toBe(true);
  });

  it('skips leading whitespace and a UTF-8 BOM', () => {
    expect(looksLikePdf(bytes(0x20, 0x0a, 0x25, 0x50, 0x44, 0x46, 0x2d))).toBe(true);
    expect(looksLikePdf(bytes(0xef, 0xbb, 0xbf, 0x25, 0x50, 0x44, 0x46, 0x2d))).toBe(true);
  });

  it('rejects HTML pretending to be a PDF', () => {
    expect(looksLikePdf(ascii('<!doctype html><script>alert(1)</script>'))).toBe(false);
    expect(looksLikePdf(ascii('<html><body>not a pdf</body></html>'))).toBe(false);
  });

  it('rejects empty input', () => {
    expect(looksLikePdf(new Uint8Array(0))).toBe(false);
    expect(looksLikePdf(null)).toBe(false);
  });
});

describe('checkExtensionContent', () => {
  it('accepts a matching extension and content', () => {
    expect(checkExtensionContent('pdf', PDF_HEADER)).toBe('ok');
    expect(checkExtensionContent('.PDF', PDF_HEADER)).toBe('ok');
    expect(checkExtensionContent('png', PNG_HEADER)).toBe('ok');
    expect(checkExtensionContent('mp4', MP4_HEADER)).toBe('ok');
  });

  it('flags a known binary format behind the wrong extension', () => {
    // 伪装成 .pdf 的 PNG / HTML 头部都算 mismatch 或 unknown
    expect(checkExtensionContent('pdf', PNG_HEADER)).toBe('mismatch');
    expect(checkExtensionContent('png', PDF_HEADER)).toBe('mismatch');
    expect(checkExtensionContent('mp4', WEBM_HEADER)).toBe('mismatch');
  });

  it('reports unknown when there is no binary signature to compare', () => {
    expect(checkExtensionContent('pdf', ascii('<html>'))).toBe('unknown');
    expect(checkExtensionContent('txt', ascii('hello'))).toBe('unknown');
    expect(checkExtensionContent('pdf', null)).toBe('unknown');
  });

  it('treats m4v as an mp4 container', () => {
    expect(checkExtensionContent('m4v', MP4_HEADER)).toBe('ok');
  });
});
