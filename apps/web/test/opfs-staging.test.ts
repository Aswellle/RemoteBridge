import { describe, expect, it } from 'vitest';
import {
  STAGING_TTL_MS,
  clearAllStaging,
  createMemoryStagingStore,
  getStagingUsage,
  isSameIdentity,
  isStagingExpired,
  openStaging,
  pruneStaging,
  stagingFileName,
  type StagingFileHandle,
  type StagingFileSystem,
  type StagingWritable,
} from '../src/lib/download/opfs-staging';

class FakeWritable implements StagingWritable {
  data = new Uint8Array(0);
  private position = 0;
  closed = false;

  async write(chunk: Uint8Array): Promise<void> {
    const end = this.position + chunk.byteLength;
    if (end > this.data.byteLength) {
      const next = new Uint8Array(end);
      next.set(this.data);
      this.data = next;
    }
    this.data.set(chunk, this.position);
    this.position = end;
  }
  async close(): Promise<void> { this.closed = true; }
  async seek(position: number): Promise<void> { this.position = position; }
  async truncate(size: number): Promise<void> {
    const next = new Uint8Array(size);
    next.set(this.data.subarray(0, Math.min(size, this.data.byteLength)));
    this.data = next;
    this.position = Math.min(this.position, size);
  }
}

class FakeFileSystem implements StagingFileSystem {
  readonly files = new Map<string, FakeWritable>();
  /** 已 close 的写入流内容快照，模拟真实 OPFS 落盘 */
  readonly committed = new Map<string, Uint8Array>();

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<StagingFileHandle> {
    let writable = this.files.get(name);
    if (!writable) {
      if (!options?.create) throw new Error('not found');
      writable = new FakeWritable();
      this.files.set(name, writable);
    }
    const self = this;
    return {
      async createWritable(options?: { keepExistingData?: boolean }) {
        const target = new FakeWritable();
        // 真实 OPFS 的默认行为是截断：只有 keepExistingData 才保留旧内容。
        // 假实现必须照做，否则「续传把文件清零」这类缺陷在测试里看不出来。
        if (options?.keepExistingData) {
          const base = self.committed.get(name) ?? writable!.data;
          target.data = new Uint8Array(base);
        }
        return {
          write: (chunk) => target.write(chunk),
          // 只有 close 才提交：真实 OPFS 的写入流在关闭前对其它句柄不可见
          close: async () => {
            target.closed = true;
            self.committed.set(name, target.data);
            self.files.set(name, target);
          },
          seek: (pos) => target.seek(pos),
          truncate: async (size) => { await target.truncate(size); },
        };
      },
      async getFile() {
        // 未提交的写入流不可见：这里只读 committed，模拟「没 close 就没有数据」
        const content = self.committed.get(name) ?? new Uint8Array(0);
        return {
          size: content.byteLength,
          stream: () => new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(content);
              controller.close();
            },
          }),
        };
      },
    };
  }

  async removeEntry(name: string): Promise<void> {
    this.files.delete(name);
    this.committed.delete(name);
  }
}

function env(now = () => 1000) {
  return { root: new FakeFileSystem(), store: createMemoryStagingStore(), now };
}

const identity = {
  fileName: 'movie.mp4',
  totalBytes: 10,
  etag: '"v1"',
};

