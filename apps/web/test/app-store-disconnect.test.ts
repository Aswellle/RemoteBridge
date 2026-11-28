import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  clearRuntimeCaches: vi.fn(() => Promise.resolve()),
  cancelAllDownloads: vi.fn(),
  logout: vi.fn(() => Promise.resolve()),
}));

vi.mock('@/lib/pwa', () => ({ clearRuntimeCaches: mocks.clearRuntimeCaches }));
vi.mock('@/lib/download-manager', () => ({ cancelAllDownloads: mocks.cancelAllDownloads }));
vi.mock('@/lib/api', () => ({
  default: { post: mocks.logout, get: vi.fn() },
}));

import { useAppStore } from '@/store/app-store';

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({
    sessionId: 's1',
    connectionStatus: 'connected',
    messages: [{
      id: 'm1',
      content: 'secret',
      direction: 'client_to_host',
      type: 'text',
      timestamp: 1,
    }],
    unreadCount: 3,
    dirEntries: [{
      name: 'secret.txt',
      path: '/secret.txt',
      type: 'file',
      size: 1,
      modifiedAt: 1,
      extension: 'txt',
      isPreviewable: true,
    }],
    allowedDirs: [],
    currentPath: '/',
    activeDownloads: [{
      id: 'd1',
      fileName: 'secret.bin',
      filePath: '/secret.bin',
      fileSize: 10,
      progress: 10,
      status: 'downloading',
      startedAt: 1,
    }],
    isLoadingDir: true,
    wsInstance: null,
  });
});

describe('app-store disconnect — sensitive state cleanup', () => {
  it('clears messages, listings, downloads and unread state', () => {
    useAppStore.getState().disconnect();

    const state = useAppStore.getState();
    expect(state.sessionId).toBeNull();
    expect(state.hostInfo).toBeNull();
    expect(state.connectionStatus).toBe('disconnected');
    expect(state.messages).toEqual([]);
    expect(state.dirEntries).toEqual([]);
    expect(state.activeDownloads).toEqual([]);
    expect(state.currentPath).toBeNull();
    expect(state.allowedDirs).toEqual([]);
    expect(state.unreadCount).toBe(0);
    expect(state.isLoadingDir).toBe(false);
  });

  it('aborts in-flight downloads, logs out and purges PWA caches', async () => {
    useAppStore.getState().disconnect();
    // disconnect 中的动态 import 在微任务中完成
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.logout).toHaveBeenCalledWith('/auth/logout');
    expect(mocks.clearRuntimeCaches).toHaveBeenCalledTimes(1);
    expect(mocks.cancelAllDownloads).toHaveBeenCalledTimes(1);
  });
});
