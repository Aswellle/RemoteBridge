/**
 * 桌面端“复制诊断”能力（阶段 1）。
 *
 * 输出一段人类可读的摘要：应用/系统版本、连接状态、Host 关联 ID、本地 Relay
 * 状态，以及最近若干条脱敏后的遥测样本（含 connectionId / transferId /
 * attemptId / peerGeneration 等关联 ID）。
 *
 * 约束：
 * - 只使用 shared 的 `sanitizeTelemetryText` / `scrubTelemetrySample` 生成输出；
 * - 不输出 token、Cookie、长期密钥、文件路径、文件名、SDP 或原始 candidate；
 * - 任何字段读取失败都降级为空值，不影响主流程。
 */
import { sanitizeTelemetryText, scrubTelemetrySample, type TelemetrySample } from '@remotebridge/shared';

const MAX_RECENT_SAMPLES = 20;
const recentSamples: TelemetrySample[] = [];

/** 记录一条桌面侧遥测样本（内部会再经 scrubTelemetrySample 白名单过滤）。 */
export function recordDesktopTelemetry(sample: unknown): void {
  try {
    recentSamples.push(scrubTelemetrySample(sample));
    if (recentSamples.length > MAX_RECENT_SAMPLES) recentSamples.shift();
  } catch {
    // 遥测失败不得影响主流程
  }
}

export function getRecentDesktopTelemetry(): TelemetrySample[] {
  return recentSamples.slice();
}

export function clearRecentDesktopTelemetryForTests(): void {
  recentSamples.length = 0;
}

export interface DiagnosticSummaryInput {
  appVersion: string;
  electronVersion?: string;
  nodeVersion?: string;
  platform: string;
  arch: string;
  relayConnected?: boolean;
  hostId?: string;
  localRelay?: { status: string; port: number };
  samples?: TelemetrySample[];
  /** 可选：调用方生成时间，测试固定用 */
  now?: Date;
}

function fmtSample(sample: TelemetrySample, index: number): string {
  const parts: string[] = [];
  if (sample.path) parts.push(`path=${sample.path}`);
  const c = sample.correlation;
  if (c?.connectionId) parts.push(`connectionId=${c.connectionId}`);
  if (c?.sessionId) parts.push(`sessionId=${c.sessionId}`);
  if (c?.transferId) parts.push(`transferId=${c.transferId}`);
  if (c?.attemptId) parts.push(`attemptId=${c.attemptId}`);
  if (c?.peerGeneration !== undefined) parts.push(`peerGeneration=${c.peerGeneration}`);
  if (sample.fallbackReason) parts.push(`fallbackReason="${sanitizeTelemetryText(sample.fallbackReason) ?? ''}"`);
  const metrics: string[] = [];
  for (const key of [
    'handshakeMs',
    'iceMs',
    'ttfbMs',
    'throughputBps',
    'rttMs',
    'bufferedBytes',
    'receiverWriteLatencyMs',
    'checkpointBytes',
    'resumeCount',
  ] as const) {
    const value = sample[key];
    if (typeof value === 'number') metrics.push(`${key}=${value}`);
  }
  return `  #${index + 1} ${parts.join(' ')}${metrics.length > 0 ? ' | ' + metrics.join(' ') : ''}`;
}

/** 构造诊断摘要文本（纯函数，便于单测）。 */
export function buildDiagnosticSummary(input: DiagnosticSummaryInput): string {
  const now = input.now ?? new Date();
  const lines: string[] = [];
  lines.push('RemoteBridge 诊断摘要');
  lines.push(`生成时间: ${now.toISOString()}`);
  lines.push(`应用版本: ${sanitizeTelemetryText(input.appVersion) ?? ''}`);
  lines.push(
    `运行时: electron=${sanitizeTelemetryText(input.electronVersion) ?? '-'} node=${sanitizeTelemetryText(input.nodeVersion) ?? '-'}`,
  );
  lines.push(`平台: ${sanitizeTelemetryText(input.platform) ?? ''} ${sanitizeTelemetryText(input.arch) ?? ''}`);
  lines.push(`Relay 连接: ${input.relayConnected ? 'connected' : 'disconnected'}`);
  if (input.hostId) lines.push(`hostId(关联): ${sanitizeTelemetryText(input.hostId) ?? ''}`);
  if (input.localRelay) {
    lines.push(`本地 Relay: ${sanitizeTelemetryText(input.localRelay.status) ?? '-'} (port ${input.localRelay.port})`);
  }
  const samples = input.samples ?? [];
  lines.push(`最近遥测样本 (${samples.length}):`);
  if (samples.length === 0) {
    lines.push('  （无）');
  } else {
    samples.forEach((sample, index) => lines.push(fmtSample(sample, index)));
  }
  return lines.join('\n');
}
