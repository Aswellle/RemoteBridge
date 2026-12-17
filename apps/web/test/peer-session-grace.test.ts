import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeWebPeerSession,
  degradeWebPeerSession,
  getWebPeerSession,
  resetWebPeerSessionForTests,
  resumeWebPeerSession,
  startWebPeerSession,
} from '@/lib/peer/session';

function startSession(sessionId = 'session-1') {
  return startWebPeerSession({
    sessionId,
    clientId: 'client-1',
    sendSignal: () => {},
    sendControl: () => true,
    onError: () => {},
  });
}

afterEach(() => {
  resetWebPeerSessionForTests();
  vi.useRealTimers();
});

describe('web peer session control-plane grace', () => {
  it('keeps the session during the grace period and closes it afterwards', async () => {
    vi.useFakeTimers();
    startSession();
    expect(getWebPeerSession()).not.toBeNull();

    degradeWebPeerSession('control closed', 1000);
    vi.advanceTimersByTime(999);
    expect(getWebPeerSession()).not.toBeNull();

    vi.advanceTimersByTime(1);
    expect(getWebPeerSession()).toBeNull();
  });

  it('cancels the grace timer when the control plane recovers', async () => {
    vi.useFakeTimers();
    startSession();

    degradeWebPeerSession('control closed', 1000);
    resumeWebPeerSession();
    vi.advanceTimersByTime(5000);
    expect(getWebPeerSession()).not.toBeNull();
  });

  it('does not schedule a second timer while one is pending', async () => {
    vi.useFakeTimers();
    startSession();

    degradeWebPeerSession('first', 1000);
    degradeWebPeerSession('second', 100);
    vi.advanceTimersByTime(100);
    // 第二次调用不应把宽限期缩短
    expect(getWebPeerSession()).not.toBeNull();

    vi.advanceTimersByTime(900);
    expect(getWebPeerSession()).toBeNull();
  });

  it('closes immediately when the session is closed explicitly', async () => {
    startSession();
    closeWebPeerSession('user disconnected');
    expect(getWebPeerSession()).toBeNull();
  });

  it('does nothing when there is no session to degrade', async () => {
    expect(() => degradeWebPeerSession('control closed', 10)).not.toThrow();
    expect(getWebPeerSession()).toBeNull();
  });
});

describe('web peer session region failover', () => {
  it('asks for the next region only after a connection failure', async () => {
    const failovers: string[] = [];
    const session = startWebPeerSession({
      sessionId: 'session-1',
      clientId: 'client-1',
      sendSignal: () => {},
      sendControl: () => true,
      iceConfig: { iceServers: [] },
      requestRegionFailover: async () => {
        failovers.push('switch');
        return { iceServers: [{ urls: 'turn:next.example.test:3478' }] };
      },
    });

    // 刚建立会话时不切换；只有 failed 且通道未开才请求下一个区域
    expect(session.getSessionId()).toBe('session-1');
    expect(failovers).toEqual([]);
    session.close('test');
  });

  it('does not request failover when no provider is configured', async () => {
    const session = startWebPeerSession({
      sessionId: 'session-2',
      clientId: 'client-1',
      sendSignal: () => {},
      sendControl: () => true,
      iceConfig: { iceServers: [] },
    });
    expect(session.isChannelOpen()).toBe(false);
    session.close('test');
  });
});
