import { describe, it, expect, beforeEach } from 'vitest';
import { WSMessageType } from '@remotebridge/shared';
import {
  MAX_PENDING_REQUESTS,
  HostRejectedError,
  clearPendingRequests,
  pendingRequestCount,
  rejectAllPendingRequests,
  rejectPendingRequestsForHost,
  rejectPendingRequestsForSession,
  resolvePendingRequest,
  waitForHostResponse,
} from '../src/ws/pending-requests';

beforeEach(() => {
  clearPendingRequests();
});

function ready(requestId: string) {
  return {
    id: 'm-' + requestId,
    type: WSMessageType.RESP_DOWNLOAD_READY,
    payload: { requestId, downloadUrl: 'http://127.0.0.1/download?token=t' },
    timestamp: Date.now(),
  };
}

function failed(requestId: string) {
  return {
    id: 'e-' + requestId,
    type: WSMessageType.RESP_DOWNLOAD_ERROR,
    payload: { requestId, code: 'FS_ERROR', message: '读取失败' },
    timestamp: Date.now(),
  };
}

function wait(requestId: string, timeoutMs = 10000, context = {}) {
  return waitForHostResponse(
    requestId,
    WSMessageType.RESP_DOWNLOAD_READY,
    [WSMessageType.RESP_DOWNLOAD_ERROR],
    timeoutMs,
    context,
  );
}

describe('pending requests', () => {
  it('settles exactly once on a success response', async () => {
    const promise = wait('req-1');
    expect(pendingRequestCount()).toBe(1);

    expect(resolvePendingRequest(ready('req-1'))).toBe(true);
    await expect(promise).resolves.toMatchObject({ requestId: 'req-1' });
    expect(pendingRequestCount()).toBe(0);

    // 第二次相同响应不再命中
    expect(resolvePendingRequest(ready('req-1'))).toBe(false);
  });

  it('rejects on an error response', async () => {
    const promise = wait('req-2');
    expect(resolvePendingRequest(failed('req-2'))).toBe(true);
    await expect(promise).rejects.toThrow('读取失败');
    expect(pendingRequestCount()).toBe(0);
  });

  it('marks an error response as a host rejection so callers can surface it', async () => {
    // 代理路由据此区分「Host 明确拒绝」（message 可透给用户）与
    // 「超时/断连」（内部细节，换成通用文案）
    const promise = wait('req-2b');
    expect(resolvePendingRequest(failed('req-2b'))).toBe(true);
    await expect(promise).rejects.toBeInstanceOf(HostRejectedError);
    await expect(promise).rejects.toMatchObject({ code: 'FS_ERROR', message: '读取失败' });
  });

  it('does not mark a timeout as a host rejection', async () => {
    const promise = wait('req-2c', 10);
    await expect(promise).rejects.not.toBeInstanceOf(HostRejectedError);
  });

  it('rejects and removes the entry on timeout', async () => {
    const promise = wait('req-3', 10);
    await expect(promise).rejects.toThrow('Host 响应超时');
    expect(pendingRequestCount()).toBe(0);
  });

  it('rejects only waiters belonging to a disconnected host', async () => {
    const hostA = wait('req-a', 10000, { hostId: 'host-a' });
    const hostB = wait('req-b', 10000, { hostId: 'host-b' });
    const assertionA = expect(hostA).rejects.toThrow('Host 已断开');

    expect(rejectPendingRequestsForHost('host-a')).toBe(1);
    await assertionA;
    expect(pendingRequestCount()).toBe(1);

    clearPendingRequests();
    hostB.catch(() => {});
  });

  it('rejects only waiters belonging to a revoked session', async () => {
    const sessionA = wait('req-sa', 10000, { hostId: 'host-a', sessionId: 'session-a' });
    const sessionB = wait('req-sb', 10000, { hostId: 'host-a', sessionId: 'session-b' });
    const assertionA = expect(sessionA).rejects.toThrow('会话已吊销');

    expect(rejectPendingRequestsForSession('session-a')).toBe(1);
    await assertionA;
    expect(pendingRequestCount()).toBe(1);

    clearPendingRequests();
    sessionB.catch(() => {});
  });

  it('rejects all waiters when the server shuts down', async () => {
    const first = wait('req-shutdown-1');
    const second = wait('req-shutdown-2');
    const assertions = [
      expect(first).rejects.toThrow('服务正在关闭'),
      expect(second).rejects.toThrow('服务正在关闭'),
    ];

    expect(rejectAllPendingRequests()).toBe(2);
    await Promise.all(assertions);
    expect(pendingRequestCount()).toBe(0);
  });

  it('caps the number of concurrent waiters', async () => {
    for (let i = 0; i < MAX_PENDING_REQUESTS; i++) {
      // 保持 pending，防止超时清理干扰上限断言
      wait('cap-' + i, 60000).catch(() => {});
    }
    expect(pendingRequestCount()).toBe(MAX_PENDING_REQUESTS);

    await expect(wait('overflow')).rejects.toThrow('服务器繁忙');
    expect(pendingRequestCount()).toBe(MAX_PENDING_REQUESTS);
  });
});
