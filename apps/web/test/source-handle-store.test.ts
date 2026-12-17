import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SOURCE_HANDLE_TTL_MS,
  createMemorySourceHandleStore,
  getSourceHandle,
  isSourceHandleExpired,
  loadSourceHandle,
  persistSourceHandle,
  pruneSourceHandles,
  querySourcePermission,
  removeSourceHandle,
  requestSourcePermission,
  restoreSourceFile,
  setSourceHandleStoreForTests,
  type SourceHandle,
  type SourceHandleRecord,
} from '../src/lib/upload/source-handle-store';

function makeFile(name: string, size: number): File {
  return new File([new Uint8Array(size)], name);
}

function handleFor(file: File, overrides: Partial<SourceHandle> = {}): SourceHandle {
  return {
    name: file.name,
    async getFile() {
      return file;
    },
    ...overrides,
  };
}

describe('source handle extraction', () => {
  it('returns null for files selected through a plain input', () => {
    expect(getSourceHandle(makeFile('a.txt', 3))).toBeNull();
  });

  it('reads the handle attached by the File System Access picker', () => {
    const file = makeFile('a.txt', 3);
    const handle = handleFor(file);
    Object.defineProperty(file, 'handle', { value: handle });
    expect(getSourceHandle(file)).toBe(handle);
  });

  it('ignores a handle-like object without getFile', () => {
    const file = makeFile('a.txt', 3);
    Object.defineProperty(file, 'handle', { value: { name: 'a.txt' } });
    expect(getSourceHandle(file)).toBeNull();
  });
});

describe('source handle permission', () => {
  it('treats handles without a permission API as granted', async () => {
    const handle = handleFor(makeFile('a.txt', 1));
    expect(await querySourcePermission(handle)).toBe('granted');
    expect(await requestSourcePermission(handle)).toBe(true);
  });

  it('requests read permission in a gesture when it is only prompted', async () => {
    const requestPermission = vi.fn(async () => 'granted' as const);
    const handle = handleFor(makeFile('a.txt', 1), {
      queryPermission: async () => 'prompt',
      requestPermission,
    });
    expect(await requestSourcePermission(handle)).toBe(true);
    expect(requestPermission).toHaveBeenCalledWith({ mode: 'read' });
  });

  it('fails when the user denies read permission', async () => {
    const handle = handleFor(makeFile('a.txt', 1), {
      queryPermission: async () => 'prompt',
      requestPermission: async () => 'denied',
    });
    expect(await requestSourcePermission(handle)).toBe(false);
  });
});

describe('source handle store', () => {
  let store: ReturnType<typeof createMemorySourceHandleStore>;

  beforeEach(() => {
    store = createMemorySourceHandleStore();
    setSourceHandleStoreForTests(store);
  });

  afterEach(() => {
    setSourceHandleStoreForTests(null);
  });

  it('persists and loads a handle by upload id', async () => {
    const handle = handleFor(makeFile('a.txt', 4));
    await persistSourceHandle({ uploadId: 'up-1', fileName: 'a.txt', fileSize: 4, handle });
    const record = await loadSourceHandle('up-1');
    expect(record?.handle).toBe(handle);
    expect(record?.fileSize).toBe(4);
  });

  it('drops expired records on load', async () => {
    await store.put({
      uploadId: 'old',
      fileName: 'a.txt',
      fileSize: 1,
      handle: handleFor(makeFile('a.txt', 1)),
      updatedAt: Date.now() - SOURCE_HANDLE_TTL_MS - 1,
    });
    expect(await loadSourceHandle('old')).toBeNull();
    expect(await store.get('old')).toBeNull();
  });

  it('prunes only expired records', async () => {
    const now = Date.now();
    await store.put({ uploadId: 'old', fileName: 'a', fileSize: 1, handle: handleFor(makeFile('a', 1)), updatedAt: now - SOURCE_HANDLE_TTL_MS - 1 });
    await store.put({ uploadId: 'fresh', fileName: 'b', fileSize: 1, handle: handleFor(makeFile('b', 1)), updatedAt: now });
    expect(await pruneSourceHandles(now)).toBe(1);
    expect(await store.get('fresh')).not.toBeNull();
  });

  it('removes records', async () => {
    await store.put({ uploadId: 'a', fileName: 'a', fileSize: 1, handle: handleFor(makeFile('a', 1)), updatedAt: Date.now() });
    await removeSourceHandle('a');
    expect(await store.get('a')).toBeNull();
  });

  it('flags records past the TTL as expired', () => {
    const record: SourceHandleRecord = {
      uploadId: 'x',
      fileName: 'a',
      fileSize: 1,
      handle: handleFor(makeFile('a', 1)),
      updatedAt: 1000,
    };
    expect(isSourceHandleExpired(record, 1000 + SOURCE_HANDLE_TTL_MS)).toBe(false);
    expect(isSourceHandleExpired(record, 1001 + SOURCE_HANDLE_TTL_MS)).toBe(true);
  });

  it('never throws when the store is unavailable', async () => {
    setSourceHandleStoreForTests({
      async get() {
        throw new Error('idb closed');
      },
      async put() {
        throw new Error('idb closed');
      },
      async delete() {
        throw new Error('idb closed');
      },
      async list() {
        throw new Error('idb closed');
      },
    });
    await expect(persistSourceHandle({ uploadId: 'a', fileName: 'a', fileSize: 1, handle: handleFor(makeFile('a', 1)) })).resolves.toBeUndefined();
    await expect(loadSourceHandle('a')).resolves.toBeNull();
  });
});

describe('restoreSourceFile', () => {
  it('returns the file when permission is granted and identity matches', async () => {
    const file = makeFile('a.txt', 4);
    const record: SourceHandleRecord = {
      uploadId: 'up-1',
      fileName: 'a.txt',
      fileSize: 4,
      handle: handleFor(file),
      updatedAt: Date.now(),
    };
    expect(await restoreSourceFile(record)).toBe(file);
  });

  it('refuses to restore without granted permission', async () => {
    const record: SourceHandleRecord = {
      uploadId: 'up-1',
      fileName: 'a.txt',
      fileSize: 4,
      handle: handleFor(makeFile('a.txt', 4), { queryPermission: async () => 'prompt' }),
      updatedAt: Date.now(),
    };
    expect(await restoreSourceFile(record)).toBeNull();
  });

  it('refuses to restore when the file was replaced', async () => {
    const record: SourceHandleRecord = {
      uploadId: 'up-1',
      fileName: 'a.txt',
      fileSize: 4,
      handle: handleFor(makeFile('a.txt', 99)),
      updatedAt: Date.now(),
    };
    expect(await restoreSourceFile(record)).toBeNull();
  });

  it('returns null when reading the file throws', async () => {
    const record: SourceHandleRecord = {
      uploadId: 'up-1',
      fileName: 'a.txt',
      fileSize: 4,
      handle: {
        async getFile() {
          throw new Error('gone');
        },
      },
      updatedAt: Date.now(),
    };
    expect(await restoreSourceFile(record)).toBeNull();
  });
});
