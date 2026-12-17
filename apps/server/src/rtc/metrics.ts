/**
 * RTC 运营指标（进程内聚合）
 *
 * 只记录聚合数据：连接路径分布、TURN 使用率、失败率、字节量、RTT、回退原因。
 * 不记录文件名、路径、IP 或 SDP/candidate 内容。多实例部署前这些计数是
 * 单实例视角（M8 再迁移到共享指标后端）。
 */
import { isTelemetryEnabled, type RtcReportPath, type RtcStatsPayload } from '@remotebridge/shared';
import { logger } from '../utils/logger';

const PATHS: RtcReportPath[] = ['direct', 'turn', 'relay', 'failed'];
const MAX_REASON_KEYS = 20;
const MAX_REASON_LENGTH = 80;
const ALERT_COOLDOWN_MS = 60_000;
const MAX_RECENT_TELEMETRY = 50;

/** 阶段 1 遥测指标的逐路径聚合（只保留样本数与总和，取平均时再除）。 */
const TELEMETRY_METRICS = [
  'handshakeMs',
  'iceMs',
  'ttfbMs',
  'throughputBps',
  'bufferedBytes',
  'receiverWriteLatencyMs',
  'checkpointBytes',
  'resumeCount',
] as const;
type TelemetryMetricKey = (typeof TELEMETRY_METRICS)[number];

interface TelemetryAggregate {
  samples: number;
  sums: Record<TelemetryMetricKey, number>;
  counts: Record<TelemetryMetricKey, number>;
}

/** 最近样本（有界），用于按 transferId/connectionId 回溯一次失败任务。 */
export interface RecentTelemetrySample {
  at: number;
  role: 'host' | 'client';
  path: RtcReportPath;
  connectionId?: string;
  transferId?: string;
  attemptId?: string;
  peerGeneration?: number;
  fallbackReason?: string;
  metrics: Partial<Record<TelemetryMetricKey, number>>;
}

function emptyTelemetryAggregate(): TelemetryAggregate {
  const sums = {} as Record<TelemetryMetricKey, number>;
  const counts = {} as Record<TelemetryMetricKey, number>;
  for (const key of TELEMETRY_METRICS) {
    sums[key] = 0;
    counts[key] = 0;
  }
  return { samples: 0, sums, counts };
}

function emptyTelemetryAggregates(): Record<RtcReportPath, TelemetryAggregate> {
  return {
    direct: emptyTelemetryAggregate(),
    turn: emptyTelemetryAggregate(),
    relay: emptyTelemetryAggregate(),
    failed: emptyTelemetryAggregate(),
  };
}

let telemetryAggregates = emptyTelemetryAggregates();
const recentTelemetry: RecentTelemetrySample[] = [];

/** 阶段 1 遥测是否启用（RB_TELEMETRY_ENABLED=0 关闭；否则总开关只在聚合层，不影响主流程）。 */
export function isRtcTelemetryEnabled(): boolean {
  return isTelemetryEnabled(process.env.RB_TELEMETRY_ENABLED);
}

interface PathAggregate {
  count: number;
  bytesSent: number;
  bytesReceived: number;
  durationMs: number;
  rttSamples: number;
  rttMsSum: number;
}

function emptyPathAggregates(): Record<RtcReportPath, PathAggregate> {
  return {
    direct: { count: 0, bytesSent: 0, bytesReceived: 0, durationMs: 0, rttSamples: 0, rttMsSum: 0 },
    turn: { count: 0, bytesSent: 0, bytesReceived: 0, durationMs: 0, rttSamples: 0, rttMsSum: 0 },
    relay: { count: 0, bytesSent: 0, bytesReceived: 0, durationMs: 0, rttSamples: 0, rttMsSum: 0 },
    failed: { count: 0, bytesSent: 0, bytesReceived: 0, durationMs: 0, rttSamples: 0, rttMsSum: 0 },
  };
}

let signalingForwarded = 0;
let signalingRejected = 0;
const signalingErrorCodes = new Map<string, number>();

let iceConfigRequests = 0;
let iceConfigIssued = 0;
let iceConfigTurnIssued = 0;
let iceConfigUnavailable = 0;
let iceConfigRateLimited = 0;

let turnCredentialsIssued = 0;
let turnDeniedIdentity = 0;
let turnDeniedGlobal = 0;
let turnBytesToday = 0;
let turnDayKey = dayKey(Date.now());
let turnBudgetAlerted = false;

let connections = emptyPathAggregates();
const fallbackReasons = new Map<string, number>();
let lastFailureAlertAt = 0;

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function recordSignaling(result: 'forwarded' | 'rejected', code?: string): void {
  if (result === 'forwarded') {
    signalingForwarded += 1;
    return;
  }
  signalingRejected += 1;
  if (code) {
    const key = code.slice(0, MAX_REASON_LENGTH);
    signalingErrorCodes.set(key, (signalingErrorCodes.get(key) ?? 0) + 1);
  }
}

