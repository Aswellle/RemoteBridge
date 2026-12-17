import { describe, expect, it } from 'vitest';
import { TransferState } from '../src/ws-types';
import {
  TransferSession,
  canTransition,
} from '../src/transfer/session';

function session(overrides: Partial<ConstructorParameters<typeof TransferSession>[0]> = {}) {
  return new TransferSession({
    transferId: 't-1',
    direction: 'download',
    path: 'webrtc-direct',
    totalBytes: 1024,
    now: () => 5,
    ...overrides,
  });
}

describe('TransferSession state machine', () => {
  it('starts pending and only allows declared transitions', () => {
    const s = session();
    expect(s.state).toBe(TransferState.PENDING);
    expect(canTransition(TransferState.PENDING, TransferState.ACCEPTED)).toBe(true);
    expect(canTransition(TransferState.PENDING, TransferState.STREAMING)).toBe(false);
    expect(() => s.transition(TransferState.STREAMING)).toThrow(/非法状态转移/);
    expect(s.transition(TransferState.ACCEPTED)).toBe(true);
    expect(s.transition(TransferState.STREAMING)).toBe(true);
  });

  it('ignores repeated terminal events', () => {
    const s = session();
    s.transition(TransferState.ACCEPTED);
    s.transition(TransferState.STREAMING);
    expect(s.transition(TransferState.COMPLETED)).toBe(true);
    expect(s.transition(TransferState.COMPLETED)).toBe(false);
    expect(s.transition(TransferState.FAILED)).toBe(false);
    expect(() => s.transition(TransferState.STREAMING)).toThrow(/终态/);
  });

  it('allows pause and resume while streaming', () => {
    const s = session();
    s.transition(TransferState.ACCEPTED);
    s.transition(TransferState.STREAMING);
    s.recordProgress(512, 256);
    s.transition(TransferState.PAUSED);
    expect(s.resumeOffset()).toBe(256);
    s.transition(TransferState.STREAMING);
    s.recordProgress(1024, 1024);
    expect(s.snapshot()).toMatchObject({ receivedOffset: 1024, durableOffset: 1024 });
  });

  it('records progress only while streaming and never backwards', () => {
    const s = session();
    expect(() => s.recordProgress(1)).toThrow(/STREAMING/);
    s.transition(TransferState.ACCEPTED);
    s.transition(TransferState.STREAMING);
    s.recordProgress(256, 128);
    expect(() => s.recordProgress(128)).toThrow(/单调前进/);
    expect(() => s.recordProgress(256, 512)).toThrow(/不得超过/);
    expect(() => s.recordProgress(2048)).toThrow(/totalBytes/);
  });

  it('keeps the durable offset when falling back to another path', () => {
    const s = session();
    s.transition(TransferState.ACCEPTED);
    s.transition(TransferState.STREAMING);
    s.recordProgress(768, 512);

    s.switchPath('websocket-relay', { reason: 'p2p channel closed' });
    expect(s.path).toBe('websocket-relay');
    expect(s.state).toBe(TransferState.STREAMING);
    expect(s.resumeOffset()).toBe(512);
    expect(s.snapshot()).toMatchObject({
      fallbackCount: 1,
      errorCode: 'p2p channel closed',
      durableOffset: 512,
    });

    s.switchPath('http-range');
    expect(s.snapshot().fallbackCount).toBe(2);
    expect(s.resumeOffset()).toBe(512);
  });

  it('switching to the same path is a no-op', () => {
    const s = session();
    s.switchPath('webrtc-direct');
    expect(s.snapshot().fallbackCount).toBe(0);
  });

  it('refuses path switches after a terminal state', () => {
    const s = session();
    s.transition(TransferState.ACCEPTED);
    s.transition(TransferState.STREAMING);
    s.transition(TransferState.CANCELLED);
    expect(() => s.switchPath('websocket-relay')).toThrow(/终态/);
  });

  it('exposes a snapshot with routing metadata', () => {
    const s = session({ sessionId: 'session-1', clientId: 'client-1' });
    s.transition(TransferState.ACCEPTED);
    expect(s.snapshot()).toMatchObject({
      transferId: 't-1',
      direction: 'download',
      path: 'webrtc-direct',
      state: TransferState.ACCEPTED,
      totalBytes: 1024,
      sessionId: 'session-1',
      clientId: 'client-1',
      updatedAt: 5,
    });
  });

  it('records an error code on failure', () => {
    const s = session();
    s.transition(TransferState.ACCEPTED);
    s.transition(TransferState.STREAMING);
    s.transition(TransferState.FAILED, { errorCode: 'WRITE_BACKPRESSURE_TIMEOUT' });
    expect(s.snapshot().errorCode).toBe('WRITE_BACKPRESSURE_TIMEOUT');
    expect(s.isTerminal).toBe(true);
  });
});
