/**
 * 运维概览聚合（M8）
 *
 * 合并连接、会话、传输与 RTC 指标，供 Host 认证的 `/api/v1/metrics/overview`
 * 与运营看板使用。只返回计数与聚合值，不包含文件名、路径、IP、SDP 或 candidate。
 * 多实例部署时连接/传输/RTC 指标仍是本实例视角（共享指标后端见后续工作）。
 */
import { and, count, gt, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { sessions } from '../db/schema';
import { forEachClient, forEachHost } from '../ws/connection-registry';
import { transferRegistry } from '../ws/transfer-registry';
import { getRtcMetrics, getRtcTelemetrySnapshot, type RtcMetricsSnapshot, type RtcTelemetrySnapshot } from '../rtc/metrics';
import { CONNECTION_LIMITS } from '../ws/connection-limits';
import { WS_MESSAGE_BURST, WS_MESSAGE_RATE_PER_MIN } from '../ws/message-rate-limit';
import { getTurnQuotaLimits } from '../rtc/credential-quota';
import { SESSION_LIMITS } from '../config/session-limits';
import { INSTANCE_ID } from '../instance';

export interface MetricsOverviewLimits {
  maxConnectionsPerIp: number;
  maxConnectionsTotal: number;
  maxClientsPerHost: number;
  maxActiveSessionsPerHost: number;
  maxActiveSessionsPerClient: number;
  wsMessageRatePerMin: number;
  wsMessageBurst: number;
  turnCredentialMaxPerHour: number;
  turnCredentialGlobalMaxPerMinute: number;
}

export interface MetricsOverview {
  timestamp: number;
  instanceId: string;
  connections: {
    hostsOnline: number;
    clientsOnline: number;
  };
  sessions: {
    /** 未吊销且未过期的会话数；数据库不可用时为 null */
    active: number | null;
  };
  transfers: {
    active: number;
  };
  rtc: RtcMetricsSnapshot;
  /** 阶段 1：遥测聚合（逐路径、样本数、均值）。 */
  telemetry: RtcTelemetrySnapshot;
  limits: MetricsOverviewLimits;
}

export interface MetricsOverviewDeps {
  countActiveSessions?: () => Promise<number | null>;
  now?: () => number;
}

async function defaultCountActiveSessions(): Promise<number | null> {
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = await db.select({ value: count() })
      .from(sessions)
      .where(and(isNull(sessions.revokedAt), gt(sessions.expiresAt, nowSec)));
    return Number(rows[0]?.value ?? 0);
  } catch {
    return null;
  }
}

export async function buildMetricsOverview(
  deps: MetricsOverviewDeps = {},
): Promise<MetricsOverview> {
  let hostsOnline = 0;
  forEachHost(() => {
    hostsOnline += 1;
  });
  let clientsOnline = 0;
  forEachClient(() => {
    clientsOnline += 1;
  });
  const countActiveSessions = deps.countActiveSessions ?? defaultCountActiveSessions;
  const activeSessions = await countActiveSessions();
  const turnQuota = getTurnQuotaLimits();
  const now = deps.now ?? Date.now;

  return {
    timestamp: now(),
    instanceId: INSTANCE_ID,
    connections: { hostsOnline, clientsOnline },
    sessions: { active: activeSessions },
    transfers: { active: transferRegistry.activeCount() },
    rtc: getRtcMetrics(),
    telemetry: getRtcTelemetrySnapshot(),
    limits: {
      maxConnectionsPerIp: CONNECTION_LIMITS.maxPerIp,
      maxConnectionsTotal: CONNECTION_LIMITS.maxTotal,
      maxClientsPerHost: CONNECTION_LIMITS.maxClientsPerHost,
      maxActiveSessionsPerHost: SESSION_LIMITS.maxActivePerHost,
      maxActiveSessionsPerClient: SESSION_LIMITS.maxActivePerClient,
      wsMessageRatePerMin: WS_MESSAGE_RATE_PER_MIN,
      wsMessageBurst: WS_MESSAGE_BURST,
      turnCredentialMaxPerHour: turnQuota.maxPerIdentityPerHour,
      turnCredentialGlobalMaxPerMinute: turnQuota.maxGlobalPerMinute,
    },
  };
}
