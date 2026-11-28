import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RETRYABLE_UPLOADS,
  UPLOAD_RETRY_TTL_MS,
  clearRetryableUploads,
  hasRetryableUpload,
  rememberRetryableUpload,
  retryableUploadCountForTests,
  takeRetryableUpload,
} from '../src/lib/upload-retry';

function fakeFile(name = 'a.bin'): File {
  return new File([new Uint8Array([1, 2, 3])], name);
}

afterEach(() => {
  clearRetryableUploads();
  vi.useRealTimers();
});

describe('retryable uploads', () => {
  it('keeps the File and options until taken once', () => {
    const file = fakeFile('report.pdf');
    rememberRetryableUpload('u1', file, {
      targetCategory: 'documents',
      conflictPolicy: 'overwrite',
    });

    expect(hasRetryableUpload('u1')).toBe(true);
    const entry = takeRetryableUpload('u1');
    expect(entry?.file).toBe(file);
    expect(entry?.options).toEqual({
      targetCategory: 'documents',
      conflictPolicy: 'overwrite',
    });

    expect(hasRetryableUpload('u1')).toBe(false);
    expect(takeRetryableUpload('u1')).toBeUndefined();
  });

  it('expires entries after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    rememberRetryableUpload('u1', fakeFile());
    expect(retryableUploadCountForTests()).toBe(1);

    vi.advanceTimersByTime(UPLOAD_RETRY_TTL_MS + 1);
    expect(hasRetryableUpload('u1')).toBe(false);
    expect(retryableUploadCountForTests()).toBe(0);
  });

  it('evicts the oldest entry when the cap is reached', () => {
    for (let i = 0; i < MAX_RETRYABLE_UPLOADS + 2; i++) {
      rememberRetryableUpload(`u${i}`, fakeFile(`f${i}.bin`));
    }

    expect(retryableUploadCountForTests()).toBe(MAX_RETRYABLE_UPLOADS);
    expect(hasRetryableUpload('u0')).toBe(false);
    expect(hasRetryableUpload('u1')).toBe(false);
    expect(hasRetryableUpload(`u${MAX_RETRYABLE_UPLOADS + 1}`)).toBe(true);
  });

  it('replace an existing entry with the latest File', () => {
    const first = fakeFile('first.bin');
    const second = fakeFile('second.bin');
    rememberRetryableUpload('u1', first);
    rememberRetryableUpload('u1', second);

    expect(retryableUploadCountForTests()).toBe(1);
    expect(takeRetryableUpload('u1')?.file).toBe(second);
  });

  it('clears all references', () => {
    rememberRetryableUpload('u1', fakeFile());
    rememberRetryableUpload('u2', fakeFile());
    clearRetryableUploads();
    expect(retryableUploadCountForTests()).toBe(0);
  });
});
