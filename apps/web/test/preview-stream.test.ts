import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildPreviewUrl, streamPreviewToBlob } from '../src/lib/preview-stream';

interface FakeResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Uint8Array[];
  json?: unknown;
}

function fakeResponse({ status = 200, headers = {}, chunks = [], json }: FakeResponseOptions) {
  let index = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: {
      getReader: () => ({
        read: async () => index < chunks.length
          ? { done: false, value: chunks[index++] }
          : { done: true, value: undefined },
      }),
    },
    arrayBuffer: async () => {
      const total = chunks.reduce((sum, c) => sum + c.length, 0);
      const buffer = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.length;
      }
      return buffer.buffer;
    },
    json: async () => json,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('buildPreviewUrl', () => {
  it('keeps the /api/v1 prefix and URL-encodes both values', () => {
    const url = buildPreviewUrl('session-1', '/docs/a b&c.txt');
    expect(url).toContain('/api/v1/proxy/preview/session-1?');
    expect(url).toContain('filePath=%2Fdocs%2Fa+b%26c.txt');
  });
});

describe('streamPreviewToBlob', () => {
  it('assembles the full response and reports progress', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(fakeResponse({
      headers: { 'content-length': '6', 'content-type': 'text/plain' },
      chunks: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])],
    })));
    const progress: number[] = [];

    const result = await streamPreviewToBlob('http://relay/preview', {
      onProgress: (p) => progress.push(p),
    });

    expect(result.byteLength).toBe(6);
    expect(result.contentType).toBe('text/plain');
    expect(result.blob.size).toBe(6);
    expect(progress.at(-1)).toBe(100);
  });

  it('rejects a truncated response instead of handing a partial file to the viewer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(fakeResponse({
      headers: { 'content-length': '8' },
      chunks: [new Uint8Array([1, 2, 3, 4])],
    })));

    await expect(streamPreviewToBlob('http://relay/preview'))
      .rejects.toThrow('预览数据不完整');
  });

  it('surfaces the relay JSON error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(fakeResponse({
      status: 404,
      json: { error: { message: '会话不存在或已被吊销' } },
    })));

    await expect(streamPreviewToBlob('http://relay/preview'))
      .rejects.toThrow('会话不存在或已被吊销');
  });

  it('produces an empty blob for an empty file', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(fakeResponse({
      headers: { 'content-length': '0' },
      chunks: [],
    })));

    const result = await streamPreviewToBlob('http://relay/preview');
    expect(result.byteLength).toBe(0);
    expect(result.blob.size).toBe(0);
  });

  it('falls back to arrayBuffer when the response has no body reader', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: null,
      arrayBuffer: async () => new Uint8Array([9, 8, 7]).buffer,
    }));

    const result = await streamPreviewToBlob('http://relay/preview');
    expect(result.byteLength).toBe(3);
  });
});
