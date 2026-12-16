import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { WSMessageType, type WSMessage } from '@remotebridge/shared';
import {
  CLUSTER_INSTANCE_ID,
  InMemoryClusterBus,
  RedisClusterBus,
  getClusterBus,
  parseClusterWireMessage,
  publishClusterDeliver,
  publishClusterSessionRevoke,
  resetClusterBusForTests,
  setClusterBusForTests,
} from '../src/cluster/cluster-bus';
import { applyClusterEnvelope } from '../src/cluster/cluster-router';
import {
  clearAll,
  getConnMeta,
  registerClient,
  registerHost,
  setConnMeta,
} from '../src/ws/connection-registry';
import { relayToClientFromHost, relayToHost } from '../src/ws/relay';

interface FakeSocket {
  readyState: number;
  sent: string[];
  closed: Array<{ code: number; reason: string }>;
  send(data: string): void;
  close(code: number, reason: string): void;
}

function createFakeSocket(): FakeSocket {
  return {
    readyState: 1,
    sent: [],
    closed: [],
    send(data: string) {
      this.sent.push(String(data));
    },
    close(code: number, reason: string) {
      this.closed.push({ code, reason });
      this.readyState = 3;
    },
  };
}

function asWs(socket: FakeSocket): WebSocket {
  return socket as unknown as WebSocket;
}

function message(type: WSMessageType, payload: unknown = {}): WSMessage {
  return { id: 'msg-1', type, payload, timestamp: Date.now() };
}

afterEach(() => {
  resetClusterBusForTests();
  clearAll();
});

describe('cluster bus wire parsing', () => {
  it('parses valid deliver and session-revoke envelopes', () => {
    const deliver = parseClusterWireMessage(JSON.stringify({
      origin: 'instance-a',
      envelope: {
        kind: 'deliver',
        target: { kind: 'host', hostId: 'host-1' },
        sessionId: 'session-1',
        message: message(WSMessageType.RTC_SIGNAL),
      },
    }));
    expect(deliver).toMatchObject({
      origin: 'instance-a',
      envelope: { kind: 'deliver', target: { kind: 'host', hostId: 'host-1' } },
    });

    const revoke = parseClusterWireMessage(JSON.stringify({
      origin: 'instance-b',
      envelope: { kind: 'session-revoke', sessionId: 'session-1' },
    }));
    expect(revoke).toEqual({
      origin: 'instance-b',
      envelope: { kind: 'session-revoke', sessionId: 'session-1' },
    });
  });

  it('rejects malformed wire messages', () => {
    expect(parseClusterWireMessage('not-json')).toBeNull();
    expect(parseClusterWireMessage('{}')).toBeNull();
    expect(parseClusterWireMessage(JSON.stringify({ origin: 'a', envelope: { kind: 'deliver', target: { kind: 'host' }, message: {} } }))).toBeNull();
    expect(parseClusterWireMessage(JSON.stringify({ origin: 'a', envelope: { kind: 'deliver', target: { kind: 'client', clientId: 'c1' }, message: { type: 1 } } }))).toBeNull();
    expect(parseClusterWireMessage(JSON.stringify({ origin: 'a', envelope: { kind: 'session-revoke', sessionId: '' } }))).toBeNull();
    expect(parseClusterWireMessage(JSON.stringify({ origin: '', envelope: { kind: 'session-revoke', sessionId: 's' } }))).toBeNull();
  });
});

