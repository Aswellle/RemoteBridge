import { describe, expect, it } from 'vitest';
import {
  evaluateRefreshRotation,
  normalizeRefreshVersion,
  REFRESH_ROTATION_GRACE_SECONDS,
} from '../src/utils/refresh-rotation';

describe('evaluateRefreshRotation', () => {
  const now = 1_700_000_000;

  it('rotates when the presented version matches the session version', () => {
    expect(evaluateRefreshRotation({
      presentedVersion: 3,
      currentVersion: 3,
      rotatedAt: now - 60,
      now,
    })).toBe('rotate');
  });

  it('accepts the previous version inside the grace window (concurrent tabs)', () => {
    expect(evaluateRefreshRotation({
      presentedVersion: 2,
      currentVersion: 3,
      rotatedAt: now - REFRESH_ROTATION_GRACE_SECONDS,
      now,
    })).toBe('grace');
  });

  it('rejects the previous version after the grace window', () => {
    expect(evaluateRefreshRotation({
      presentedVersion: 2,
      currentVersion: 3,
      rotatedAt: now - REFRESH_ROTATION_GRACE_SECONDS - 1,
      now,
    })).toBe('reuse');
  });

  it('rejects an old version even inside the grace window', () => {
    expect(evaluateRefreshRotation({
      presentedVersion: 1,
      currentVersion: 3,
      rotatedAt: now,
      now,
    })).toBe('reuse');
  });

  it('rejects a mismatch when there was never a rotation', () => {
    expect(evaluateRefreshRotation({
      presentedVersion: 1,
      currentVersion: 0,
      rotatedAt: null,
      now,
    })).toBe('reuse');
  });

  it('does not treat a future rotation timestamp as a grace window', () => {
    expect(evaluateRefreshRotation({
      presentedVersion: 0,
      currentVersion: 1,
      rotatedAt: now + 5,
      now,
    })).toBe('reuse');
  });
});

describe('normalizeRefreshVersion', () => {
  it('defaults missing and invalid versions to 0 for pre-rotation tokens', () => {
    expect(normalizeRefreshVersion(undefined)).toBe(0);
    expect(normalizeRefreshVersion(null)).toBe(0);
    expect(normalizeRefreshVersion('2')).toBe(0);
    expect(normalizeRefreshVersion(-1)).toBe(0);
    expect(normalizeRefreshVersion(1.5)).toBe(0);
    expect(normalizeRefreshVersion(Number.MAX_SAFE_INTEGER + 1)).toBe(0);
  });

  it('keeps valid non-negative integers', () => {
    expect(normalizeRefreshVersion(0)).toBe(0);
    expect(normalizeRefreshVersion(7)).toBe(7);
  });
});
