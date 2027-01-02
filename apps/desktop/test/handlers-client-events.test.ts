import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (payload: any) => any>(),
  trayJoined: vi.fn(),
  trayLeft: vi.fn(),
  notify: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock('../src/main/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('electron', () => ({
  BrowserWindow: class {},
  Notification: class {
    static isSupported() { return false; }
    show() {}
  },
}));
vi.mock('../src/main/ws-client/client', () => ({
  getRelayClient: () => ({
    on: (type: string, handler: (payload: any) => any) => {
      hoisted.handlers.set(type, handler);
    },
    onBinary: () => {},
    send: () => true,
    isConnected: () => true,
  }),
}));
vi.mock('../src/main/db/client', () => ({
  default: { insertMessage: vi.fn(), upsertConnectedClient: hoisted.upsert },
  db: { insertMessage: vi.fn(), upsertConnectedClient: hoisted.upsert },
}));
vi.mock('../src/main/config/store', () => ({
  config: { getUploadPaths: vi.fn(() => null) },
  getDefaultUploadPaths: vi.fn(async () => ({})),
}));
vi.mock('../src/main/tray', () => ({
  trayClientJoined: hoisted.trayJoined,
  trayClientLeft: hoisted.trayLeft,
}));
vi.mock('../src/main/notifications', () => ({
  notifyWhenUnfocused: hoisted.notify,
}));

import { WSMessageType } from '@remotebridge/shared';
import { setupMessageHandlers } from '../src/main/ws-client/handlers';

describe('Host 客户端加入/离开事件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.handlers.clear();
    setupMessageHandlers(() => null);
  });

  it('新客户端加入时更新托盘计数、登记本地记录并发送通知', () => {
    hoisted.handlers.get(WSMessageType.CLIENT_JOINED)!({
      clientId: 'c1',
      clientLabel: '笔记本',
      timestamp: 1,
    });
    expect(hoisted.upsert).toHaveBeenCalledWith('c1', '笔记本');
    expect(hoisted.trayJoined).toHaveBeenCalledWith('c1');
    expect(hoisted.notify).toHaveBeenCalledTimes(1);
  });

  it('Host 重连的 resync 快照只同步托盘计数，不重复弹通知', () => {
    hoisted.handlers.get(WSMessageType.CLIENT_JOINED)!({
      clientId: 'c2',
      clientLabel: '',
      timestamp: 1,
      resync: true,
    });
    expect(hoisted.upsert).toHaveBeenCalledWith('c2', '');
    expect(hoisted.trayJoined).toHaveBeenCalledWith('c2');
    expect(hoisted.notify).not.toHaveBeenCalled();
  });

  it('客户端离开时从托盘在线集合移除', () => {
    hoisted.handlers.get(WSMessageType.CLIENT_LEFT)!({ clientId: 'c1', timestamp: 1 });
    expect(hoisted.trayLeft).toHaveBeenCalledWith('c1');
  });
});
