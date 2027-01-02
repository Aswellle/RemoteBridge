import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useAppStore } from '../src/store/app-store';
import { cancelDownload, handleDownloadReady } from '../src/lib/download-manager';

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

type Chunk = Uint8Array;

interface FakeResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Chunk[];
  /** Throw this after all chunks have been read (simulates a mid-stream reset). */
  failAfterChunks?: Error;
}

function fakeResponse({ status = 200, headers = {}, chunks = [], failAfterChunks }: FakeResponseOptions) {
  let index = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    body: {
      getReader: () => ({
        read: async () => {
          if (index < chunks.length) {
            return { done: false, value: chunks[index++] };
          }
          if (failAfterChunks) throw failAfterChunks;
          return { done: true, value: undefined };
        },
      }),
    },
    blob: async () => new Blob(chunks as BlobPart[]),
  };
}

const bytes = (...values: number[]) => new Uint8Array(values);

function seedDownload(id: string, filePath = '/docs/a.bin') {
  const send = vi.fn();
  useAppStore.setState({
    wsInstance: { readyState: WebSocket.OPEN, send } as unknown as WebSocket,
    sessionId: 's1',
    activeDownloads: [{
      id,
      fileName: 'a.bin',
      filePath,
      fileSize: 8,
      progress: 0,
      status: 'pending',
      startedAt: Date.now(),
    }],
  });
  return send;
}

function ready(id: string, overrides: Record<string, unknown> = {}) {
  return {
    requestId: id,
    downloadUrl: 'http://127.0.0.1:1234/download?token=t',
    fileName: 'a.bin',
    fileSize: 8,
    expiresAt: Date.now() + 60_000,
    resourceId: `res-${id}`,
    etag: '"8-1"',
    lastModified: 'Tue, 01 Jan 2030 00:00:00 GMT',
    ...overrides,
  };
}

function download(id: string) {
  return useAppStore.getState().activeDownloads.find((d) => d.id === id);
}

let savedBlobs: Blob[];