describe('RedisClusterBus adapter', () => {
  it('publishes JSON wire messages and forwards incoming channel messages', async () => {
    const published: Array<{ channel: string; payload: string }> = [];
    const listeners = new Map<string, (...args: any[]) => void>();
    const makeClient = () => ({
      publish: async (channel: string, payload: string) => {
        published.push({ channel, payload });
        return 1;
      },
      subscribe: async () => 1,
      on: (event: string, listener: (...args: any[]) => void) => {
        listeners.set(event, listener);
        return undefined;
      },
      disconnect: () => {},
    });
    const bus = new RedisClusterBus({
      url: 'redis://127.0.0.1:6379',
      channel: 'rb:test',
      createClient: () => makeClient(),
    });
    const received: unknown[] = [];
    bus.subscribe((wire) => received.push(wire));

    bus.publish({
      origin: 'instance-a',
      envelope: { kind: 'session-revoke', sessionId: 'session-1' },
    });
    expect(published).toHaveLength(1);
    expect(published[0].channel).toBe('rb:test');
    expect(JSON.parse(published[0].payload)).toMatchObject({ origin: 'instance-a' });

    listeners.get('message')?.('rb:test', JSON.stringify({
      origin: 'instance-b',
      envelope: { kind: 'session-revoke', sessionId: 'session-2' },
    }));
    expect(received).toEqual([{
      origin: 'instance-b',
      envelope: { kind: 'session-revoke', sessionId: 'session-2' },
    }]);

    // 其他频道与畸形消息被忽略
    listeners.get('message')?.('other', JSON.stringify({
      origin: 'instance-b',
      envelope: { kind: 'session-revoke', sessionId: 'session-3' },
    }));
    listeners.get('message')?.('rb:test', 'not-json');
    expect(received).toHaveLength(1);
    await bus.close();
  });
});

describe('cluster router delivery', () => {
  it('delivers to a local host socket', () => {
    const hostSocket = createFakeSocket();
    registerHost('host-1', asWs(hostSocket));

    const delivered = applyClusterEnvelope({
      kind: 'deliver',
      target: { kind: 'host', hostId: 'host-1' },
      sessionId: 'session-1',
      message: message(WSMessageType.RTC_SIGNAL, { kind: 'offer' }),
    });

    expect(delivered).toBe(true);
    expect(hostSocket.sent).toHaveLength(1);
    expect(JSON.parse(hostSocket.sent[0]).type).toBe(WSMessageType.RTC_SIGNAL);
  });

  it('delivers to a local client only when hostId and sessionId match', () => {
    const clientSocket = createFakeSocket();
    registerClient('client-1', asWs(clientSocket), 'host-1');
    setConnMeta(asWs(clientSocket), {
      type: 'client',
      id: 'client-1',
      hostId: 'host-1',
      sessionId: 'session-1',
      lastPong: Date.now(),
    });

    expect(applyClusterEnvelope({
      kind: 'deliver',
      target: { kind: 'client', clientId: 'client-1' },
      hostId: 'host-2',
      sessionId: 'session-1',
      message: message(WSMessageType.RTC_SIGNAL),
    })).toBe(false);
    expect(applyClusterEnvelope({
      kind: 'deliver',
      target: { kind: 'client', clientId: 'client-1' },
      hostId: 'host-1',
      sessionId: 'session-other',
      message: message(WSMessageType.RTC_SIGNAL),
    })).toBe(false);
    expect(clientSocket.sent).toHaveLength(0);

    expect(applyClusterEnvelope({
      kind: 'deliver',
      target: { kind: 'client', clientId: 'client-1' },
      hostId: 'host-1',
      sessionId: 'session-1',
      message: message(WSMessageType.RTC_SIGNAL),
    })).toBe(true);
    expect(clientSocket.sent).toHaveLength(1);
  });

  it('closes local client sockets and notifies the hook on session revoke', async () => {
    const clientSocket = createFakeSocket();
    registerClient('client-1', asWs(clientSocket), 'host-1');
    setConnMeta(asWs(clientSocket), {
      type: 'client',
      id: 'client-1',
      hostId: 'host-1',
      sessionId: 'session-1',
      lastPong: Date.now(),
    });
    const otherSocket = createFakeSocket();
    registerClient('client-2', asWs(otherSocket), 'host-1');
    setConnMeta(asWs(otherSocket), {
      type: 'client',
      id: 'client-2',
      hostId: 'host-1',
      sessionId: 'session-2',
      lastPong: Date.now(),
    });

    const revoked: string[] = [];
    applyClusterEnvelope(
      { kind: 'session-revoke', sessionId: 'session-1' },
      { onSessionRevoke: (sessionId) => revoked.push(sessionId) },
    );
    expect(revoked).toEqual(['session-1']);
    // 默认清理路径会发送 SESSION_REVOKED 并关闭；测试走默认路径验证
    applyClusterEnvelope({ kind: 'session-revoke', sessionId: 'session-2' });
    expect(clientSocket.closed).toHaveLength(0);
    expect(otherSocket.sent.some((raw) => JSON.parse(raw).type === WSMessageType.SESSION_REVOKED)).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(otherSocket.closed).toEqual([{ code: 4003, reason: 'Session revoked' }]);
  });
});

