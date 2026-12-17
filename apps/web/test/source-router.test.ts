import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DownloadSink } from '@/lib/download/download-sink';
import { runDownload } from '@/lib/download/source-router';

class MemorySink implements DownloadSink {
  readonly kind = 'blob' as const;
  chunks: number[] = [];
  resets = 0;
  aborted = false;

  get bytesWritten(): number {
    return this.chunks.length;
  }

  async write(chunk: Uint8Array): Promise<void> {
    this.chunks.push(...chunk);
  }

  async finish(): Promise<void> {}

  async abort(): Promise<void> {
    this.aborted = true;
  }

  async reset(): Promise<void> {
    this.resets += 1;
    this.chunks = [];
  }
}

function httpResponse(status: number, body: number[], headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(body), { status, headers });
}

function baseRequest(sink: MemorySink, overrides: Record<string, unknown> = {}) {
  return {
    downloadId: 'dl-1',
    proxyUrl: 'http://relay/proxy/resource/r1',
    sink,
    signal: new AbortController().signal,
    fileSize: 6,
    etag: '"6-1"',
    onProgress: vi.fn(),
    ...overrides,
  };
}

describe('download source router', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('prefers p2p and does not touch the relay proxy', async () => {
    const sink = new MemorySink();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const p2pSource = {
      download: vi.fn(async ({ write }: { write: (chunk: Uint8Array) => Promise<void> }) => {
        await write(new Uint8Array([1, 2, 3]));
        await write(new Uint8Array([4, 5, 6]));
        return { totalBytes: 6, bytesWritten: 6 };
      }),
    };

    const result = await runDownload(baseRequest(sink, {
      p2p: { handle: 'h-1', source: p2pSource },
    }) as any);

    expect(result).toMatchObject({ transport: 'p2p', receivedBytes: 6 });
    expect(sink.chunks).toEqual([1, 2, 3, 4, 5, 6]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to a conditional range request after partial p2p data', async () => {
    const sink = new MemorySink();
    const fetchMock = vi.fn(async () => httpResponse(206, [4, 5, 6], {
      'content-range': 'bytes 3-5/6',
    }));
    vi.stubGlobal('fetch', fetchMock);
    const p2pSource = {
      download: vi.fn(async ({ write }: { write: (chunk: Uint8Array) => Promise<void> }) => {
        await write(new Uint8Array([1, 2, 3]));
        throw new Error('P2P 数据通道已关闭');
      }),
    };
    const onFallback = vi.fn();

    const result = await runDownload(baseRequest(sink, {
      p2p: { handle: 'h-1', source: p2pSource },
      onFallback,
    }) as any);

    expect(result).toMatchObject({
      transport: 'relay-http',
      fallbackReason: 'P2P 数据通道已关闭',
      receivedBytes: 6,
    });
    expect(sink.chunks).toEqual([1, 2, 3, 4, 5, 6]);
    expect(onFallback).toHaveBeenCalledWith('P2P 数据通道已关闭');
    const headers = (fetchMock.mock.calls[0] as any)[1].headers;
    expect(headers).toMatchObject({ Range: 'bytes=3-', 'If-Range': '"6-1"' });
  });

  it('restarts from zero when the server ignores the range (identity changed)', async () => {
    const sink = new MemorySink();
    const fetchMock = vi.fn(async () => httpResponse(200, [1, 2, 3, 4, 5, 6], {
      'content-length': '6',
    }));
    vi.stubGlobal('fetch', fetchMock);
    const p2pSource = {
      download: vi.fn(async ({ write }: { write: (chunk: Uint8Array) => Promise<void> }) => {
        await write(new Uint8Array([9, 9, 9]));
        throw new Error('etag mismatch');
      }),
    };

    const result = await runDownload(baseRequest(sink, {
      p2p: { handle: 'h-1', source: p2pSource },
    }) as any);

    expect(result.transport).toBe('relay-http');
    expect(sink.resets).toBe(1);
    expect(sink.chunks).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('drops partial p2p data without an identity validator before http', async () => {
    const sink = new MemorySink();
    const fetchMock = vi.fn(async () => httpResponse(200, [1, 2, 3, 4, 5, 6], {
      'content-length': '6',
    }));
    vi.stubGlobal('fetch', fetchMock);
    const p2pSource = {
      download: vi.fn(async ({ write }: { write: (chunk: Uint8Array) => Promise<void> }) => {
        await write(new Uint8Array([1, 2]));
        throw new Error('channel lost');
      }),
    };

    await runDownload(baseRequest(sink, {
      etag: undefined,
      lastModified: undefined,
      p2p: { handle: 'h-1', source: p2pSource },
    }) as any);

    expect(sink.resets).toBe(1);
    expect((fetchMock.mock.calls[0] as any)[1].headers).toEqual({});
  });

  it('treats a fully written p2p download as complete when only COMPLETE was lost', async () => {
    const sink = new MemorySink();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const p2pSource = {
      download: vi.fn(async ({ write }: { write: (chunk: Uint8Array) => Promise<void> }) => {
        await write(new Uint8Array([1, 2, 3, 4, 5, 6]));
        throw new Error('控制消息丢失');
      }),
    };

    const result = await runDownload(baseRequest(sink, {
      p2p: { handle: 'h-1', source: p2pSource },
    }) as any);

    expect(result).toMatchObject({ transport: 'p2p', receivedBytes: 6 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not fall back when the user aborts the download', async () => {
    const sink = new MemorySink();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const p2pSource = {
      download: vi.fn(async () => {
        controller.abort();
        throw new DOMException('cancelled', 'AbortError');
      }),
    };

    await expect(runDownload(baseRequest(sink, {
      signal: controller.signal,
      p2p: { handle: 'h-1', source: p2pSource },
    }) as any)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a unified session snapshot across the fallback', async () => {
    const sink = new MemorySink();
    vi.stubGlobal('fetch', vi.fn(async () => httpResponse(206, [4, 5, 6], {
      'content-range': 'bytes 3-5/6',
    })));
    const p2pSource = {
      download: vi.fn(async ({ write }: { write: (chunk: Uint8Array) => Promise<void> }) => {
        await write(new Uint8Array([1, 2, 3]));
        throw new Error('channel lost');
      }),
    };
    const snapshots: Array<Record<string, unknown>> = [];

    await runDownload(baseRequest(sink, {
      p2p: { handle: 'h-1', source: p2pSource },
      onSessionUpdate: (snapshot: Record<string, unknown>) => snapshots.push({ ...snapshot }),
    }) as any);

    expect(snapshots.map((s) => s.state)).toEqual([
      'accepted',
      'streaming',
      'streaming',
      'completed',
    ]);
    const fallbackSnapshot = snapshots[2];
    expect(fallbackSnapshot).toMatchObject({
      path: 'http-range',
      fallbackCount: 1,
      durableOffset: 3,
      errorCode: 'channel lost',
    });
    expect(snapshots.at(-1)).toMatchObject({
      state: 'completed',
      path: 'http-range',
      receivedOffset: 6,
      fallbackCount: 1,
    });
  });

  it('marks the session failed when the http path also fails', async () => {
    const sink = new MemorySink();
    vi.stubGlobal('fetch', vi.fn(async () => httpResponse(500, [])));
    const snapshots: Array<Record<string, unknown>> = [];

    await expect(runDownload(baseRequest(sink, {
      onSessionUpdate: (snapshot: Record<string, unknown>) => snapshots.push({ ...snapshot }),
    }) as any)).rejects.toThrow('HTTP 500');

    expect(snapshots.at(-1)).toMatchObject({ state: 'failed' });
  });

  it('rejects a 206 whose range does not match confirmed bytes', async () => {
    const sink = new MemorySink();
    await sink.write(new Uint8Array([1, 2, 3]));
    const fetchMock = vi.fn(async () => httpResponse(206, [4, 5, 6], {
      'content-range': 'bytes 0-2/6',
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(runDownload(baseRequest(sink) as any))
      .rejects.toThrow('服务端返回的 Range 与已下载内容不匹配');
  });
});
