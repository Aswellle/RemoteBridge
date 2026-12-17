import { describe, expect, it } from 'vitest';
import {
  PeerLifecycle,
  canTransitionPeerState,
  classifyIceFailure,
  type PeerLifecycleState,
} from '../src/peer-state';

function lifecycle(clock?: () => number) {
  let now = 1000;
  const tick = () => now;
  return {
    peer: new PeerLifecycle({ sessionId: 'session-1' }, clock ?? tick),
    advance(ms: number) {
      now += ms;
    },
  };
}

describe('PeerLifecycle', () => {
  it('starts idle with no path and no failure', () => {
    const { peer } = lifecycle();
    expect(peer.snapshot()).toMatchObject({
      sessionId: 'session-1',
      peerGeneration: 0,
      state: 'idle',
      selectedPath: null,
      dataChannelState: 'none',
      restartAttempts: 0,
    });
    expect(peer.snapshot().lastFailureCode).toBeUndefined();
  });

  it('walks negotiating → checking → connected and records the path', () => {
    const { peer } = lifecycle();
    expect(peer.transition('negotiating')).toBe(true);
    expect(peer.transition('checking')).toBe(true);
    expect(peer.transition('connected')).toBe(true);
    peer.setPath('turn');
    peer.setDataChannelState('open');

    expect(peer.snapshot()).toMatchObject({
      state: 'connected',
      selectedPath: 'turn',
      dataChannelState: 'open',
    });
  });

  it('rejects transitions that skip negotiation', () => {
    const { peer } = lifecycle();
    expect(peer.transition('connected')).toBe(false);
    expect(peer.current).toBe('idle');
  });

  it('keeps degraded recoverable but closed terminal', () => {
    const { peer } = lifecycle();
    peer.transition('negotiating');
    peer.transition('connected');
    expect(peer.transition('degraded')).toBe(true);
    expect(peer.transition('connected')).toBe(true);
    expect(peer.transition('closed')).toBe(true);
    expect(peer.transition('negotiating')).toBe(false);
  });

  it('records the failure code and clears it on reconnect', () => {
    const { peer } = lifecycle();
    peer.transition('negotiating');
    expect(peer.fail('ICE_FAILED')).toBe(true);
    expect(peer.snapshot().lastFailureCode).toBe('ICE_FAILED');
    expect(peer.transition('negotiating')).toBe(true);
    expect(peer.transition('checking')).toBe(true);
    expect(peer.transition('connected')).toBe(true);
    expect(peer.snapshot().lastFailureCode).toBeUndefined();
  });

  it('notes a failure without changing the state', () => {
    const { peer } = lifecycle();
    peer.transition('negotiating');
    peer.transition('connected');
    peer.noteFailure('CONTROL_DEGRADED');
    expect(peer.current).toBe('connected');
    expect(peer.snapshot().lastFailureCode).toBe('CONTROL_DEGRADED');
    peer.clearFailure();
    expect(peer.snapshot().lastFailureCode).toBeUndefined();
  });

  it('increments generation and restart count on restart', () => {
    const { peer } = lifecycle();
    peer.transition('negotiating');
    peer.transition('connected');
    peer.setPath('direct');
    peer.setDataChannelState('open');

    expect(peer.beginRestart()).toBe(1);
    expect(peer.snapshot()).toMatchObject({
      state: 'restarting',
      peerGeneration: 1,
      restartAttempts: 1,
      selectedPath: null,
      dataChannelState: 'none',
    });
    expect(peer.transition('negotiating')).toBe(true);
  });

  it('adopts a higher generation from the peer without going backwards', () => {
    const { peer } = lifecycle();
    peer.adoptGeneration(3);
    expect(peer.peerGeneration).toBe(3);
    peer.adoptGeneration(2);
    expect(peer.peerGeneration).toBe(3);
  });

  it('refreshes lastStateAt on state changes only', () => {
    const { peer, advance } = lifecycle();
    const initial = peer.snapshot().lastStateAt;
    advance(500);
    peer.setDataChannelState('none');
    expect(peer.snapshot().lastStateAt).toBe(initial);
    peer.transition('negotiating');
    expect(peer.snapshot().lastStateAt).toBe(initial + 500);
  });
});

