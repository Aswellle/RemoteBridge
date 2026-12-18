import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPreviewProxyUrl,
  canStreamVideo,
  fetchFileRange,
  parseContentRange,
  readFileHead,
  supportsRange,
} from '../src/lib/preview/range-source';

function respond(init: {
  status: number;
  body?: Uint8Array;
  headers?: Record<string, string>;
}): Response {
  const headers = new Headers(init.headers ?? {});
  const body = init.body ?? new Uint8Array(0);
  return new Response(body as unknown as BodyInit, { status: init.status, headers });
}

describe('parseContentRange', () => {
  it('parses a byte range with total size', () => {
    expect(parseContentRange('bytes 0-1023/123456')).toEqual({ start: 0, end: 1023, total: 123456 });
  });

  it('accepts an unknown total', () => {
    expect(parseContentRange('bytes 100-199/*')).toEqual({ start: 100, end: 199, total: null });
  });

  it('rejects malformed or inverted ranges', () => {
    expect(parseContentRange(null)).toBeNull();
    expect(parseContentRange('bytes 200-100/500')).toBeNull();
    expect(parseContentRange('items 0-1/2')).toBeNull();
  });
});

describe('fetchFileRange', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends a Range header and reports the served interval', async () => {
    const fetchMock = vi.fn(async () => respond({
      status: 206,
      body: new Uint8Array([1, 2, 3]),
      headers: {
        'content-range': 'bytes 0-2/10',
        'content-type': 'video/mp4',
        etag: '"v1"',
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchFileRange('http://relay/preview', 0, 2);
    expect(result.status).toBe(206);
    expect(result.totalBytes).toBe(10);
    expect(result.contentType).toBe('video/mp4');
    expect(result.etag).toBe('"v1"');
    expect(Array.from(result.bytes)).toEqual([1, 2, 3]);

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Range).toBe('bytes=0-2');
    expect(init.credentials).toBe('include');
  });

  it('reports a 200 response as ignoring the range', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond({
      status: 200,
      body: new Uint8Array([9, 9]),
      headers: { 'content-length': '2' },
    })));

    const result = await fetchFileRange('http://relay/preview', 0, 0);
    expect(result.status).toBe(200);
    expect(result.totalBytes).toBe(2);
  });

  it('throws on an error status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond({ status: 500 })));
    await expect(fetchFileRange('http://relay/preview', 0, 0)).rejects.toThrow('HTTP 500');
  });
});

describe('capability probes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('detects range support from a 206 response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond({
      status: 206,
      headers: { 'content-range': 'bytes 0-0/100' },
    })));
    expect(await supportsRange('http://relay/preview')).toBe(true);
  });

  it('treats a full 200 response as no range support', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond({ status: 200 })));
    expect(await supportsRange('http://relay/preview')).toBe(false);
  });

  it('returns false when the probe fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down');
    }));
    expect(await supportsRange('http://relay/preview')).toBe(false);
    expect(await canStreamVideo('s1', '/a.mp4')).toBe(false);
  });

  it('reads only the requested head bytes', async () => {
    const fetchMock = vi.fn(async () => respond({
      status: 206,
      body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      headers: { 'content-range': 'bytes 0-3/1000' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const head = await readFileHead('http://relay/preview', 4);
    expect(head && Array.from(head)).toEqual([0x25, 0x50, 0x44, 0x46]);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Range).toBe('bytes=0-3');
  });

  it('returns null when the head read fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond({ status: 404 })));
    expect(await readFileHead('http://relay/preview')).toBeNull();
  });
});

describe('buildPreviewProxyUrl', () => {
  it('encodes the file path into the query string', () => {
    const url = buildPreviewProxyUrl('sess-1', '/docs/a b.pdf');
    expect(url).toContain('/proxy/preview/sess-1');
    expect(url).toContain('filePath=%2Fdocs%2Fa+b.pdf');
  });
});
