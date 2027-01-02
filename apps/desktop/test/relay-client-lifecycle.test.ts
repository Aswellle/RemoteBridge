import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { FakeWebSocket, wsInstances } = vi.hoisted(() => {
  const instances: Array<{
    url: string;
    readyState: number;
    bufferedAmount: number;
    sent: string[];
    emit: (event: string, ...args: unknown[]) => void;
  }> = [];

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = FakeWebSocket.CONNECTING;
    bufferedAmount = 0;
    sent: string[] = [];
    listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(public url: string, public options?: unknown) {
      instances.push(this as unknown as (typeof instances)[number]);
    }

    on(event: string, cb: (...args: unknown[]) => void): void {
      const list = this.listeners.get(event) ?? [];
      list.push(cb);
      this.listeners.set(event, list);
    }

    emit(event: string, ...args: unknown[]): void {
      if (event === 'close') this.readyState = FakeWebSocket.CLOSED;
      for (const cb of [...(this.listeners.get(event) ?? [])]) cb(...args);
    }

    send(data: string): void {
      this.sent.push(data);
    }

    close(): void {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  return { FakeWebSocket, wsInstances: instances };
});

vi.mock('ws', () => ({ default: FakeWebSocket }));
vi.mock('../src/main/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { RelayClient } from '../src/main/ws-client/client';

function createClient(overrides: {
  onDisconnect?: (info: { code: number; willReconnect: boolean; authFailure: boolean }) => void;
  onAuthFailure?: () => void;
  onError?: (error: Error) => void;
} = {}) {
  return new RelayClient({
    relayUrl: 'ws://127.0.0.1:3002/ws',
    hostId: 'host-1',
    hostToken: 'token',
    ...overrides,
  });
}

describe('RelayClient 连接生命周期语义', () => {
  beforeEach(() => {
    wsInstances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('非 1000 关闭回报 willReconnect=true 并调度自动重连', async () => {
    const onDisconnect = vi.fn();
    const client = createClient({ onDisconnect });
    await client.connect();
    const ws = wsInstances[0];
    ws.readyState = FakeWebSocket.OPEN;
    ws.emit('open');

    ws.emit('close', 1006, Buffer.from(''));

    expect(onDisconnect).toHaveBeenCalledWith({ code: 1006, willReconnect: true, authFailure: false });
    await vi.advanceTimersByTimeAsync(4000);
    expect(wsInstances).toHaveLength(2);
  });

  it('1000 正常关闭回报 willReconnect=false 且不重连', async () => {
    const onDisconnect = vi.fn();
    const client = createClient({ onDisconnect });
    await client.connect();
    const ws = wsInstances[0];
    ws.emit('open');

    ws.emit('close', 1000, Buffer.from('bye'));

    expect(onDisconnect).toHaveBeenCalledWith({ code: 1000, willReconnect: false, authFailure: false });
    await vi.advanceTimersByTimeAsync(60000);
    expect(wsInstances).toHaveLength(1);
  });

  it('4001 且配置 onAuthFailure 时回报 authFailure=true 并交由身份恢复', async () => {
    const onDisconnect = vi.fn();
    const onAuthFailure = vi.fn();
    const client = createClient({ onDisconnect, onAuthFailure });
    await client.connect();
    const ws = wsInstances[0];
    ws.emit('open');

    ws.emit('close', 4001, Buffer.from('unauthorized'));

    expect(onDisconnect).toHaveBeenCalledWith({ code: 4001, willReconnect: false, authFailure: true });
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(wsInstances).toHaveLength(1);
  });

  it('4001 未配置 onAuthFailure 时按普通断线重连', async () => {
    const onDisconnect = vi.fn();
    const client = createClient({ onDisconnect });
    await client.connect();
    const ws = wsInstances[0];
    ws.emit('open');

    ws.emit('close', 4001, Buffer.from('unauthorized'));

    expect(onDisconnect).toHaveBeenCalledWith({ code: 4001, willReconnect: true, authFailure: false });
    await vi.advanceTimersByTimeAsync(4000);
    expect(wsInstances).toHaveLength(2);
  });

  it('disconnect 与重新 connect 都会清空上一次连接的 RTT 指标', async () => {
    const client = createClient();
    await client.connect();
    const ws = wsInstances[0];
    ws.readyState = FakeWebSocket.OPEN;
    ws.emit('open');

    // 触发一次 PING 并回应 PONG，产生 RTT 样本
    await vi.advanceTimersByTimeAsync(5000);
    const ping = ws.sent.map((raw) => JSON.parse(raw)).find((msg) => msg.type === 'PING');
    expect(ping).toBeTruthy();
    ws.emit('message', Buffer.from(JSON.stringify({ ...ping, type: 'PONG' })), false);
    expect(client.getLastPongAt()).not.toBeNull();

    client.disconnect();
    expect(client.getLastPongAt()).toBeNull();
    expect(client.getAverageRtt()).toBe(0);

    // 直接修改内部指标再 connect，确认建连也会重置
    (client as unknown as { lastPongAt: number | null; rttSamples: number[] }).lastPongAt = 123;
    (client as unknown as { rttSamples: number[] }).rttSamples = [10, 20];
    await client.connect();
    expect(client.getLastPongAt()).toBeNull();
    expect(client.getAverageRtt()).toBe(0);
  });

  it('disconnect 后旧 socket 迟到的 close 不再触发 onDisconnect 或重连', async () => {
    const onDisconnect = vi.fn();
    const client = createClient({ onDisconnect });
    await client.connect();
    const ws = wsInstances[0];
    ws.readyState = FakeWebSocket.OPEN;
    ws.emit('open');

    client.disconnect();
    ws.emit('close', 1006, Buffer.from(''));

    expect(onDisconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(wsInstances).toHaveLength(1);
  });
});