describe('OPFS download staging', () => {
  it('writes chunks and reports the running byte count', async () => {
    const e = env();
    const staging = await openStaging(e, 'dl-1', identity);
    await staging.write(new Uint8Array([1, 2, 3]));
    await staging.write(new Uint8Array([4, 5]));
    expect(staging.bytesWritten()).toBe(5);
    // 元数据按 4 MiB / 2 s 阈值落库；提交前（readAll）会强制同步一次
    await staging.readAll();
    expect(await e.store.get('dl-1')).toMatchObject({ bytesWritten: 5, etag: '"v1"' });
  });

  it('persists the byte count on readAll even below the checkpoint threshold', async () => {
    const e = env();
    const staging = await openStaging(e, 'dl-1', identity);
    await staging.write(new Uint8Array([1, 2, 3, 4]));
    expect(await e.store.get('dl-1')).toMatchObject({ bytesWritten: 0 });
    await staging.readAll();
    expect(await e.store.get('dl-1')).toMatchObject({ bytesWritten: 4 });
  });

  it('resumes from the recorded offset when the identity matches', async () => {
    const e = env();
    const first = await openStaging(e, 'dl-1', identity);
    await first.write(new Uint8Array([1, 2, 3]));
    await first.readAll();

    const second = await openStaging(e, 'dl-1', identity);
    expect(second.bytesWritten()).toBe(3);
    await second.write(new Uint8Array([4, 5]));
    const chunks = await second.readAll();
    expect(Array.from(chunks[0])).toEqual([1, 2, 3, 4, 5]);
  });

  it('falls back to the on-disk length when the record claims more than was committed', async () => {
    // 写入流只在 close 时落盘：标签页在两次检查点之间退出时，元数据已经前进，
    // 文件却还是旧长度。若直接按记录续传，就会从文件尾之后开始写、中间补零。
    const e = env();
    const first = await openStaging(e, 'dl-1', identity);
    await first.write(new Uint8Array([1, 2, 3]));
    // 不调用 readAll：模拟「元数据写了、数据还在流里」
    await e.store.put({ ...(await e.store.get('dl-1'))!, bytesWritten: 5 });

    const second = await openStaging(e, 'dl-1', identity);
    expect(second.bytesWritten()).toBe(0);
    await second.write(new Uint8Array([7, 8]));
    const chunks = await second.readAll();
    expect(Array.from(chunks[0])).toEqual([7, 8]);
  });

  it('commits bytes to disk at each checkpoint so a refresh resumes from real data', async () => {
    // 检查点必须先落盘再写元数据；否则刷新后续传偏移指向文件里不存在的位置。
    const e = env();
    const first = await openStaging(e, 'dl-1', identity);
    const chunk = new Uint8Array(4 * 1024 * 1024).fill(5);
    await first.write(chunk);
    // 跨过检查点阈值后，不 close 也应该已经落盘
    const onDisk = (await e.root.getFileHandle(stagingFileName('dl-1'))).getFile();
    expect((await onDisk).size).toBe(chunk.byteLength);
  });

  it('discards stale data when the ETag changes', async () => {
    const e = env();
    const first = await openStaging(e, 'dl-1', identity);
    await first.write(new Uint8Array([9, 9, 9]));
    await first.readAll();

    const second = await openStaging(e, 'dl-1', { ...identity, etag: '"v2"' });
    expect(second.bytesWritten()).toBe(0);
    await second.write(new Uint8Array([1]));
    const chunks = await second.readAll();
    expect(Array.from(chunks[0])).toEqual([1]);
  });

  it('discards stale data when the size changes', async () => {
    const e = env();
    const first = await openStaging(e, 'dl-1', identity);
    await first.write(new Uint8Array([1, 2]));
    await first.readAll();

    const second = await openStaging(e, 'dl-1', { ...identity, totalBytes: 99 });
    expect(second.bytesWritten()).toBe(0);
  });

  it('discards staging owned by another session', async () => {
    const e = env();
    const first = await openStaging(e, 'dl-1', identity, 'session-a');
    await first.write(new Uint8Array([1, 2, 3]));
    await first.readAll();

    // 换会话后同 downloadId 只是巧合，不能拼接另一会话的数据
    const second = await openStaging(e, 'dl-1', identity, 'session-b');
    expect(second.bytesWritten()).toBe(0);
    expect(await e.store.get('dl-1')).toMatchObject({ sessionId: 'session-b' });
  });

  it('keeps resuming when the session matches', async () => {
    const e = env();
    const first = await openStaging(e, 'dl-1', identity, 'session-a');
    await first.write(new Uint8Array([1, 2]));
    await first.readAll();

    const second = await openStaging(e, 'dl-1', identity, 'session-a');
    expect(second.bytesWritten()).toBe(2);
  });

  it('discards a session-bound record when no session is supplied', async () => {
    const e = env();
    const first = await openStaging(e, 'dl-1', identity, 'session-a');
    await first.write(new Uint8Array([1]));
    await first.readAll();

    const second = await openStaging(e, 'dl-1', identity);
    expect(second.bytesWritten()).toBe(0);
  });

  it('discards expired staging records', async () => {
    let now = 1000;
    const e = env(() => now);
    const first = await openStaging(e, 'dl-1', identity);
    await first.write(new Uint8Array([1, 2]));
    await first.readAll();

    now += STAGING_TTL_MS + 1;
    const second = await openStaging(e, 'dl-1', identity);
    expect(second.bytesWritten()).toBe(0);
  });

  it('removes the staging file when discarded', async () => {
    const e = env();
    const staging = await openStaging(e, 'dl-1', identity);
    await staging.write(new Uint8Array([1]));
    await staging.discard();
    expect(await e.store.get('dl-1')).toBeNull();
    expect(e.root.files.size).toBe(0);
  });

  it('prunes only expired records', async () => {
    let now = 1000;
    const e = env(() => now);
    await openStaging(e, 'old', identity);
    now += STAGING_TTL_MS + 1;
    await openStaging(e, 'fresh', identity);

    expect(await pruneStaging(e, now)).toBe(1);
    expect(await e.store.get('old')).toBeNull();
    expect(await e.store.get('fresh')).not.toBeNull();
  });

  it('sanitizes download ids used as file names', () => {
    expect(stagingFileName('a/b\\c')).toBe('a_b_c.part');
    expect(stagingFileName('ok-1_x')).toBe('ok-1_x.part');
  });

  it('requires size and the full validator set to match (fail closed)', () => {
    // 任一侧缺失校验器或大小不同都不能证明是同一文件，必须重新下载
    expect(isSameIdentity(
      { fileName: 'a', totalBytes: 0 },
      { fileName: 'a', totalBytes: 10, etag: '"v1"' },
    )).toBe(false);
    expect(isSameIdentity(
      { fileName: 'a', totalBytes: 10 },
      { fileName: 'a', totalBytes: 10, etag: '"v1"' },
    )).toBe(false);
    expect(isSameIdentity(
      { fileName: 'a', totalBytes: 10, etag: '"v1"' },
      { fileName: 'a', totalBytes: 10, lastModified: 'Tue, 01 Jan 2030 00:00:00 GMT' },
    )).toBe(false);
    expect(isSameIdentity(
      { fileName: 'a', totalBytes: 10, etag: '"v1"', lastModified: 'Tue, 01 Jan 2030 00:00:00 GMT' },
      { fileName: 'a', totalBytes: 10, etag: '"v1"', lastModified: 'Tue, 01 Jan 2030 00:00:00 GMT' },
    )).toBe(true);
    expect(isSameIdentity(
      { fileName: 'a', totalBytes: 10 },
      { fileName: 'b', totalBytes: 10 },
    )).toBe(false);
  });

  it('flags records past the TTL as expired', () => {
    const record = {
      downloadId: 'x',
      fileName: 'a',
      totalBytes: 1,
      bytesWritten: 0,
      updatedAt: 1000,
    };
    expect(isStagingExpired(record, 1000 + STAGING_TTL_MS)).toBe(false);
    expect(isStagingExpired(record, 1001 + STAGING_TTL_MS)).toBe(true);
  });
});