export function recordIceConfig(
  result: 'issued' | 'turn_issued' | 'unavailable' | 'rate_limited',
): void {
  iceConfigRequests += 1;
  if (result === 'issued') iceConfigIssued += 1;
  else if (result === 'turn_issued') {
    iceConfigIssued += 1;
    iceConfigTurnIssued += 1;
  } else if (result === 'unavailable') iceConfigUnavailable += 1;
  else iceConfigRateLimited += 1;
}

export function recordTurnCredential(
  result: 'issued' | 'denied_identity' | 'denied_global',
): void {
  if (result === 'issued') turnCredentialsIssued += 1;
  else if (result === 'denied_identity') turnDeniedIdentity += 1;
  else turnDeniedGlobal += 1;
}

/**
 * 记录一次端侧连接路径上报。role 由连接元数据提供，不信任 payload 自报。
 */
export function recordRtcStats(
  role: 'host' | 'client',
  report: RtcStatsPayload,
  now = Date.now(),
): void {
  const bucket = connections[report.path];
  bucket.count += 1;
  bucket.bytesSent += report.bytesSent ?? 0;
  bucket.bytesReceived += report.bytesReceived ?? 0;
  bucket.durationMs += report.durationMs ?? 0;
  if (report.rttMs !== undefined) {
    bucket.rttSamples += 1;
    bucket.rttMsSum += report.rttMs;
  }

  if (report.path === 'turn') {
    const today = dayKey(now);
    if (today !== turnDayKey) {
      turnDayKey = today;
      turnBytesToday = 0;
      turnBudgetAlerted = false;
    }
    turnBytesToday += (report.bytesSent ?? 0) + (report.bytesReceived ?? 0);
  }

  if (isRtcTelemetryEnabled()) {
    const agg = telemetryAggregates[report.path];
    agg.samples += 1;
    const sampleMetrics: Partial<Record<TelemetryMetricKey, number>> = {};
    for (const key of TELEMETRY_METRICS) {
      const value = report[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        agg.sums[key] += value;
        agg.counts[key] += 1;
        sampleMetrics[key] = value;
      }
    }
    recentTelemetry.push({
      at: now,
      role,
      path: report.path,
      ...(report.connectionId ? { connectionId: report.connectionId } : {}),
      ...(report.transferId ? { transferId: report.transferId } : {}),
      ...(report.attemptId ? { attemptId: report.attemptId } : {}),
      ...(report.peerGeneration !== undefined ? { peerGeneration: report.peerGeneration } : {}),
      ...(report.fallbackReason ? { fallbackReason: report.fallbackReason } : {}),
      metrics: sampleMetrics,
    });
    if (recentTelemetry.length > MAX_RECENT_TELEMETRY) recentTelemetry.shift();
  }

  if (report.fallbackReason) {
    const key = report.fallbackReason.trim().slice(0, MAX_REASON_LENGTH) || 'unknown';
    fallbackReasons.set(key, (fallbackReasons.get(key) ?? 0) + 1);
    if (fallbackReasons.size > MAX_REASON_KEYS) {
      const oldest = fallbackReasons.keys().next().value;
      if (oldest) fallbackReasons.delete(oldest);
    }
  }

  maybeAlert(role, now);
}

function maybeAlert(role: 'host' | 'client', now: number): void {
  const total = PATHS.reduce((sum, path) => sum + connections[path].count, 0);
  const failed = connections.failed.count;
  const minSamples = positiveNumber(process.env.RTC_FAILURE_ALERT_MIN_SAMPLES, 20);
  const thresholdPct = positiveNumber(process.env.RTC_FAILURE_ALERT_PCT, 50);

  if (
    total >= minSamples &&
    thresholdPct > 0 &&
    failed / total * 100 >= thresholdPct &&
    now - lastFailureAlertAt >= ALERT_COOLDOWN_MS
  ) {
    lastFailureAlertAt = now;
    logger.warn({
      role,
      total,
      failed,
      failurePct: Math.round((failed / total) * 100),
    }, 'RTC 连接失败率超过阈值');
  }

  const budget = positiveNumber(process.env.RTC_TURN_DAILY_BYTES_ALERT, 0);
  if (budget > 0 && turnBytesToday >= budget && !turnBudgetAlerted) {
    turnBudgetAlerted = true;
    logger.warn({
      turnBytesToday,
      budget,
    }, 'TURN 日流量超过预算阈值');
  }
}

export interface RtcMetricsSnapshot {
  signaling: {
    forwarded: number;
    rejected: number;
    errorCodes: Record<string, number>;
  };
  iceConfig: {
    requests: number;
    issued: number;
    turnIssued: number;
    unavailable: number;
    rateLimited: number;
  };
  turn: {
    credentialsIssued: number;
    deniedIdentity: number;
    deniedGlobal: number;
    bytesToday: number;
    day: string;
  };
  connections: {
    total: number;
    byPath: Record<RtcReportPath, {
      count: number;
      bytesSent: number;
      bytesReceived: number;
      avgRttMs: number | null;
      avgDurationMs: number | null;
    }>;
    directSharePct: number;
    turnSharePct: number;
    relaySharePct: number;
    failurePct: number;
    fallbackReasons: Record<string, number>;
  };
}

