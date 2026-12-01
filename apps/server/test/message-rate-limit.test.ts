import { describe, it, expect } from 'vitest';
import { MessageTokenBucket } from '../src/ws/message-rate-limit';

describe('MessageTokenBucket', () => {
  it('allows a burst up to capacity then rejects', () => {
    const bucket = new MessageTokenBucket(3, 60, 0);
    expect(bucket.take(0)).toBe(true);
    expect(bucket.take(0)).toBe(true);
    expect(bucket.take(0)).toBe(true);
    expect(bucket.take(0)).toBe(false);
  });

  it('refills at the configured per-minute rate', () => {
    const bucket = new MessageTokenBucket(1, 60, 0);
    expect(bucket.take(0)).toBe(true);
    expect(bucket.take(500)).toBe(false);

    // 60/min = 1 token per second
    expect(bucket.take(1000)).toBe(true);
    expect(bucket.take(1000)).toBe(false);
  });

  it('never exceeds capacity after a long idle period', () => {
    const bucket = new MessageTokenBucket(2, 60, 0);
    expect(bucket.take(0)).toBe(true);
    expect(bucket.take(0)).toBe(true);
    expect(bucket.take(60_000)).toBe(true);
    expect(bucket.take(60_000)).toBe(true);
    expect(bucket.take(60_000)).toBe(false);
  });
});