beforeEach(() => {
  savedBlobs = [];
  vi.useFakeTimers();
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn((blob: Blob) => {
    savedBlobs.push(blob);
    return 'blob:mock';
  });
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('download-manager — integrity', () => {
  it('saves the file only after every declared byte arrived', async () => {
    seedDownload('d-complete');
    const fetchMock = vi.fn().mockResolvedValueOnce(fakeResponse({
      headers: { 'content-length': '8' },
      chunks: [bytes(1, 2, 3, 4), bytes(5, 6, 7, 8)],
    }));
    vi.stubGlobal('fetch', fetchMock);

    await handleDownloadReady(ready('d-complete') as never);

    expect(download('d-complete')?.status).toBe('completed');
    expect(download('d-complete')?.progress).toBe(100);
    expect(savedBlobs).toHaveLength(1);
    expect(savedBlobs[0].size).toBe(8);
  });

  it('rejects a truncated response instead of saving a partial file', async () => {
    seedDownload('d-truncated');
    const fetchMock = vi.fn().mockResolvedValueOnce(fakeResponse({
      headers: { 'content-length': '8' },
      chunks: [bytes(1, 2, 3, 4)],
    }));
    vi.stubGlobal('fetch', fetchMock);

    await handleDownloadReady(ready('d-truncated', {
      etag: undefined,
      lastModified: undefined,
    }) as never);

    expect(download('d-truncated')?.status).toBe('error');
    expect(download('d-truncated')?.error).toContain('下载不完整');
    expect(savedBlobs).toHaveLength(0);
  });
});

describe('download-manager — conditional Range resume', () => {
  it('re-requests authorization and appends a 206 range after a network reset', async () => {
    const send = seedDownload('d-resume');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        headers: { 'content-length': '8' },
        chunks: [bytes(1, 2, 3, 4)],
        failAfterChunks: new Error('network reset'),
      }))
      .mockResolvedValueOnce(fakeResponse({
        status: 206,
        headers: { 'content-range': 'bytes 4-7/8', 'content-length': '4' },
        chunks: [bytes(5, 6, 7, 8)],
      }));
    vi.stubGlobal('fetch', fetchMock);

    await handleDownloadReady(ready('d-resume', { resourceId: 'res-1' }) as never);

    // 第一次中断后立即以同一 requestId 重新申请授权；不能标记失败
    expect(download('d-resume')?.status).toBe('downloading');
    // 续传起点是断流时已写入的字节，界面据此显示「续传自 4 B」
    expect(download('d-resume')?.resumeFrom).toBe(4);
    const resumeMessage = JSON.parse(send.mock.calls[0][0] as string);
    expect(resumeMessage.payload.requestId).toBe('d-resume');

    await handleDownloadReady(ready('d-resume', { resourceId: 'res-2' }) as never);

    const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect((secondInit.headers as Record<string, string>).Range).toBe('bytes=4-');
    expect((secondInit.headers as Record<string, string>)['If-Range']).toBe('"8-1"');
    expect(download('d-resume')?.status).toBe('completed');
    expect(savedBlobs).toHaveLength(1);
    expect(savedBlobs[0].size).toBe(8);
    // 起点是固定值：续传跑完后仍然停在 4 B，不随进度增长
    expect(download('d-resume')?.resumeFrom).toBe(4);
  });

  it('uses Last-Modified as the If-Range validator when ETag is absent', async () => {
    seedDownload('d-last-modified');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        headers: { 'content-length': '8' },
        chunks: [bytes(1, 2, 3, 4)],
        failAfterChunks: new Error('network reset'),
      }))
      .mockResolvedValueOnce(fakeResponse({
        status: 206,
        headers: { 'content-range': 'bytes 4-7/8', 'content-length': '4' },
        chunks: [bytes(5, 6, 7, 8)],
      }));
    vi.stubGlobal('fetch', fetchMock);

    await handleDownloadReady(ready('d-last-modified', { etag: undefined }) as never);
    await handleDownloadReady(ready('d-last-modified', {
      etag: undefined,
      resourceId: 'res-2',
    }) as never);

    const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect((secondInit.headers as Record<string, string>)['If-Range'])
      .toBe('Tue, 01 Jan 2030 00:00:00 GMT');
    expect(download('d-last-modified')?.status).toBe('completed');
  });

  it('discards partial data when the file identity changed between attempts', async () => {
    seedDownload('d-changed');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        headers: { 'content-length': '8' },
        chunks: [bytes(1, 2, 3, 4)],
        failAfterChunks: new Error('network reset'),
      }))
      .mockResolvedValueOnce(fakeResponse({
        headers: { 'content-length': '8' },
        chunks: [bytes(9, 10, 11, 12, 13, 14, 15, 16)],
      }));
    vi.stubGlobal('fetch', fetchMock);

    await handleDownloadReady(ready('d-changed', { resourceId: 'res-1' }) as never);
    // 文件在两次尝试之间被修改：ETag 变化，必须重新完整下载
    await handleDownloadReady(ready('d-changed', {
      resourceId: 'res-2',
      etag: '"8-2"',
      lastModified: 'Wed, 02 Jan 2030 00:00:00 GMT',
    }) as never);

    const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect((secondInit.headers as Record<string, string>).Range).toBeUndefined();
    expect(download('d-changed')?.status).toBe('completed');
    expect(savedBlobs[0].size).toBe(8);
  });

  it('restarts from zero when the server answers 200 to a resume attempt', async () => {
    seedDownload('d-restart');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        headers: { 'content-length': '8' },
        chunks: [bytes(1, 2, 3, 4)],
        failAfterChunks: new Error('network reset'),
      }))
      .mockResolvedValueOnce(fakeResponse({
        status: 200,
        headers: { 'content-length': '8' },
        chunks: [bytes(21, 22, 23, 24, 25, 26, 27, 28)],
      }));
    vi.stubGlobal('fetch', fetchMock);

    await handleDownloadReady(ready('d-restart', { resourceId: 'res-1' }) as never);
    await handleDownloadReady(ready('d-restart', { resourceId: 'res-2' }) as never);

    expect(download('d-restart')?.status).toBe('completed');
    expect(savedBlobs[0].size).toBe(8);
  });

  it('stops re-requesting authorization after two resume attempts', async () => {
    // 续传上限为 2 次：网络持续不稳定时必须停下来报错，
    // 否则同一下载会无限次申请授权、无限次重连 Host
    const send = seedDownload('d-exhausted');
    const resetAfterFirstChunk = () => fakeResponse({
      headers: { 'content-length': '8' },
      chunks: [bytes(1, 2, 3, 4)],
      failAfterChunks: new Error('network reset'),
    });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(resetAfterFirstChunk())
      .mockResolvedValueOnce(resetAfterFirstChunk())
      .mockResolvedValueOnce(resetAfterFirstChunk()));

    await handleDownloadReady(ready('d-exhausted', { resourceId: 'res-1' }) as never);
    expect(send).toHaveBeenCalledTimes(1);

    await handleDownloadReady(ready('d-exhausted', { resourceId: 'res-2' }) as never);
    expect(send).toHaveBeenCalledTimes(2);

    // 第三次中断已经用完额度：不再申请授权，直接以失败收尾
    await handleDownloadReady(ready('d-exhausted', { resourceId: 'res-3' }) as never);
    expect(send).toHaveBeenCalledTimes(2);
    expect(download('d-exhausted')?.status).toBe('error');
  });

  it('fails the download when the resume authorization never comes back', async () => {
    // 续传授权是异步的：Host 掉线或命令丢失时 RESP_DOWNLOAD_READY 永远不来。
    // 没有看门狗，条目会停在 downloading 一直转圈，用户看不出该重试。
    const send = seedDownload('d-resume-timeout');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(fakeResponse({
      headers: { 'content-length': '8' },
      chunks: [bytes(1, 2, 3, 4)],
      failAfterChunks: new Error('network reset'),
    })));

    await handleDownloadReady(ready('d-resume-timeout', { resourceId: 'res-1' }) as never);
    expect(send).toHaveBeenCalledTimes(1); // 已重新申请授权

    // 授权不回来：15 秒后必须给出确定结果，而不是继续等
    await vi.advanceTimersByTimeAsync(15_000);

    expect(download('d-resume-timeout')?.status).toBe('error');
    expect(download('d-resume-timeout')?.error).toBe('续传超时，请重新下载');
    expect(send).toHaveBeenCalledTimes(1); // 没有再次申请
  });

  it('ignores a late ready after the download was cancelled', async () => {
    seedDownload('d-cancelled');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    cancelDownload('d-cancelled');
    expect(download('d-cancelled')?.status).toBe('error');

    await handleDownloadReady(ready('d-cancelled') as never);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(savedBlobs).toHaveLength(0);
  });

  it('rejects a resourceId that is not a plain token', async () => {
    seedDownload('d-bad-resource');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await handleDownloadReady(ready('d-bad-resource', { resourceId: '../evil' }) as never);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(download('d-bad-resource')?.status).toBe('error');
  });

  it('treats 416 after all bytes arrived as a completed download', async () => {
    seedDownload('d-416');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        headers: { 'content-length': '8' },
        chunks: [bytes(1, 2, 3, 4, 5, 6, 7, 8)],
        failAfterChunks: new Error('connection closed before EOF'),
      }))
      .mockResolvedValueOnce(fakeResponse({ status: 416 }));
    vi.stubGlobal('fetch', fetchMock);

    await handleDownloadReady(ready('d-416', { resourceId: 'res-1' }) as never);
    await handleDownloadReady(ready('d-416', { resourceId: 'res-2' }) as never);

    expect(download('d-416')?.status).toBe('completed');
    expect(savedBlobs[0].size).toBe(8);
  });
});

