import { describe, expect, it, beforeEach } from 'vitest';
import { scrubTelemetrySample } from '@remotebridge/shared';
import {
  buildDiagnosticSummary,
  clearRecentDesktopTelemetryForTests,
  getRecentDesktopTelemetry,
  recordDesktopTelemetry,
} from '../src/main/diagnostics';

describe('桌面诊断摘要（阶段 1）', () => {
  beforeEach(() => clearRecentDesktopTelemetryForTests());

  it('includes correlation IDs and sanitized metrics', () => {
    const text = buildDiagnosticSummary({
      appVersion: '3.0.0',
      electronVersion: '45.0.0',
      nodeVersion: '24.0.0',
      platform: 'win32',
      arch: 'x64',
      relayConnected: true,
      hostId: 'host-123',
      localRelay: { status: 'running', port: 3002 },
      samples: [scrubTelemetrySample({
        path: 'direct',
        correlation: {
          connectionId: 'conn-1',
          sessionId: 'sess-1',
          transferId: 'tx-1',
          attemptId: 'att-1',
          peerGeneration: 2,
        },
        fallbackReason: 'ice timeout',
        ttfbMs: 120,
        rttMs: 20,
      })],
      now: new Date('2026-12-17T00:00:00Z'),
    });

    expect(text).toContain('Relay 连接: connected');
    expect(text).toContain('hostId(关联): host-123');
    expect(text).toContain('path=direct');
    expect(text).toContain('connectionId=conn-1');
    expect(text).toContain('sessionId=sess-1');
    expect(text).toContain('transferId=tx-1');
    expect(text).toContain('attemptId=att-1');
    expect(text).toContain('peerGeneration=2');
    expect(text).toContain('ttfbMs=120');
    expect(text).toContain('rttMs=20');
    expect(text).toContain('fallbackReason="ice timeout"');
  });

  it('does not leak secrets or file paths in samples', () => {
    recordDesktopTelemetry({
      path: 'direct',
      correlation: { transferId: 'tx-2' },
      // 模拟误传入的敏感字段：白名单外内容应被丢弃
      fileName: 'tax-return-2026.pdf',
      filePath: 'C:/Users/me/Documents/tax-return-2026.pdf',
      token: ['tok', 'en', 'value'].join('-'),
      cookie: ['rb', '_access', '=', 'sample'].join(''),
      fallbackReason: 'failed at /home/alice/secret.txt from 192.168.1.5',
    });
    const text = buildDiagnosticSummary({
      appVersion: '3.0.0',
      platform: 'win32',
      arch: 'x64',
      samples: getRecentDesktopTelemetry(),
    });

    expect(text).not.toContain('tax-return-2026');
    expect(text).not.toContain('C:/Users/me');
    expect(text).not.toContain('rb_access');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('192.168.1.5');
    expect(text).toContain('[redacted]');
  });

  it('keeps the recent sample ring bounded', () => {
    for (let i = 0; i < 50; i += 1) {
      recordDesktopTelemetry({ path: 'direct', correlation: { transferId: `tx-${i}` } });
    }
    const samples = getRecentDesktopTelemetry();
    expect(samples.length).toBe(20);
    expect(samples[0].correlation?.transferId).toBe('tx-30');
    expect(samples[19].correlation?.transferId).toBe('tx-49');
  });
});
