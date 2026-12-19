import { afterEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_RESUME_TTL_MS } from '@remotebridge/shared';
import {
  MAX_PERSISTED_UPLOADS,
  PERSISTED_UPLOAD_TTL_MS,
  clearPersistedUploads,
  loadPersistedUploads,
  matchesPersistedUpload,
  persistPendingUpload,
  removePersistedUpload,
  type PersistedUpload,
} from '../src/lib/upload-resume-store';
import { SOURCE_HANDLE_TTL_MS } from '../src/lib/upload/source-handle-store';

function record(overrides: Partial<PersistedUpload> = {}): PersistedUpload {
  return {
    uploadId: 'u1',
    fileName: 'report.pdf',
    fileSize: 1234,
    mimeType: 'application/pdf',
    category: 'documents',
    conflictPolicy: 'rename',
    digest: 'a'.repeat(64),
    sessionId: 's1',
    createdAt: Date.now(),
    ...overrides,
  };
}

afterEach(() => {
  clearPersistedUploads();
  sessionStorage.clear();
  vi.useRealTimers();
});

describe('persisted uploads', () => {
  it('round-trips records for the matching session only', () => {
    persistPendingUpload(record({ uploadId: 'u1' }));
    persistPendingUpload(record({ uploadId: 'u2', sessionId: 's2' }));

    const loaded = loadPersistedUploads('s1');
    expect(loaded.map((r) => r.uploadId)).toEqual(['u1']);
    expect(loadPersistedUploads('s2').map((r) => r.uploadId)).toEqual(['u2']);
    expect(loadPersistedUploads(null)).toEqual([]);
  });

  it('removes a single record', () => {
    persistPendingUpload(record({ uploadId: 'u1' }));
    persistPendingUpload(record({ uploadId: 'u2' }));
    removePersistedUpload('u1');
    expect(loadPersistedUploads('s1').map((r) => r.uploadId)).toEqual(['u2']);
  });

  it('expires records after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    persistPendingUpload(record({ uploadId: 'u1' }));

    vi.advanceTimersByTime(PERSISTED_UPLOAD_TTL_MS + 1);
    expect(loadPersistedUploads('s1')).toEqual([]);
  });

  it('keeps at most the newest records', () => {
    for (let i = 0; i < MAX_PERSISTED_UPLOADS + 2; i++) {
      persistPendingUpload(record({ uploadId: `u${i}`, fileName: `f${i}.bin` }));
    }
    const loaded = loadPersistedUploads('s1');
    expect(loaded).toHaveLength(MAX_PERSISTED_UPLOADS);
    expect(loaded.some((r) => r.uploadId === 'u0')).toBe(false);
    expect(loaded.some((r) => r.uploadId === 'u1')).toBe(false);
    expect(loaded.some((r) => r.uploadId === `u${MAX_PERSISTED_UPLOADS + 1}`)).toBe(true);
  });

  it('ignores corrupted storage instead of throwing', () => {
    sessionStorage.setItem('rb-pending-uploads', '{not json');
    expect(loadPersistedUploads('s1')).toEqual([]);
  });

  it('matches the re-selected file by name and size', () => {
    const entry = record();
    expect(matchesPersistedUpload(entry, { name: 'report.pdf', size: 1234 })).toBe(true);
    expect(matchesPersistedUpload(entry, { name: 'report.pdf', size: 1235 })).toBe(false);
    expect(matchesPersistedUpload(entry, { name: 'other.pdf', size: 1234 })).toBe(false);
  });

  it('shares one TTL with the Host so recovery prompts never outlive the temp file', () => {
    // 三处有效期必须一致：Host 保留暂停文件、浏览器保留恢复记录、浏览器保留
    // 源文件句柄。任何一方更长，都会让提示条引导用户做一次注定失败的恢复。
    expect(PERSISTED_UPLOAD_TTL_MS).toBe(UPLOAD_RESUME_TTL_MS);
    expect(SOURCE_HANDLE_TTL_MS).toBe(UPLOAD_RESUME_TTL_MS);
  });
});