describe('OPFS staging reset', () => {
  it('clears content and byte count so the same handle restarts at zero', async () => {
    const e = env();
    const staging = await openStaging(e, 'dl-1', identity);
    await staging.write(new Uint8Array([1, 2, 3, 4]));
    expect(staging.bytesWritten()).toBe(4);

    await staging.reset();
    expect(staging.bytesWritten()).toBe(0);
    expect(await e.store.get('dl-1')).toMatchObject({ bytesWritten: 0 });

    await staging.write(new Uint8Array([9]));
    const chunks = await staging.readAll();
    expect(Array.from(chunks[0])).toEqual([9]);
  });
});

describe('OPFS staging export', () => {
  it('streams chunks to the writer without materialising the whole file', async () => {
    const e = env();
    const staging = await openStaging(e, 'dl-1', identity);
    await staging.write(new Uint8Array([1, 2]));
    await staging.write(new Uint8Array([3]));

    const seen: number[][] = [];
    const written = await staging.exportTo(async (chunk) => {
      seen.push(Array.from(chunk));
    });

    expect(written).toBe(3);
    expect(seen.flat()).toEqual([1, 2, 3]);
    // 导出前必须把元数据同步到真实字节数
    expect(await e.store.get('dl-1')).toMatchObject({ bytesWritten: 3 });
  });

  it('can export after a prior readAll on the same handle', async () => {
    const e = env();
    const staging = await openStaging(e, 'dl-1', identity);
    await staging.write(new Uint8Array([4, 5]));
    await staging.readAll();

    const seen: number[] = [];
    const written = await staging.exportTo(async (chunk) => {
      seen.push(...chunk);
    });
    expect(written).toBe(2);
    expect(seen).toEqual([4, 5]);
  });
});

describe('OPFS staging usage', () => {
  it('reports count, total bytes and the oldest update time', async () => {
    let now = 1000;
    const e = env(() => now);
    const first = await openStaging(e, 'dl-1', identity);
    await first.write(new Uint8Array([1, 2, 3]));
    await first.readAll();

    now += 500;
    const second = await openStaging(e, 'dl-2', { ...identity, fileName: 'b.mp4' });
    await second.write(new Uint8Array([1, 2]));
    await second.readAll();

    const usage = await getStagingUsage(e);
    expect(usage.count).toBe(2);
    expect(usage.bytes).toBe(5);
    expect(usage.oldestUpdatedAt).toBe(1000);
  });

  it('returns an empty usage when nothing is staged', async () => {
    const e = env();
    expect(await getStagingUsage(e)).toEqual({ count: 0, bytes: 0, oldestUpdatedAt: null });
  });

  it('clears every staging record regardless of expiry', async () => {
    const e = env();
    const first = await openStaging(e, 'dl-1', identity);
    await first.write(new Uint8Array([1]));
    const second = await openStaging(e, 'dl-2', identity);
    await second.write(new Uint8Array([2]));

    expect(await clearAllStaging(e)).toBe(2);
    expect(await e.store.list()).toHaveLength(0);
    expect(e.root.files.size).toBe(0);
  });
});
