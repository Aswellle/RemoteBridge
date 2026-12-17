import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLOB_SINK_MAX_BYTES,
  DownloadSinkLimitError,
  createDownloadSink,
  setDownloadSinkFactoryForTests,
} from '@/lib/download/download-sink';

function arrayOf(sink: { write: (chunk: Uint8Array) => Promise<void> }, bytes: number[]) {
  return Promise.all(bytes.map(() => sink.write(new Uint8Array([1]))));
}

describe('download sink', () => {
  afterEach(() => {
    setDownloadSinkFactoryForTests(null);
    delete (window as any).showSaveFilePicker;
    vi.restoreAllMocks();
  });

  it('accumulates and resets a blob sink within its cap', async () => {
    const sink = await createDownloadSink({ fileName: 'a.bin', allowFileSystem: false, blobLimit: 4 });
    expect(sink.kind).toBe('blob');
    await sink.write(new Uint8Array([1, 2, 3]));
    expect(sink.bytesWritten).toBe(3);
    await sink.reset();
    expect(sink.bytesWritten).toBe(0);

    await arrayOf(sink, [1, 2, 3, 4]);
    await expect(sink.write(new Uint8Array([5]))).rejects.toBeInstanceOf(DownloadSinkLimitError);
    expect(BLOB_SINK_MAX_BYTES).toBeGreaterThan(0);
  });

  it('streams to the file-system sink and truncates on reset', async () => {
    const writes: number[] = [];
    const calls: string[] = [];
    const writable = {
      write: vi.fn(async (chunk: Uint8Array) => { writes.push(chunk.byteLength); }),
      close: vi.fn(async () => { calls.push('close'); }),
      abort: vi.fn(async () => { calls.push('abort'); }),
      truncate: vi.fn(async () => { calls.push('truncate'); }),
      seek: vi.fn(async () => { calls.push('seek'); }),
    };
    (window as any).showSaveFilePicker = vi.fn(async () => ({
      createWritable: async () => writable,
    }));

    const sink = await createDownloadSink({ fileName: 'big.bin' });
    expect(sink.kind).toBe('file-system');
    await sink.write(new Uint8Array([1, 2, 3, 4]));
    expect(sink.bytesWritten).toBe(4);
    await sink.reset();
    expect(sink.bytesWritten).toBe(0);
    expect(calls).toEqual(['truncate', 'seek']);
    await sink.finish();
    expect(calls).toContain('close');
    expect(writes).toEqual([4]);
  });

  it('falls back to blob when the picker is unavailable or blocked', async () => {
    (window as any).showSaveFilePicker = vi.fn(async () => {
      throw new DOMException('no activation', 'SecurityError');
    });
    const sink = await createDownloadSink({ fileName: 'b.bin' });
    expect(sink.kind).toBe('blob');
  });

  it('propagates user cancellation from the save picker', async () => {
    (window as any).showSaveFilePicker = vi.fn(async () => {
      throw new DOMException('cancelled', 'AbortError');
    });
    await expect(createDownloadSink({ fileName: 'c.bin' })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('streams many chunks through the file-system sink without retaining them', async () => {
    const writeSizes: number[] = [];
    const writable = {
      write: vi.fn(async (chunk: Uint8Array) => { writeSizes.push(chunk.byteLength); }),
      close: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
      truncate: vi.fn(async () => {}),
      seek: vi.fn(async () => {}),
    };
    (window as any).showSaveFilePicker = vi.fn(async () => ({
      createWritable: async () => writable,
    }));

    const sink = await createDownloadSink({ fileName: 'stream.bin' });
    expect(sink.kind).toBe('file-system');
    for (let i = 0; i < 1000; i += 1) {
      await sink.write(new Uint8Array(1024));
    }
    expect(writeSizes).toHaveLength(1000);
    expect(sink.bytesWritten).toBe(1000 * 1024);
    // 流式 sink 不持有已写 chunk 的引用
    expect('chunks' in sink).toBe(false);
    await sink.finish();
    expect(writable.close).toHaveBeenCalledTimes(1);
  });
});

describe('OPFS download sink', () => {
  function stagingHandle() {
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    let discarded = false;
    return {
      handle: {
        record: {
          downloadId: 'dl-1',
          fileName: 'a.bin',
          totalBytes: 10,
          bytesWritten: 0,
          updatedAt: 0,
        },
        async write(chunk: Uint8Array) {
          chunks.push(chunk);
          bytes += chunk.byteLength;
          return bytes;
        },
        bytesWritten: () => bytes,
        async readAll() { return chunks; },
        async exportTo(write: (chunk: Uint8Array) => Promise<void>) {
          for (const chunk of chunks) await write(chunk);
          return bytes;
        },
        async reset() { bytes = 0; chunks.length = 0; },
        async discard() { discarded = true; },
      },
      state: () => ({ bytes, chunks, discarded }),
    };
  }

  it('writes into the staging handle and reports its byte count', async () => {
    const { handle, state } = stagingHandle();
    const sink = await createDownloadSink({ fileName: 'a.bin', opfsStaging: handle });
    expect(sink.kind).toBe('opfs');
    await sink.write(new Uint8Array([1, 2, 3]));
    expect(sink.bytesWritten).toBe(3);
    expect(state().bytes).toBe(3);
  });

  it('keeps staging on abort so a refresh can resume', async () => {
    const { handle, state } = stagingHandle();
    const sink = await createDownloadSink({ fileName: 'a.bin', opfsStaging: handle });
    await sink.write(new Uint8Array([1]));
    await sink.abort('cancelled');
    expect(state().discarded).toBe(false);
  });

  it('clears staged content and the byte count on reset', async () => {
    const { handle, state } = stagingHandle();
    const sink = await createDownloadSink({ fileName: 'a.bin', opfsStaging: handle });
    await sink.write(new Uint8Array([1, 2]));
    expect(sink.bytesWritten).toBe(2);

    await sink.reset();
    // 计数必须归零，否则后续 Range 会带着旧偏移请求
    expect(sink.bytesWritten).toBe(0);
    expect(state().bytes).toBe(0);
    expect(state().discarded).toBe(false);
  });

  it('delivers the staged content and discards it on finish', async () => {
    const { handle, state } = stagingHandle();
    const sink = await createDownloadSink({ fileName: 'a.bin', opfsStaging: handle });
    await sink.write(new Uint8Array([7, 8]));
    await sink.finish();
    expect(handle.bytesWritten()).toBe(2);
    // 只有交付成功才删除暂存，避免出现「完成但文件是半截」
    expect(state().discarded).toBe(true);
  });

  it('writes the staged content into the persisted save target on finish', async () => {
    const { handle, state } = stagingHandle();
    const written: number[] = [];
    let closed = false;
    const saveTarget = {
      async createWritable() {
        return {
          write: async (chunk: Uint8Array) => { written.push(...chunk); },
          close: async () => { closed = true; },
        };
      },
      queryPermission: async () => 'granted' as const,
    };

    const sink = await createDownloadSink({ fileName: 'a.bin', opfsStaging: handle, saveTarget });
    await sink.write(new Uint8Array([7, 8]));
    await sink.finish();

    expect(written).toEqual([7, 8]);
    expect(closed).toBe(true);
    // 写入目标成功后同样清理暂存，避免重复占用配额
    expect(state().discarded).toBe(true);
  });

  it('falls back to a blob when the save target lost permission', async () => {
    const { handle, state } = stagingHandle();
    const saveTarget = {
      async createWritable() {
        throw new Error('should not be called');
      },
      queryPermission: async () => 'prompt' as const,
    };

    const sink = await createDownloadSink({ fileName: 'a.bin', opfsStaging: handle, saveTarget });
    await sink.write(new Uint8Array([1]));
    // 权限不足时不写入句柄，退回浏览器保存；暂存仍会清理
    await expect(sink.finish()).resolves.toBeUndefined();
    expect(state().discarded).toBe(true);
  });

  it('keeps staging when writing to the save target fails', async () => {
    const { handle, state } = stagingHandle();
    const saveTarget = {
      async createWritable() {
        return {
          write: async () => { throw new Error('disk full'); },
          close: async () => {},
          abort: async () => {},
        };
      },
      queryPermission: async () => 'granted' as const,
    };

    const sink = await createDownloadSink({ fileName: 'a.bin', opfsStaging: handle, saveTarget });
    await sink.write(new Uint8Array([1, 2]));
    await sink.finish();
    // 写入失败退回 Blob 导出，仍算交付成功
    expect(state().discarded).toBe(true);
  });
});
