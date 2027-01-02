import { describe, expect, it } from 'vitest';
import {
  cohortBucket,
  getRolloutOptions,
  resolveRollout,
} from '../src/rtc/rollout';
import { isRtcRolloutEnabled } from '../src/ws/rtc-signaling';

describe('RTC rollout', () => {
  it('defaults to fully enabled with no kill switch', () => {
    expect(getRolloutOptions({})).toEqual({ killSwitch: false, percent: 100 });
    expect(resolveRollout('client-1', { killSwitch: false, percent: 100 })).toMatchObject({
      enabled: true,
      cohort: 'all',
    });
  });

  it('disables every session when the kill switch is on', () => {
    expect(resolveRollout('client-1', { killSwitch: true, percent: 100 })).toEqual({
      enabled: false,
      cohort: null,
      percent: 0,
    });
  });

  it('disables every session at zero percent', () => {
    expect(resolveRollout('client-1', { killSwitch: false, percent: 0 })).toMatchObject({
      enabled: false,
      cohort: null,
    });
  });

  it('maps an identity to a stable bucket', () => {
    const bucket = cohortBucket('client-1');
    expect(bucket).toBeGreaterThanOrEqual(0);
    expect(bucket).toBeLessThan(100);
    expect(cohortBucket('client-1')).toBe(bucket);
    expect(cohortBucket('client-2')).not.toBe(cohortBucket('client-3') + 1);
  });

  it('splits identities by the configured percentage', () => {
    const identities = Array.from({ length: 500 }, (_, i) => `client-${i}`);
    const enabled = identities.filter(
      (id) => resolveRollout(id, { killSwitch: false, percent: 25 }).enabled,
    );
    // 500 个样本的 25% 分桶：允许 ±8% 的抽样偏差
    expect(enabled.length).toBeGreaterThan(85);
    expect(enabled.length).toBeLessThan(210);
  });

  it('keeps a decision stable across repeated calls', () => {
    const options = { killSwitch: false, percent: 40 };
    const first = resolveRollout('client-stable', options);
    for (let i = 0; i < 5; i++) {
      expect(resolveRollout('client-stable', options)).toEqual(first);
    }
  });

  it('clamps out-of-range and non-numeric percentages', () => {
    expect(getRolloutOptions({ RTC_ROLLOUT_PERCENT: '150' }).percent).toBe(100);
    expect(getRolloutOptions({ RTC_ROLLOUT_PERCENT: '-20' }).percent).toBe(0);
    expect(getRolloutOptions({ RTC_ROLLOUT_PERCENT: 'abc' }).percent).toBe(100);
  });

  it('accepts common truthy spellings for the kill switch', () => {
    for (const value of ['1', 'true', 'YES']) {
      expect(getRolloutOptions({ RTC_KILL_SWITCH: value }).killSwitch).toBe(true);
    }
    expect(getRolloutOptions({ RTC_KILL_SWITCH: '0' }).killSwitch).toBe(false);
  });

  it('gates signaling by role:identity with the same rollout env', () => {
    expect(isRtcRolloutEnabled('client', 'c1', {})).toBe(true);
    expect(isRtcRolloutEnabled('client', 'c1', { RTC_KILL_SWITCH: '1' })).toBe(false);
    expect(isRtcRolloutEnabled('host', 'h1', { RTC_KILL_SWITCH: '1' })).toBe(false);
    expect(isRtcRolloutEnabled('client', 'c1', { RTC_ROLLOUT_PERCENT: '0' })).toBe(false);
    // 与 /network/ice-config 使用相同的身份前缀
    const env = { RTC_ROLLOUT_PERCENT: '50' };
    expect(isRtcRolloutEnabled('client', 'same-id', env))
      .toBe(resolveRollout('client:same-id', getRolloutOptions(env)).enabled);
  });
});