describe('cluster publish fallbacks', () => {
  it('relayToHost publishes to the bus when the host is not local', async () => {
    const bus = new InMemoryClusterBus();
    setClusterBusForTests(bus);
    expect(getClusterBus().enabled).toBe(true);
    const wires: unknown[] = [];
    bus.subscribe((wire) => wires.push(wire));

    const ok = relayToHost(message(WSMessageType.CMD_LIST_DIR), 'host-remote');
    expect(ok).toBe(true);
    await Promise.resolve();
    expect(wires).toHaveLength(1);
    expect(wires[0]).toMatchObject({
      origin: CLUSTER_INSTANCE_ID,
      envelope: {
        kind: 'deliver',
        target: { kind: 'host', hostId: 'host-remote' },
      },
    });
  });

  it('relayToHost stays local when the host is connected to this instance', async () => {
    const bus = new InMemoryClusterBus();
    setClusterBusForTests(bus);
    const hostSocket = createFakeSocket();
    registerHost('host-local', asWs(hostSocket));
    const wires: unknown[] = [];
    bus.subscribe((wire) => wires.push(wire));

    expect(relayToHost(message(WSMessageType.CMD_LIST_DIR), 'host-local')).toBe(true);
    expect(hostSocket.sent).toHaveLength(1);
    await Promise.resolve();
    expect(wires).toHaveLength(0);
  });

  it('relayToClientFromHost publishes only when the client is not local', async () => {
    const bus = new InMemoryClusterBus();
    setClusterBusForTests(bus);
    const wires: unknown[] = [];
    bus.subscribe((wire) => wires.push(wire));

    expect(relayToClientFromHost(message(WSMessageType.RESP_DOWNLOAD_READY), 'client-remote', 'session-1', 'host-1')).toBe(true);
    await Promise.resolve();
    expect(wires).toHaveLength(1);
    expect(wires[0]).toMatchObject({
      envelope: {
        kind: 'deliver',
        target: { kind: 'client', clientId: 'client-remote' },
        hostId: 'host-1',
        sessionId: 'session-1',
      },
    });

    // 本地存在但属于其他 Host 的 Client：拒绝且不发布
    const clientSocket = createFakeSocket();
    registerClient('client-local', asWs(clientSocket), 'host-2');
    setConnMeta(asWs(clientSocket), {
      type: 'client',
      id: 'client-local',
      hostId: 'host-2',
      sessionId: 'session-2',
      lastPong: Date.now(),
    });
    expect(relayToClientFromHost(message(WSMessageType.RESP_DOWNLOAD_READY), 'client-local', 'session-2', 'host-1')).toBe(false);
    await Promise.resolve();
    expect(wires).toHaveLength(1);
    expect(clientSocket.sent).toHaveLength(0);
  });

  it('publishes session revoke only when the bus is enabled', async () => {
    expect(publishClusterDeliver({
      target: { kind: 'host', hostId: 'h' },
      message: message(WSMessageType.ERROR),
    })).toBe(false);
    expect(publishClusterSessionRevoke('session-1')).toBe(false);

    const bus = new InMemoryClusterBus();
    setClusterBusForTests(bus);
    const wires: unknown[] = [];
    bus.subscribe((wire) => wires.push(wire));
    expect(publishClusterSessionRevoke('session-1')).toBe(true);
    await Promise.resolve();
    expect(wires[0]).toMatchObject({
      origin: CLUSTER_INSTANCE_ID,
      envelope: { kind: 'session-revoke', sessionId: 'session-1' },
    });
    expect(getConnMeta(asWs(createFakeSocket()))).toBeUndefined();
  });
});
