import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  hostSocket: null as any,
  clientSocket: null as any,
  hostId: 'h1' as string | null,
}));

vi.mock('../src/ws/connection-registry', () => ({
  getHostSocket: () => state.hostSocket,
  getClientSocket: () => state.clientSocket,
  getClientHost: () => state.hostId,
  getHostClients: () => [],
  forEachClient: () => {},
  getConnMeta: () => undefined,
}));

vi.mock('../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { RELAY_UPLOAD_BUFFER_LIMIT } from '@remotebridge/shared';
import { relayBinaryToHost } from '../src/ws/relay';

const LIMIT = RELAY_UPLOAD_BUFFER_LIMIT;

beforeEach(() => {
  state.hostSocket = {
    readyState: 1,
    bufferedAmount: 0,
    send: vi.fn(),
  };
  state.clientSocket = {
    close: vi.fn(),
  };
  state.hostId = 'h1';
});

describe('relayBinaryToHost — upload backpressure', () => {
  it('forwards binary frames while the host buffer is below the limit', () => {
    state.hostSocket.bufferedAmount = LIMIT;

    expect(relayBinaryToHost(Buffer.from('chunk'), 'c1')).toEqual({ ok: true });
    expect(state.hostSocket.send).toHaveBeenCalledTimes(1);
    expect(state.clientSocket.close).not.toHaveBeenCalled();
  });

  it('closes the client instead of growing the host buffer without bound', () => {
    state.hostSocket.bufferedAmount = LIMIT + 1;

    expect(relayBinaryToHost(Buffer.from('chunk'), 'c1')).toEqual({ ok: false, reason: 'backpressure' });
    expect(state.hostSocket.send).not.toHaveBeenCalled();
    expect(state.clientSocket.close).toHaveBeenCalledWith(4009, 'Upload backpressure limit exceeded');
  });

  it('reports no-session when the client is not bound to a host', () => {
    state.hostId = null;

    expect(relayBinaryToHost(Buffer.from('chunk'), 'c1')).toEqual({ ok: false, reason: 'no-session' });
    expect(state.clientSocket.close).not.toHaveBeenCalled();
  });

  it('reports host-offline when the host has no local socket', () => {
    // 多实例场景：Host 落在另一实例，本实例没有它的 socket
    state.hostSocket = null;

    expect(relayBinaryToHost(Buffer.from('chunk'), 'c1')).toEqual({ ok: false, reason: 'host-offline' });
    expect(state.clientSocket.close).not.toHaveBeenCalled();
  });

  it('treats a closing host socket as offline', () => {
    state.hostSocket.readyState = 2; // CLOSING

    expect(relayBinaryToHost(Buffer.from('chunk'), 'c1')).toEqual({ ok: false, reason: 'host-offline' });
    expect(state.hostSocket.send).not.toHaveBeenCalled();
  });
});
