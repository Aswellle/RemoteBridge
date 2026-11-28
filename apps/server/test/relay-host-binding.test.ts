import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  clearAll,
  registerClient,
  registerHost,
  setConnMeta,
} from '../src/ws/connection-registry';
import { relayToClientFromHost } from '../src/ws/relay';

function fakeWs() {
  return {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
  } as any;
}

function registerTestClient(clientId: string, hostId: string, sessionId: string) {
  const ws = fakeWs();
  setConnMeta(ws, {
    type: 'client',
    id: clientId,
    hostId,
    sessionId,
    lastPong: Date.now(),
  });
  registerClient(clientId, ws, hostId);
  return ws;
}

const message = {
  id: 'm1',
  type: 'MSG_TEXT',
  payload: { content: 'hello', clientId: 'client-b' },
  timestamp: Date.now(),
} as any;

beforeEach(() => {
  clearAll();
});

afterEach(() => {
  clearAll();
});

describe('host-bound client routing', () => {
  it('does not deliver a host message to a client of another host', () => {
    const clientA = registerTestClient('client-a', 'host-a', 'session-a');
    const clientB = registerTestClient('client-b', 'host-b', 'session-b');

    expect(relayToClientFromHost(message, 'client-b', undefined, 'host-a')).toBe(false);
    expect(clientB.send).not.toHaveBeenCalled();
    expect(clientA.send).not.toHaveBeenCalled();
  });

  it('delivers to a client bound to the sending host', () => {
    const clientA = registerTestClient('client-a', 'host-a', 'session-a');

    expect(relayToClientFromHost(message, 'client-a', undefined, 'host-a')).toBe(true);
    expect(clientA.send).toHaveBeenCalledOnce();
  });

  it('requires the host binding in the sessionId fallback', () => {
    const clientA = registerTestClient('client-a', 'host-a', 'session-shared');
    const clientB = registerTestClient('client-b', 'host-b', 'session-shared');

    expect(relayToClientFromHost(message, '', 'session-shared', 'host-a')).toBe(true);
    expect(clientA.send).toHaveBeenCalledOnce();
    expect(clientB.send).not.toHaveBeenCalled();
  });
});