/** 按 transferId / connectionId 找最近的遥测样本（回溯一次失败任务的控制链与数据链）。 */
export function findRecentTelemetry(filter: { transferId?: string; connectionId?: string }): RecentTelemetrySample[] {
  return recentTelemetry.filter((sample) => (
    (filter.transferId === undefined || sample.transferId === filter.transferId)
    && (filter.connectionId === undefined || sample.connectionId === filter.connectionId)
  ));
}

export interface RtcTelemetrySnapshot {
  enabled: boolean;
  byPath: Record<RtcReportPath, {
    samples: number;
    metrics: Partial<Record<TelemetryMetricKey, { count: number; avg: number }>>;
  }>;
}

export function getRtcTelemetrySnapshot(): RtcTelemetrySnapshot {
  const byPath = Object.fromEntries(PATHS.map((path) => {
    const agg = telemetryAggregates[path];
    const metrics: Partial<Record<TelemetryMetricKey, { count: number; avg: number }>> = {};
    for (const key of TELEMETRY_METRICS) {
      if (agg.counts[key] > 0) {
        metrics[key] = {
          count: agg.counts[key],
          avg: Math.round(agg.sums[key] / agg.counts[key]),
        };
      }
    }
    return [path, { samples: agg.samples, metrics }];
  })) as RtcTelemetrySnapshot['byPath'];
  return { enabled: isRtcTelemetryEnabled(), byPath };
}

export function getRtcMetrics(): RtcMetricsSnapshot {
  const total = PATHS.reduce((sum, path) => sum + connections[path].count, 0);
  const pct = (count: number): number => (total > 0 ? Math.round((count / total) * 1000) / 10 : 0);
  const byPath = Object.fromEntries(PATHS.map((path) => {
    const bucket = connections[path];
    return [path, {
      count: bucket.count,
      bytesSent: bucket.bytesSent,
      bytesReceived: bucket.bytesReceived,
      avgRttMs: bucket.rttSamples > 0 ? Math.round(bucket.rttMsSum / bucket.rttSamples) : null,
      avgDurationMs: bucket.count > 0 ? Math.round(bucket.durationMs / bucket.count) : null,
    }];
  })) as RtcMetricsSnapshot['connections']['byPath'];

  return {
    signaling: {
      forwarded: signalingForwarded,
      rejected: signalingRejected,
      errorCodes: Object.fromEntries(signalingErrorCodes),
    },
    iceConfig: {
      requests: iceConfigRequests,
      issued: iceConfigIssued,
      turnIssued: iceConfigTurnIssued,
      unavailable: iceConfigUnavailable,
      rateLimited: iceConfigRateLimited,
    },
    turn: {
      credentialsIssued: turnCredentialsIssued,
      deniedIdentity: turnDeniedIdentity,
      deniedGlobal: turnDeniedGlobal,
      bytesToday: turnBytesToday,
      day: turnDayKey,
    },
    connections: {
      total,
      byPath,
      directSharePct: pct(connections.direct.count),
      turnSharePct: pct(connections.turn.count),
      relaySharePct: pct(connections.relay.count),
      failurePct: pct(connections.failed.count),
      fallbackReasons: Object.fromEntries(fallbackReasons),
    },
  };
}

/** /health 用的精简视图。 */
export function getRtcHealthSummary(): {
  connections: number;
  paths: Record<RtcReportPath, number>;
  failurePct: number;
  turnCredentialsIssued: number;
  turnBytesToday: number;
} {
  const snapshot = getRtcMetrics();
  return {
    connections: snapshot.connections.total,
    paths: {
      direct: snapshot.connections.byPath.direct.count,
      turn: snapshot.connections.byPath.turn.count,
      relay: snapshot.connections.byPath.relay.count,
      failed: snapshot.connections.byPath.failed.count,
    },
    failurePct: snapshot.connections.failurePct,
    turnCredentialsIssued: snapshot.turn.credentialsIssued,
    turnBytesToday: snapshot.turn.bytesToday,
  };
}

/** Test-only: reset all counters. */
export function resetRtcMetricsForTests(): void {
  signalingForwarded = 0;
  signalingRejected = 0;
  signalingErrorCodes.clear();
  iceConfigRequests = 0;
  iceConfigIssued = 0;
  iceConfigTurnIssued = 0;
  iceConfigUnavailable = 0;
  iceConfigRateLimited = 0;
  turnCredentialsIssued = 0;
  turnDeniedIdentity = 0;
  turnDeniedGlobal = 0;
  turnBytesToday = 0;
  turnDayKey = dayKey(Date.now());
  turnBudgetAlerted = false;
  connections = emptyPathAggregates();
  telemetryAggregates = emptyTelemetryAggregates();
  recentTelemetry.length = 0;
  fallbackReasons.clear();
  lastFailureAlertAt = 0;
}
