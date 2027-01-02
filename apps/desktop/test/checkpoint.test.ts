import { describe, expect, it } from 'vitest';
import {
  CheckpointPolicy,
  DEFAULT_CHECKPOINT_BYTES,
  DEFAULT_CHECKPOINT_INTERVAL_MS,
} from '../src/main/transfer/checkpoint';

describe('CheckpointPolicy', () => {
  it('exposes bounded defaults', () => {
    const policy = new CheckpointPolicy();
    expect(policy.bytesThreshold).toBe(DEFAULT_CHECKPOINT_BYTES);
    expect(policy.intervalMs).toBe(DEFAULT_CHECKPOINT_INTERVAL_MS);
  });

  it('triggers on the byte threshold', () => {
    const now = 0;
    const policy = new CheckpointPolicy({ bytesThreshold: 1000, intervalMs: 10_000, now: () => now });
    expect(policy.shouldCheckpoint({ receivedOffset: 999 })).toBe(false);
    expect(policy.shouldCheckpoint({ receivedOffset: 1000 })).toBe(true);
    policy.markCheckpointed(1000);
    expect(policy.shouldCheckpoint({ receivedOffset: 1500 })).toBe(false);
  });

  it('triggers on the time interval even below the byte threshold', () => {
    let now = 0;
    const policy = new CheckpointPolicy({ bytesThreshold: 10_000, intervalMs: 1000, now: () => now });
    expect(policy.shouldCheckpoint({ receivedOffset: 10 })).toBe(false);
    now = 1000;
    expect(policy.shouldCheckpoint({ receivedOffset: 10 })).toBe(true);
  });

  it('always checkpoints on eof or when forced', () => {
    const policy = new CheckpointPolicy({ bytesThreshold: 10_000, intervalMs: 10_000 });
    expect(policy.shouldCheckpoint({ receivedOffset: 1, eof: true })).toBe(true);
    expect(policy.shouldCheckpoint({ receivedOffset: 0, force: true })).toBe(true);
  });

  it('ignores zero-progress states', () => {
    const policy = new CheckpointPolicy({ bytesThreshold: 1, intervalMs: 1 });
    expect(policy.shouldCheckpoint({ receivedOffset: 0 })).toBe(false);
  });

  it('rejects backwards checkpoints and supports restore', () => {
    const policy = new CheckpointPolicy();
    policy.markCheckpointed(100);
    expect(() => policy.markCheckpointed(50)).toThrow();
    policy.restore(4096, 123);
    expect(policy.state).toEqual({ lastCheckpointOffset: 4096, lastCheckpointAt: 123 });
  });
});
