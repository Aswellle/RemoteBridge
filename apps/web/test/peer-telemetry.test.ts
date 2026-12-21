import { afterEach, describe, expect, it } from 'vitest';
import { resetWebPeerSessionForTests, startWebPeerSession } from '@/lib/peer/session';
import type { RtcStatsPayload } from '@remotebridge/shared';

/**
 * Peer 遥测样本的关联字段。
 *
 * 运维排查一次失败时，需要从样本回溯到「哪次 WS 连接、哪一代 Peer」。
 * 这两项只有端侧知道（`sessionId` 由 Relay 按连接元数据覆盖），
 * 缺了它们样本只能按时间猜。
 */

type Stats = Omit<RtcStatsPayload, 'version' | 'role'>;
type ReportFn = (payload: Stats) => void;

afterEach(() => {
  resetWebPeerSessionForTests();
});

/**
 * 直接调用会话的私有上报方法：真实的 `reportDiagnostics` 要等
 * RTCPeerConnection 就绪，这里只验证关联字段与去重的组装逻辑，
 * 两条路径共用同一个 `reportStats`。
 */
function createSession(options: { connectionId?: string } = {}) {
  const stats: Stats[] = [];
  const session = startWebPeerSession({
    sessionId: 'session-1',
    clientId: 'client-1',
    ...options,
    sendSignal: () => {},
    sendControl: () => true,
    onError: () => {},
    reportStats: (payload) => stats.push(payload),
  });
  const report = (session as unknown as { reportStats: ReportFn }).reportStats.bind(session);
  return { stats, report };
}

describe('web peer telemetry correlation', () => {
  it('attaches connectionId and sessionId to every sample', () => {
    const { stats, report } = createSession({ connectionId: 'conn-42' });

    report({ path: 'failed', fallbackReason: 'test' });

    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      connectionId: 'conn-42',
      sessionId: 'session-1',
      path: 'failed',
      fallbackReason: 'test',
    });
  });

  it('keeps peer generation 0 instead of treating it as missing', () => {
    const { stats, report } = createSession({ connectionId: 'conn-42' });

    // 新建会话就是第 0 代：用真值判断会把它丢掉，样本便无法回溯到首代连接
    report({ path: 'direct' });

    expect(stats[0].peerGeneration).toBe(0);
  });

  it('omits connectionId when the caller did not supply one', () => {
    const { stats, report } = createSession();

    report({ path: 'direct' });

    expect(stats[0].connectionId).toBeUndefined();
    expect(stats[0].sessionId).toBe('session-1');
  });

  it('deduplicates identical samples on the same connection', () => {
    const { stats, report } = createSession({ connectionId: 'conn-a' });

    report({ path: 'direct' });
    report({ path: 'direct' });

    expect(stats).toHaveLength(1);
  });

  it('reports again when the sample differs', () => {
    const { stats, report } = createSession({ connectionId: 'conn-a' });

    report({ path: 'direct' });
    report({ path: 'turn' });

    expect(stats.map((s) => s.path)).toEqual(['direct', 'turn']);
  });
});
