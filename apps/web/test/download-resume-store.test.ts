import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_PERSISTED_DOWNLOADS,
  PERSISTED_DOWNLOAD_TTL_MS,
  clearPersistedDownloads,
  loadPersistedDownloads,
  persistDownload,
  removePersistedDownload,
  stagedBytes,
} from '../src/lib/download/download-resume-store';

const record = {
  downloadId: 'dl-1',
  fileName: 'movie.mp4',
  filePath: '/videos/movie.mp4',
  fileSize: 1000,
  etag: '"v1"',
  sessionId: 'session-1',
};

beforeEach(() => {
  window.sessionStorage.clear();
});

describe('download resume store', () => {
  it('persists and reloads a record for the same session', () => {
    persistDownload(record);
    const loaded = loadPersistedDownloads('session-1');
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      downloadId: 'dl-1',
      fileName: 'movie.mp4',
      etag: '"v1"',
    });
    expect(loaded[0].updatedAt).toBeGreaterThan(0);
  });

  it('filters records belonging to other sessions', () => {
    persistDownload(record);
    expect(loadPersistedDownloads('session-2')).toEqual([]);
    expect(loadPersistedDownloads(null)).toEqual([]);
  });

  it('overwrites the record for the same download id', () => {
    persistDownload(record);
    persistDownload({ ...record, fileSize: 2000, etag: '"v2"' });
    const loaded = loadPersistedDownloads('session-1');
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ fileSize: 2000, etag: '"v2"' });
  });

  it('drops records past the TTL', () => {
    persistDownload(record);
    const future = Date.now() + PERSISTED_DOWNLOAD_TTL_MS + 1;
    expect(loadPersistedDownloads('session-1', future)).toEqual([]);
  });

  it('removes a single record and clears everything', () => {
    persistDownload(record);
    persistDownload({ ...record, downloadId: 'dl-2' });
    removePersistedDownload('dl-1');
    expect(loadPersistedDownloads('session-1').map((r) => r.downloadId)).toEqual(['dl-2']);
    clearPersistedDownloads();
    expect(loadPersistedDownloads('session-1')).toEqual([]);
  });

  it('caps the number of persisted records', () => {
    for (let i = 0; i < MAX_PERSISTED_DOWNLOADS + 5; i++) {
      persistDownload({ ...record, downloadId: `dl-${i}` });
    }
    expect(loadPersistedDownloads('session-1')).toHaveLength(MAX_PERSISTED_DOWNLOADS);
  });

  it('ignores malformed stored data', () => {
    window.sessionStorage.setItem('rb-pending-downloads', '{not json');
    expect(loadPersistedDownloads('session-1')).toEqual([]);

    window.sessionStorage.setItem('rb-pending-downloads', JSON.stringify([{ downloadId: 1 }]));
    expect(loadPersistedDownloads('session-1')).toEqual([]);
  });

  it('reports zero staged bytes without a sink', () => {
    expect(stagedBytes(undefined)).toBe(0);
    expect(stagedBytes({ bytesWritten: 42 } as never)).toBe(42);
  });

  it('survives a storage that throws', () => {
    const spy = vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(() => persistDownload(record)).not.toThrow();
    spy.mockRestore();
  });
});
