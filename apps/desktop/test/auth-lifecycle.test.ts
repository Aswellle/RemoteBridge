import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const created: Array<any> = [];
  const state = { currentClient: null as any };
  const handlers = new Map<string, (...args: any[]) => any>();
  const send = vi.fn();
  const updateTrayStatus = vi.fn();
  const ipcHandle = vi.fn((channel: string, fn: (...args: any[]) => any) => {
    handlers.set(channel, fn);
  });
  return { created, state, handlers, send, updateTrayStatus, ipcHandle };
});

vi.mock('electron', () => ({
  app: { getVersion: () => '3.0.0' },
  ipcMain: { handle: hoisted.ipcHandle },
  BrowserWindow: {},
}));
vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}));
vi.mock('../src/main/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/main/tray', () => ({
  updateTrayStatus: hoisted.updateTrayStatus,
}));
vi.mock('../src/main/ws-client/handlers', () => ({ setupMessageHandlers: vi.fn() }));
vi.mock('../src/main/ws-client/dir-handlers', () => ({ setupDirWsHandlers: vi.fn() }));
vi.mock('../src/main/ws-client/file-tunnel', () => ({ setupFileTunnelHandler: vi.fn() }));
vi.mock('../src/main/peer/setup', () => ({ setupPeerManager: vi.fn() }));
vi.mock('../src/main/config/store', () => ({
  config: {
    getHostId: vi.fn(() => 'host-1'),
    getHostToken: vi.fn(() => 'token-1'),
    setHostId: vi.fn(),
    setHostToken: vi.fn(),
    setHostSecret: vi.fn(),
  },
}));
vi.mock('../src/main/ws-client/client', () => ({
  createRelayClient: vi.fn((config: any) => {
    const client: any = {
      config,
      connected: false,
      connect: vi.fn(async () => {
        client.connected = true;
      }),
      disconnect: vi.fn(() => {
        client.connected = false;
      }),
      isConnected: vi.fn(() => client.connected),
      isConnectingNow: vi.fn(() => false),
      getLastPongAt: vi.fn(() => null),
    };
    hoisted.created.push(client);
    hoisted.state.currentClient = client;
    return client;
  }),
  getRelayClient: vi.fn(() => hoisted.state.currentClient),
}));

import axios from 'axios';
import { registerAuthHandlers } from '../src/main/ipc/auth';

const mainWindow = { webContents: { send: hoisted.send } };

function invoke(channel: string, ...args: unknown[]) {
  const handler = hoisted.handlers.get(channel);
  if (!handler) throw new Error(`missing handler: ${channel}`);
  return handler({}, ...args);
}

describe('Host 认证 IPC 生命周期', () => {
  beforeEach(() => {
    hoisted.created.length = 0;
    hoisted.state.currentClient = null;
    hoisted.handlers.clear();
    hoisted.send.mockReset();
    hoisted.updateTrayStatus.mockReset();
    vi.mocked(axios.get).mockReset();
    vi.mocked(axios.post).mockReset();
    vi.mocked(axios.get).mockResolvedValue({ data: { data: {} } } as any);
    registerAuthHandlers(
      () => mainWindow as any,
      () => 'http://127.0.0.1:3002/api/v1',
      () => 'ws://127.0.0.1:3002/ws',
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('替换客户端后旧实例的迟到回调不再改写连接状态', async () => {
    await invoke('auth:register-host');
    const first = hoisted.created[0];
    expect(first).toBeTruthy();

    await invoke('auth:register-host');
    const second = hoisted.created[1];
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);

    hoisted.send.mockClear();
    hoisted.updateTrayStatus.mockClear();

    first.config.onDisconnect({ code: 1006, willReconnect: true, authFailure: false });
    first.config.onConnect();
    first.config.onError(new Error('旧连接错误'));
    first.config.onAuthFailure();

    expect(hoisted.send).not.toHaveBeenCalled();
    expect(hoisted.updateTrayStatus).not.toHaveBeenCalled();

    second.config.onConnect();
    expect(hoisted.send).toHaveBeenCalledWith('event:connection-status', { status: 'connected' });
    expect(hoisted.updateTrayStatus).toHaveBeenCalledWith('connected');

    hoisted.send.mockClear();
    second.config.onDisconnect({ code: 1006, willReconnect: true, authFailure: false });
    expect(hoisted.send).toHaveBeenCalledWith('event:connection-status', { status: 'reconnecting' });
  });

  it('手动断开后生成连接码主动建连会清除断开标记并取消排队中的身份恢复', async () => {
    vi.useFakeTimers();
    await invoke('auth:register-host');
    const client = hoisted.created[0];

    // 当前连接触发 4001 恢复排队
    client.config.onAuthFailure();
    expect(hoisted.send).toHaveBeenCalledWith('event:connection-status', { status: 'auth_recovering' });

    await invoke('auth:disconnect');
    expect(hoisted.send).toHaveBeenLastCalledWith('event:connection-status', { status: 'disconnected' });
    client.connected = false;

    vi.mocked(axios.post).mockResolvedValue({
      data: { data: { pin: 'ABCD', expiresAt: Date.now() + 60000 } },
    } as any);
    const result = await invoke('auth:generate-pin', 5);
    expect(result).toEqual({ success: true, data: { pin: 'ABCD', expiresAt: expect.any(Number) } });
    expect(client.connect).toHaveBeenCalledTimes(2);

    // 主动断开标记已清除：后续异常关闭按自动重连处理而非未连接
    hoisted.send.mockClear();
    client.config.onDisconnect({ code: 1006, willReconnect: true, authFailure: false });
    expect(hoisted.send).toHaveBeenCalledWith('event:connection-status', { status: 'reconnecting' });

    // 排队中的身份恢复已取消：10s 后不会再次校验身份或重建客户端
    vi.mocked(axios.get).mockClear();
    await vi.advanceTimersByTimeAsync(10000);
    expect(hoisted.created).toHaveLength(1);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('relay:get-status 不返回未使用的重连次数', async () => {
    await invoke('auth:register-host');
    const status = await invoke('relay:get-status');
    expect(status).not.toHaveProperty('reconnectAttempts');
    expect(status).toMatchObject({ connected: true, connecting: false, lastPongAt: null });
  });
});