describe('download-manager — resourceId only (Host URL stripped by relay)', () => {
  it('ignores a Host downloadUrl and requires a valid resourceId', async () => {
    seedDownload('d-direct');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await handleDownloadReady(ready('d-direct', {
      downloadUrl: 'http://192.168.1.5:8080/download?token=t',
      resourceId: undefined,
    }) as never);

    expect(clickSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(download('d-direct')?.status).toBe('error');
    expect(download('d-direct')?.error).toContain('resourceId');
  });

  it('never clicks a Host-supplied javascript: URL', async () => {
    seedDownload('d-js-url');
    vi.stubGlobal('fetch', vi.fn());
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await handleDownloadReady(ready('d-js-url', {
      downloadUrl: 'javascript:fetch("/api").then(r=>r.text())',
      resourceId: undefined,
    }) as never);

    expect(clickSpy).not.toHaveBeenCalled();
    expect(download('d-js-url')?.status).toBe('error');
  });

  it('rejects a malformed resourceId even when downloadUrl is present', async () => {
    seedDownload('d-bad-url');
    vi.stubGlobal('fetch', vi.fn());

    await handleDownloadReady(ready('d-bad-url', {
      downloadUrl: 'http://127.0.0.1/download?token=t',
      resourceId: '../evil',
    }) as never);

    expect(download('d-bad-url')?.status).toBe('error');
  });
});
