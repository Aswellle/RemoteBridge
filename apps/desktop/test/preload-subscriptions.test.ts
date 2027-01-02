import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const ipcRenderer = {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(listener);
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(listener);
    },
    removeAllListeners: (channel: string) => {
      listeners.delete(channel);
    },
    invoke: vi.fn(),
  };
  const exposed: { api: Record<string, any> | null } = { api: null };
  return { listeners, ipcRenderer, exposed };
});

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: Record<string, unknown>) => {
      mocks.exposed.api = api;
    },
  },
  ipcRenderer: mocks.ipcRenderer,
}));

import '../src/preload/index';

function emit(channel: string, data: unknown): void {
  for (const listener of [...(mocks.listeners.get(channel) ?? [])]) {
    listener({}, data);
  }
}

describe('preload 事件通道多订阅者语义', () => {
  it('同一频道可同时注册多个监听器，取消其中一个不影响其它订阅者', () => {
    const api = mocks.exposed.api!;
    const first = vi.fn();
    const second = vi.fn();
    const unsubFirst = api.onUpdateStatus(first);
    api.onUpdateStatus(second);

    emit('event:update-status', { state: 'available', version: '1.0.0' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    unsubFirst();
    emit('event:update-status', { state: 'downloaded', version: '1.0.0' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    api.removeAllListeners('event:update-status');
  });

  it('App 全局监听与页面级监听可并存（onClientLeft / onNewMessage）', () => {
    const api = mocks.exposed.api!;
    const appLeft = vi.fn();
    const pageLeft = vi.fn();
    const unsubPage = api.onClientLeft(pageLeft);
    api.onClientLeft(appLeft);
    emit('event:client-left', { clientId: 'c1' });
    expect(appLeft).toHaveBeenCalledTimes(1);
    expect(pageLeft).toHaveBeenCalledTimes(1);

    unsubPage();
    emit('event:client-left', { clientId: 'c2' });
    expect(appLeft).toHaveBeenCalledTimes(2);
    expect(pageLeft).toHaveBeenCalledTimes(1);
    api.removeAllListeners('event:client-left');

    const appMsg = vi.fn();
    const pageMsg = vi.fn();
    api.onNewMessage(appMsg);
    const unsubMsg = api.onNewMessage(pageMsg);
    emit('event:new-message', { content: 'hi' });
    expect(appMsg).toHaveBeenCalledTimes(1);
    expect(pageMsg).toHaveBeenCalledTimes(1);
    unsubMsg();
    api.removeAllListeners('event:new-message');
  });
});
