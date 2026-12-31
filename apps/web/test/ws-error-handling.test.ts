import { beforeEach, describe, expect, it, vi } from 'vitest';

// useWebSocket 在模块顶层引入了 API、P2P 会话、下载与上传协商等一整套运行时依赖，
// 这个用例只关心 Relay 回 ERROR 时的状态收敛，其余全部打桩。
const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    error: mocks.toastError,
    warning: mocks.toastWarning,
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
  },
}));
vi.mock('@/lib/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
  refreshAccessToken: vi.fn(),
}));
vi.mock('@/lib/download-manager', () => ({
  handleDownloadReady: vi.fn(),
  handleDownloadError: vi.fn(),
}));
vi.mock('@/lib/upload-negotiation', () => ({
  resolveUploadPrecheck: vi.fn(),
  resolveUploadResume: vi.fn(),
  resolveUploadTargets: vi.fn(),
}));
vi.mock('@/lib/peer/session', () => ({
  getWebPeerSession: () => null,
  closeWebPeerSession: vi.fn(),
  startWebPeerSession: vi.fn(),
  degradeWebPeerSession: vi.fn(),
  resumeWebPeerSession: vi.fn(),
}));
vi.mock('@/lib/peer/ice-config', () => ({
  getBrowserIceConfigAsync: vi.fn(),
  isBrowserIceConfigUsable: vi.fn(),
}));

import { WSMessageType, type WSMessage } from '@remotebridge/shared';
import { WebSocketManager } from '@/hooks/useWebSocket';
import { useAppStore } from '@/store/app-store';

function dispatch(message: Partial<WSMessage> & { type: WSMessageType }) {
  const manager = new WebSocketManager('ws://relay.test/ws', useAppStore);
  // handleMessage 是私有方法；测试里只借用它的分发逻辑，不建真实连接
  (manager as unknown as { handleMessage: (m: WSMessage) => void }).handleMessage({
    id: 'msg-1',
    timestamp: Date.now(),
    ...message,
  } as WSMessage);
}

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({
    sessionId: 'session-1',
    connectionStatus: 'connected',
    currentPath: null,
    requestedPath: null,
    dirError: null,
    dirEntries: [],
    isLoadingDir: false,
  });
});

describe('Relay ERROR 消息 — 文件列表加载态收敛', () => {
  it('目录请求在途时 PEER_OFFLINE 会清掉 isLoadingDir 并写入 dirError', () => {
    useAppStore.setState({ isLoadingDir: true, requestedPath: '/home/b' });
    dispatch({
      type: WSMessageType.ERROR,
      payload: { code: 'PEER_OFFLINE', message: '对方不在线' },
    });

    expect(useAppStore.getState().isLoadingDir).toBe(false);
    expect(useAppStore.getState().dirError).toEqual({ path: '/home/b', message: '对方不在线' });
    expect(mocks.toastError).toHaveBeenCalledWith(
      '远程主机未连接',
      expect.objectContaining({ id: 'peer-offline' }),
    );
  });

  it('RATE_LIMITED 不会污染 dirError（非目录请求）并提示稍后重试', () => {
    dispatch({
      type: WSMessageType.ERROR,
      payload: { code: 'RATE_LIMITED', message: '消息发送过于频繁，请稍后再试' },
    });

    expect(useAppStore.getState().isLoadingDir).toBe(false);
    expect(useAppStore.getState().dirError).toBeNull();
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      '操作过于频繁',
      expect.objectContaining({ id: 'rate-limited' }),
    );
  });

  it('未知错误码也会结束加载态并写入 dirError，不让请求悬空', () => {
    useAppStore.setState({ isLoadingDir: true });
    dispatch({
      type: WSMessageType.ERROR,
      payload: { code: 'SOMETHING_ELSE', message: '内部错误' },
    });

    expect(useAppStore.getState().isLoadingDir).toBe(false);
    expect(useAppStore.getState().dirError).toEqual({ path: null, message: '内部错误' });
    expect(mocks.toastError).toHaveBeenCalledWith(
      '操作失败',
      expect.objectContaining({ id: 'ws-error' }),
    );
  });

  it('非目录加载期间的无关 ERROR 不会让文件页进入目录错误态', () => {
    useAppStore.setState({
      currentPath: '/home/a',
      dirEntries: [{ name: 'keep.txt', path: '/home/a/keep.txt', type: 'file', size: 1, modifiedAt: 1, extension: 'txt', isPreviewable: true }],
      isLoadingDir: false,
    });
    dispatch({
      type: WSMessageType.ERROR,
      payload: { code: 'MESSAGE_PERSIST_FAILED', message: '消息保存失败' },
    });

    expect(useAppStore.getState().isLoadingDir).toBe(false);
    expect(useAppStore.getState().dirError).toBeNull();
    expect(useAppStore.getState().currentPath).toBe('/home/a');
    expect(useAppStore.getState().dirEntries).toHaveLength(1);
  });
});
