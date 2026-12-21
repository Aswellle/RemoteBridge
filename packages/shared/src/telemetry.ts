/**
 * 传输遥测统一契约（阶段 1）。
 *
 * 目标：为 connection / peer / transfer / message 提供一套脱敏、可关联、
 * 可关闭的采样结构，供 Web、Desktop Host 与 Server 共同使用。
 *
 * 硬性约束（与隐私规格一致）：
 * - 只允许白名单字段；任何文件路径、文件名、内容、token、Cookie、长期密钥
 *   或原始 candidate IP 都不得出现在样本中。
 * - 自由文本（fallbackReason）必须经过 `sanitizeTelemetryText` 脱敏：
 *   路径、类 IP、token 形态的内容一律替换为 `[redacted]`。
 * - 所有数值字段限制为非负有限数并截断到上限。
 *
 * 本模块只做纯数据与校验，不发起网络请求。
 */

export const TELEMETRY_SCHEMA_VERSION = 1;

/** 统一路径分类：直连 / TURN / 独立数据中继 / 兼容期 WSS 中继 */
export type TelemetryPath = 'direct' | 'turn' | 'data-relay' | 'legacy-ws';

/** 关联 ID：从一次失败任务可以回溯到连接、会话与尝试。 */
export interface TelemetryCorrelation {
  connectionId?: string;
  sessionId?: string;
  transferId?: string;
  attemptId?: string;
  peerGeneration?: number;
}

/** 允许的数值指标字段（全部可选，缺失时不补默认值）。 */
export interface TelemetryMetrics {
  /** 从发起连接到连接可用的耗时（ms） */
  handshakeMs?: number;
  /** ICE / Peer 建立耗时（ms） */
  iceMs?: number;
  /** 首字节时间（ms） */
  ttfbMs?: number;
  /** 观测吞吐（bytes/s） */
  throughputBps?: number;
  /** 往返时延（ms） */
  rttMs?: number;
  /** 观测到的最大发送缓冲（bytes） */
  bufferedBytes?: number;
  /** 接收端写盘延迟（ms） */
  receiverWriteLatencyMs?: number;
  /** 最近一次确认的持久化偏移（bytes） */
  checkpointBytes?: number;
  /** 续传次数 */
  resumeCount?: number;
}

/** 一条脱敏后的传输遥测样本。 */
export interface TelemetrySample extends TelemetryMetrics {
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  path?: TelemetryPath;
  correlation?: TelemetryCorrelation;
  /** 已脱敏的短文本原因（不得包含路径/IP/token） */
  fallbackReason?: string;
}

export const TELEMETRY_PATH_VALUES: readonly TelemetryPath[] = [
  'direct',
  'turn',
  'data-relay',
  'legacy-ws',
] as const;

export const TELEMETRY_CORRELATION_KEYS = [
  'connectionId',
  'sessionId',
  'transferId',
  'attemptId',
  'peerGeneration',
] as const;

export const TELEMETRY_METRIC_KEYS = [
  'handshakeMs',
  'iceMs',
  'ttfbMs',
  'throughputBps',
  'rttMs',
  'bufferedBytes',
  'receiverWriteLatencyMs',
  'checkpointBytes',
  'resumeCount',
] as const;

