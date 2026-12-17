import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SAVE_TARGET_TTL_MS,
  beginSaveTargetPick,
  canPickSaveTarget,
  clearAllSaveTargets,
  createMemorySaveTargetStore,
  isSaveTargetCancelled,
  isSaveTargetExpired,
  loadSaveTarget,
  markSaveTargetCancelled,
  persistSaveTarget,
  pruneSaveTargets,
  querySaveTargetPermission,
  removeSaveTarget,
  requestSaveTargetPermission,
  resetPendingSaveTargetsForTests,
  setSaveTargetStoreForTests,
  takePendingSaveTarget,
  type SaveTargetHandle,
  type SaveTargetRecord,
} from '../src/lib/download/save-target-store';

function handle(overrides: Partial<SaveTargetHandle> = {}): SaveTargetHandle {
  return {
    async createWritable() {
      return { write: async () => {}, close: async () => {} };
    },
    ...overrides,
  };
}

describe('save target session cache', () => {
  beforeEach(() => {
    resetPendingSaveTargetsForTests();
  });

  afterEach(() => {
    delete (window as any).showSaveFilePicker;
    resetPendingSaveTargetsForTests();
    setSaveTargetStoreForTests(null);
  });

  it('stores a picked handle for the pending download and takes it once', () => {
    const target = handle();
    // 模拟 picker 异步完成
    (window as any).showSaveFilePicker = vi.fn(async () => target);
    beginSaveTargetPick('dl-1', 'a.bin');
    expect(takePendingSaveTarget('dl-1')).toBeNull(); // promise 尚未结算

    return Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => {
        expect(takePendingSaveTarget('dl-1')).toBe(target);
        // 取出后即清除，避免下一次下载复用同一个句柄
        expect(takePendingSaveTarget('dl-1')).toBeNull();
      });
  });

  it('marks the download cancelled when the user dismisses the picker', async () => {
    (window as any).showSaveFilePicker = vi.fn(async () => {
      throw new DOMException('cancelled', 'AbortError');
    });
    beginSaveTargetPick('dl-2', 'b.bin');
    await Promise.resolve();
    await Promise.resolve();
    expect(isSaveTargetCancelled('dl-2')).toBe(true);
    expect(takePendingSaveTarget('dl-2')).toBeNull();
  });

  it('treats a picker failure as "no target" rather than cancelling', async () => {
    (window as any).showSaveFilePicker = vi.fn(async () => {
      throw new DOMException('no activation', 'SecurityError');
    });
    beginSaveTargetPick('dl-3', 'c.bin');
    await Promise.resolve();
    await Promise.resolve();
    expect(isSaveTargetCancelled('dl-3')).toBe(false);
    expect(takePendingSaveTarget('dl-3')).toBeNull();
  });

  it('does nothing when the picker API is unavailable', () => {
    expect(canPickSaveTarget()).toBe(false);
    beginSaveTargetPick('dl-4', 'd.bin');
    expect(isSaveTargetCancelled('dl-4')).toBe(false);
    expect(takePendingSaveTarget('dl-4')).toBeNull();
  });

  it('clears a previous cancellation when asked', () => {
    markSaveTargetCancelled('dl-5');
    expect(isSaveTargetCancelled('dl-5')).toBe(true);
  });
});

describe('save target permission', () => {
  it('treats handles without a permission API as granted', async () => {
    expect(await querySaveTargetPermission(handle())).toBe('granted');
    expect(await requestSaveTargetPermission(handle())).toBe(true);
  });

  it('reports prompt and requests readwrite when permission is missing', async () => {
    const requestPermission = vi.fn(async () => 'granted' as const);
    const target = handle({
      queryPermission: async () => 'prompt',
      requestPermission,
    });
    expect(await querySaveTargetPermission(target)).toBe('prompt');
    expect(await requestSaveTargetPermission(target)).toBe(true);
    expect(requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' });
  });

  it('fails when the user denies permission', async () => {
    const target = handle({
      queryPermission: async () => 'prompt',
      requestPermission: async () => 'denied',
    });
    expect(await requestSaveTargetPermission(target)).toBe(false);
  });

  it('falls back to prompt when querying throws', async () => {
    const target = handle({
      queryPermission: async () => {
        throw new Error('detached');
      },
    });
    expect(await querySaveTargetPermission(target)).toBe('prompt');
  });
});

describe('save target store', () => {
  let store: ReturnType<typeof createMemorySaveTargetStore>;

  beforeEach(() => {
    store = createMemorySaveTargetStore();
    setSaveTargetStoreForTests(store);
  });

  afterEach(() => {
    setSaveTargetStoreForTests(null);
  });

  it('persists and loads a handle by download id', async () => {
    const target = handle();
    await persistSaveTarget({ downloadId: 'dl-1', fileName: 'a.bin', handle: target });
    const record = await loadSaveTarget('dl-1');
    expect(record?.handle).toBe(target);
    expect(record?.fileName).toBe('a.bin');
  });

  it('drops expired records on load', async () => {
    const target = handle();
    await store.put({
      downloadId: 'old',
      fileName: 'a.bin',
      handle: target,
      updatedAt: Date.now() - SAVE_TARGET_TTL_MS - 1,
    });
    expect(await loadSaveTarget('old')).toBeNull();
    // 读回时顺手清理，避免过期句柄长期占用空间
    expect(await store.get('old')).toBeNull();
  });

  it('prunes only expired records', async () => {
    const now = Date.now();
    await store.put({ downloadId: 'old', fileName: 'a', handle: handle(), updatedAt: now - SAVE_TARGET_TTL_MS - 1 });
    await store.put({ downloadId: 'fresh', fileName: 'b', handle: handle(), updatedAt: now });
    expect(await pruneSaveTargets(now)).toBe(1);
    expect(await store.get('fresh')).not.toBeNull();
  });

  it('removes and clears records', async () => {
    await store.put({ downloadId: 'a', fileName: 'a', handle: handle(), updatedAt: Date.now() });
    await store.put({ downloadId: 'b', fileName: 'b', handle: handle(), updatedAt: Date.now() });
    await removeSaveTarget('a');
    expect(await store.get('a')).toBeNull();
    expect(await clearAllSaveTargets()).toBe(1);
    expect(await store.list()).toHaveLength(0);
  });

  it('flags records past the TTL as expired', () => {
    const record: SaveTargetRecord = {
      downloadId: 'x',
      fileName: 'a',
      handle: handle(),
      updatedAt: 1000,
    };
    expect(isSaveTargetExpired(record, 1000 + SAVE_TARGET_TTL_MS)).toBe(false);
    expect(isSaveTargetExpired(record, 1001 + SAVE_TARGET_TTL_MS)).toBe(true);
  });

  it('never throws when the store is unavailable', async () => {
    setSaveTargetStoreForTests({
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
    await expect(persistSaveTarget({ downloadId: 'a', fileName: 'a', handle: handle() })).resolves.toBeUndefined();
    await expect(loadSaveTarget('a')).resolves.toBeNull();
    await expect(removeSaveTarget('a')).resolves.toBeUndefined();
  });
});
