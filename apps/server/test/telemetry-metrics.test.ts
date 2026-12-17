import { afterEach, describe, expect, it } from 'vitest';
import type { RtcStatsPayload } from '@remotebridge/shared';
import {
  findRecentTelemetry,
  getRtcMetrics,
  getRtcTelemetrySnapshot,
  isRtcTelemetryEnabled,
  recordRtcStats,
  resetRtcMetricsForTests,
} from '../src/rtc/metrics';

function sample(overrides: Partial<RtcStatsPayload> = {}): RtcStatsPayload {
  return {
    version: 1,
    path: 'direct',
    ...overrides,
  };
}

const originalFlag = process.env.RB_TELEMETRY_ENABLED;

afterEach(() => {
  resetRtcMetricsForTests();
  if (originalFlag === undefined) delete process.env.RB_TELEMETRY_ENABLED;
  else process.env.RB_TELEMETRY_ENABLED = originalFlag;
});

describe('server telemetry aggregation (Phase 1)', () => {
  it('aggregates telemetry metrics per path with average', () => {
    recordRtcStats('client', sample({ path: 'direct', handshakeMs: 100, iceMs: 40, ttfbMs: 30 }));
    recordRtcStats('host', sample({ path: 'direct', handshakeMs: 300, iceMs: 60, ttfbMs: 90 }));
    recordRtcStats('client', sample({ path: 'turn', ttfbMs: 200, throughputBps: 1000, resumeCount: 2 }));

    const snap = getRtcTelemetrySnapshot();
    expect(snap.enabled).toBe(true);
    expect(snap.byPath.direct.samples).toBe(2);
    expect(snap.byPath.direct.metrics.handshakeMs).toEqual({ count: 2, avg: 200 });
    expect(snap.byPath.direct.metrics.iceMs).toEqual({ count: 2, avg: 50 });
    expect(snap.byPath.direct.metrics.ttfbMs).toEqual({ count: 2, avg: 60 });
    expect(snap.byPath.turn.samples).toBe(1);
    expect(snap.byPath.turn.metrics.ttfbMs).toEqual({ count: 1, avg: 200 });
    expect(snap.byPath.turn.metrics.resumeCount).toEqual({ count: 1, avg: 2 });
    // 缺省字段不计入分母
    expect(snap.byPath.turn.metrics.handshakeMs).toBeUndefined();
  });

  it('keeps a bounded recent sample list searchable by transferId / connectionId', () => {
    recordRtcStats('client', sample({ path: 'direct', transferId: 't-1', connectionId: 'c-1', ttfbMs: 12, fallbackReason: 'ice timeout' }));
    recordRtcStats('host', sample({ path: 'failed', transferId: 't-2', connectionId: 'c-2', fallbackReason: 'dc closed' }));

    const byTransfer = findRecentTelemetry({ transferId: 't-1' });
    expect(byTransfer).toHaveLength(1);
    expect(byTransfer[0]).toMatchObject({
      role: 'client',
      path: 'direct',
      transferId: 't-1',
      connectionId: 'c-1',
      fallbackReason: 'ice timeout',
      metrics: { ttfbMs: 12 },
    });
    expect(findRecentTelemetry({ connectionId: 'c-2' })[0]).toMatchObject({ transferId: 't-2', path: 'failed' });
    expect(findRecentTelemetry({ transferId: 'missing' })).toEqual([]);
  });

  it('can be disabled with RB_TELEMETRY_ENABLED=0 without affecting path counters', () => {
    process.env.RB_TELEMETRY_ENABLED = '0';
    expect(isRtcTelemetryEnabled()).toBe(false);

    recordRtcStats('client', sample({ path: 'direct', handshakeMs: 100, ttfbMs: 50 }));

    const snap = getRtcTelemetrySnapshot();
    expect(snap.enabled).toBe(false);
    expect(snap.byPath.direct.samples).toBe(0);
    expect(findRecentTelemetry({})).toEqual([]);
    // 核心路径计数仍然工作
    expect(getRtcMetrics().connections.total).toBe(1);
  });

  it('ignores negative / non-finite metric values', () => {
    recordRtcStats('client', sample({
      path: 'direct',
      handshakeMs: -5,
      iceMs: Number.NaN,
      ttfbMs: Number.POSITIVE_INFINITY,
    }));
    const snap = getRtcTelemetrySnapshot();
    expect(snap.byPath.direct.metrics).toEqual({});
    expect(snap.byPath.direct.samples).toBe(1);
  });

  it('reset clears telemetry aggregates and recent samples', () => {
    recordRtcStats('client', sample({ path: 'turn', ttfbMs: 10, transferId: 't-9' }));
    resetRtcMetricsForTests();
    expect(getRtcTelemetrySnapshot().byPath.turn.samples).toBe(0);
    expect(findRecentTelemetry({ transferId: 't-9' })).toEqual([]);
  });
});