const MAX_ID_LENGTH = 128;
const MAX_REASON_LENGTH = 64;
const MAX_METRIC = 7 * 24 * 60 * 60 * 1000; // 一周毫秒 / 也覆盖吞吐上限

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) return undefined;
  // ID 只允许安全字符；出现路径分隔符/空白/引号等一律丢弃
  if (!/^[A-Za-z0-9._:@-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeMetric(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.floor(value), MAX_METRIC);
}

const REDACTED = '[redacted]';

/**
 * 自由文本脱敏：去掉控制字符、截断长度，并把看起来像路径、IP、token、
 * Cookie、secret 的片段替换为 `[redacted]`。
 *
 * 该函数只做保守替换（宁可多脱敏），不尝试保留原文。
 */
export function sanitizeTelemetryText(raw: unknown, maxLength = MAX_REASON_LENGTH): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  let text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!text) return undefined;
  // 路径（Windows 盘符/POSIX 绝对路径/含分隔符的片段）
  text = text.replace(/[A-Za-z]:[\\/][^\s"'<>|]*/g, REDACTED);
  text = text.replace(/(?:^|\s)\/[^\s"'<>|]+/g, (m) => (m.startsWith(' ') ? ' ' : '') + REDACTED);
  text = text.replace(/\\\\[^\s"'<>|]+/g, REDACTED);
  // token / cookie / Bearer / secret 形态
  text = text.replace(/\b(?:bearer|token|cookie|secret|authorization)\s*[:=]?\s*\S+/gi, REDACTED);
  text = text.replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED); // JWT
  text = text.replace(/\b[A-Fa-f0-9]{32,}\b/g, REDACTED); // hex token/哈希
  text = text.replace(/\b(?:[A-Za-z0-9+/]{40,}={0,2})\b/g, REDACTED); // 长 base64
  // IPv4 / 带方括号的 IPv6 / 形如 candidate 的片段
  text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, REDACTED);
  text = text.replace(/\[[0-9A-Fa-f:]{2,}\](?::\d+)?/g, REDACTED);
  text = text.replace(/\bcandidate:[^\s]*/gi, REDACTED);
  if (text.length > maxLength) text = text.slice(0, maxLength);
  return text;
}

/**
 * 组装一条上报样本的关联字段。
 *
 * 两端都在上报 `RTC_STATS` 与本地遥测样本，关联字段的拼法必须一致，
 * 否则同一个 ID 在一侧叫 `connectionId`、在另一侧被丢掉，回溯就断了。
 * 空值一律不写入：可选字段带 `undefined` 会干扰按字段做等值筛选的查询。
 */
export function buildTelemetryCorrelation(input: {
  connectionId?: string | null;
  sessionId?: string | null;
  transferId?: string | null;
  attemptId?: string | null;
  peerGeneration?: number | null;
}): TelemetryCorrelation {
  const out: TelemetryCorrelation = {};
  const connectionId = sanitizeId(input.connectionId);
  if (connectionId) out.connectionId = connectionId;
  const sessionId = sanitizeId(input.sessionId);
  if (sessionId) out.sessionId = sessionId;
  const transferId = sanitizeId(input.transferId);
  if (transferId) out.transferId = transferId;
  const attemptId = sanitizeId(input.attemptId);
  if (attemptId) out.attemptId = attemptId;
  const peerGeneration = sanitizeMetric(input.peerGeneration);
  if (peerGeneration !== undefined) out.peerGeneration = peerGeneration;
  return out;
}

/**
 * 把任意输入规整成一条可安全存储/上报的遥测样本。
 * 非白名单字段会被丢弃；非法值被忽略而不是抛错（遥测不得影响主流程）。
 */
export function scrubTelemetrySample(input: unknown): TelemetrySample {
  const out: TelemetrySample = { schemaVersion: TELEMETRY_SCHEMA_VERSION };
  if (!isPlainRecord(input)) return out;

  if (typeof input.path === 'string' && (TELEMETRY_PATH_VALUES as readonly string[]).includes(input.path)) {
    out.path = input.path as TelemetryPath;
  }

  if (isPlainRecord(input.correlation)) {
    // 与上报侧的组装共用一套规则：两侧对 ID 的接受/丢弃必须一致，
    // 否则一个 ID 在发送时还在、落到样本里却没了。
    const c = buildTelemetryCorrelation({
      connectionId: input.correlation.connectionId as string | undefined,
      sessionId: input.correlation.sessionId as string | undefined,
      transferId: input.correlation.transferId as string | undefined,
      attemptId: input.correlation.attemptId as string | undefined,
      peerGeneration: input.correlation.peerGeneration as number | undefined,
    });
    if (Object.keys(c).length > 0) out.correlation = c;
  }

  for (const key of TELEMETRY_METRIC_KEYS) {
    const value = sanitizeMetric(input[key]);
    if (value !== undefined) {
      (out as unknown as Record<string, number>)[key] = value;
    }
  }

  const reason = sanitizeTelemetryText(input.fallbackReason);
  if (reason) out.fallbackReason = reason;

  return out;
}

/**
 * 采样限频器：同一 key 在 `minIntervalMs` 内最多采样一次，并限制总样本数。
 * 用于避免高频进度事件灌满遥测。无状态化使用，失败不影响调用方。
 */
export class TelemetrySampler {
  private readonly lastAt = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly options: { minIntervalMs?: number; maxSamples?: number; now?: () => number } = {},
  ) {}

  /** 返回本次是否应该采样；超限时返回 false。 */
  shouldSample(key: string): boolean {
    const now = (this.options.now ?? Date.now)();
    const minInterval = this.options.minIntervalMs ?? 1000;
    const maxSamples = this.options.maxSamples ?? Number.POSITIVE_INFINITY;
    if (this.total >= maxSamples) return false;
    const last = this.lastAt.get(key);
    if (last !== undefined && now - last < minInterval) return false;
    this.lastAt.set(key, now);
    this.total += 1;
    return true;
  }

  get sampleCount(): number {
    return this.total;
  }

  reset(): void {
    this.lastAt.clear();
    this.total = 0;
  }
}

/** 遥测开关：`RB_TELEMETRY_ENABLED=0` / `NEXT_PUBLIC_TELEMETRY_ENABLED=false` 关闭。 */
export function isTelemetryEnabled(flag: string | undefined, defaultEnabled = true): boolean {
  if (flag === undefined || flag === '') return defaultEnabled;
  return !['0', 'false', 'off', 'no'].includes(String(flag).trim().toLowerCase());
}