describe('canTransitionPeerState', () => {
  it('allows every state to stay put', () => {
    const states: PeerLifecycleState[] = [
      'idle', 'negotiating', 'checking', 'connected',
      'degraded', 'restarting', 'failed', 'closed',
    ];
    for (const state of states) {
      expect(canTransitionPeerState(state, state)).toBe(true);
    }
  });

  it('allows failed peers to renegotiate', () => {
    expect(canTransitionPeerState('failed', 'negotiating')).toBe(true);
    expect(canTransitionPeerState('failed', 'connected')).toBe(false);
  });
});

describe('classifyIceFailure', () => {
  it('reports missing TURN under a relay policy first', () => {
    expect(classifyIceFailure({ relayPolicy: true, hasTurn: false })).toBe('RELAY_POLICY_NO_TURN');
    expect(classifyIceFailure({ relayPolicy: true, hasTurn: false, regionUnavailable: true }))
      .toBe('RELAY_POLICY_NO_TURN');
  });

  it('reports expired credentials before region problems', () => {
    expect(classifyIceFailure({
      relayPolicy: false,
      hasTurn: true,
      credentialExpired: true,
      regionUnavailable: true,
    })).toBe('TURN_CREDENTIAL_EXPIRED');
  });

  it('reports an unavailable region and plain missing TURN', () => {
    expect(classifyIceFailure({ relayPolicy: false, hasTurn: true, regionUnavailable: true }))
      .toBe('TURN_REGION_UNAVAILABLE');
    expect(classifyIceFailure({ relayPolicy: false, hasTurn: false })).toBe('TURN_UNAVAILABLE');
  });

  it('returns null when TURN is healthy', () => {
    expect(classifyIceFailure({ relayPolicy: true, hasTurn: true })).toBeNull();
  });
});

describe('PeerLifecycle.markRestarting', () => {
  it('enters restarting without advancing the generation', () => {
    const { peer } = lifecycle();
    peer.transition('negotiating');
    peer.transition('connected');
    peer.setPath('direct');
    peer.setDataChannelState('open');

    peer.markRestarting();
    expect(peer.snapshot()).toMatchObject({
      state: 'restarting',
      peerGeneration: 0,
      restartAttempts: 1,
      selectedPath: null,
      dataChannelState: 'none',
    });
  });

  it('adopts the generation announced by the peer', () => {
    const { peer } = lifecycle();
    peer.transition('negotiating');
    peer.markRestarting();
    peer.adoptGeneration(4);
    expect(peer.peerGeneration).toBe(4);
    expect(peer.snapshot().restartAttempts).toBe(2);
  });
});

describe('PeerLifecycle negotiation timing', () => {
  it('measures the time from negotiating to connected', () => {
    const { peer, advance } = lifecycle();
    peer.transition('negotiating');
    advance(1200);
    peer.transition('checking');
    advance(300);
    peer.transition('connected');
    expect(peer.snapshot().negotiationMs).toBe(1500);
  });

  it('has no timing before the first connection', () => {
    const { peer } = lifecycle();
    peer.transition('negotiating');
    expect(peer.snapshot().negotiationMs).toBeUndefined();
  });

  it('restarts the measurement on each new negotiation', () => {
    const { peer, advance } = lifecycle();
    peer.transition('negotiating');
    advance(500);
    peer.transition('connected');
    expect(peer.snapshot().negotiationMs).toBe(500);

    advance(5000);
    peer.markRestarting();
    expect(peer.snapshot().negotiationMs).toBeUndefined();

    peer.transition('negotiating');
    advance(200);
    peer.transition('connected');
    expect(peer.snapshot().negotiationMs).toBe(200);
  });

  it('keeps the last measurement across a degraded period', () => {
    const { peer, advance } = lifecycle();
    peer.transition('negotiating');
    advance(400);
    peer.transition('connected');
    advance(1000);
    peer.transition('degraded');
    expect(peer.snapshot().negotiationMs).toBe(400);
    peer.transition('connected');
    expect(peer.snapshot().negotiationMs).toBe(400);
  });
});
