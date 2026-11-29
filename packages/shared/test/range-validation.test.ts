import { describe, it, expect } from 'vitest';
import { parseRangeHeader, shouldHonorIfRange, validateRangeAgainstSize } from '../src/protocol/schemas';

// Re-import the range functions from proxy.ts logic (they're not exported from shared,
// so we re-implement the test against the shared validateRangeAgainstSize helper
// and test the parseRangeHeader logic separately).

describe('parseRangeHeader — syntax parsing', () => {
  it('returns null for undefined header', () => {
    expect(parseRangeHeader(undefined)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(parseRangeHeader('')).toBeNull();
  });

  it('parses bytes=0-99', () => {
    expect(parseRangeHeader('bytes=0-99')).toEqual({ start: 0, end: 99 });
  });

  it('parses bytes=100- (open-ended)', () => {
    expect(parseRangeHeader('bytes=100-')).toEqual({ start: 100, end: undefined });
  });

  it('returns null for end < start', () => {
    expect(parseRangeHeader('bytes=50-49')).toBeNull();
  });

  it('returns null for invalid syntax', () => {
    expect(parseRangeHeader('items=0-10')).toBeNull();
    expect(parseRangeHeader('bytes=abc-def')).toBeNull();
    expect(parseRangeHeader('bytes=-10')).toBeNull();
  });

  it('trims whitespace', () => {
    expect(parseRangeHeader('  bytes=0-99  ')).toEqual({ start: 0, end: 99 });
  });
});

describe('validateRangeAgainstSize — satisfiability', () => {
  it('accepts valid range within file', () => {
    expect(validateRangeAgainstSize({ start: 0, end: 99 }, 100)).toBeNull();
    expect(validateRangeAgainstSize({ start: 50, end: 99 }, 100)).toBeNull();
  });

  it('accepts open-ended range', () => {
    expect(validateRangeAgainstSize({ start: 50, end: undefined }, 100)).toBeNull();
  });

  it('rejects start >= fileSize', () => {
    expect(validateRangeAgainstSize({ start: 100, end: 199 }, 100)).not.toBeNull();
    expect(validateRangeAgainstSize({ start: 200, end: 299 }, 100)).not.toBeNull();
  });

  it('accepts end >= fileSize as satisfiable (caller clamps to last byte)', () => {
    // RFC 9110 §14.1.2：end 超界按「到末尾」截断处理，不是不可满足
    expect(validateRangeAgainstSize({ start: 0, end: 100 }, 100)).toBeNull();
    expect(validateRangeAgainstSize({ start: 50, end: 200 }, 100)).toBeNull();
  });

  it('rejects empty file', () => {
    expect(validateRangeAgainstSize({ start: 0, end: 0 }, 0)).toBe('empty file');
  });

  it('accepts full range of exact file size', () => {
    expect(validateRangeAgainstSize({ start: 0, end: 999 }, 1000)).toBeNull();
  });

  it('accepts range at end of file', () => {
    expect(validateRangeAgainstSize({ start: 999, end: 999 }, 1000)).toBeNull();
  });
});

describe('shouldHonorIfRange — conditional Range resume', () => {
  const etag = '"1024-1770000000000"';
  const lastModified = 'Tue, 01 Jan 2030 00:00:00 GMT';

  it('honors Range when no If-Range validator was sent', () => {
    expect(shouldHonorIfRange(undefined, etag, lastModified)).toBe(true);
    expect(shouldHonorIfRange('', etag, lastModified)).toBe(true);
  });

  it('honors Range when the entity tag matches exactly', () => {
    expect(shouldHonorIfRange(etag, etag, lastModified)).toBe(true);
  });

  it('ignores Range when the entity tag differs', () => {
    expect(shouldHonorIfRange('"1024-1770000000001"', etag, lastModified)).toBe(false);
  });

  it('ignores Range for weak entity tags (strong comparison required)', () => {
    expect(shouldHonorIfRange(`W/${etag}`, etag, lastModified)).toBe(false);
  });

  it('honors Range for the same HTTP-date', () => {
    expect(shouldHonorIfRange(lastModified, undefined, lastModified)).toBe(true);
  });

  it('ignores Range for a different HTTP-date', () => {
    expect(shouldHonorIfRange('Wed, 02 Jan 2030 00:00:00 GMT', undefined, lastModified)).toBe(false);
  });

  it('ignores Range when the validator cannot be verified', () => {
    expect(shouldHonorIfRange(etag, undefined, undefined)).toBe(false);
    expect(shouldHonorIfRange(lastModified, undefined, undefined)).toBe(false);
    expect(shouldHonorIfRange('not-a-date', undefined, lastModified)).toBe(false);
  });
});
