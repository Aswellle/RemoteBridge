// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WSMessageType, type WSMessage } from '@remotebridge/shared';

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
  logout: vi.fn(() => Promise.resolve()),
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
  default: { post: mocks.logout, get: vi.fn() },
  refreshAccessToken: vi.fn(),
}));
vi.mock('@/lib/pwa', () => ({ clearRuntimeCaches: vi.fn(() => Promise.resolve()) }));
vi.mock('@/lib/download-manager', () => ({
  handleDownloadReady: vi.fn(),
  handleDownloadError: vi.fn(),
  cancelAllDownloads: vi.fn(),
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

import { useAppStore } from '@/store/app-store';
import { WebSocketManager } from '@/hooks/useWebSocket';

function dispatchWs(message: Partial<WSMessage> & { type: WSMessage['type'] }) {
  const manager = new WebSocketManager('ws://relay.test/ws', useAppStore);
  (manager as unknown as { handleMessage: (m: WSMessage) => void }).handleMessage({
    id: 'msg-1',
    timestamp: Date.now(),
    ...message,
  } as WSMessage);
}

function makeFakeWs() {
  return { readyState: WebSocket.OPEN, send: vi.fn(), close: vi.fn() } as unknown as WebSocket & { send: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({
    sessionId: 's1',
    connectionStatus: 'connected',
    currentPath: null,
    requestedPath: null,
    dirError: null,
    dirEntries: [],
    sharedRoots: [],
    isLoadingDir: false,
    wsInstance: null,
  });
});

describe('目录导航非乐观提交与权限闸门', () => {
  it('listDir 只记录 requestedPath，成功 RESP_DIR_LIST 后才提交 currentPath', () => {
    const ws = makeFakeWs();
    useAppStore.setState({
      wsInstance: ws,
      currentPath: '/home/a',
      dirEntries: [{
        name: 'keep.txt', path: '/home/a/keep.txt', type: 'file', size: 1, modifiedAt: 1, extension: 'txt', isPreviewable: true,
      }],
    });

    useAppStore.getState().listDir('/home/b');
    expect(useAppStore.getState().requestedPath).toBe('/home/b');
    expect(useAppStore.getState().currentPath).toBe('/home/a');
    expect(useAppStore.getState().dirEntries).toHaveLength(1);

    dispatchWs({
      type: WSMessageType.RESP_DIR_LIST,
      payload: { path: '/home/b', entries: [], parentPath: '/home', requestId: 'r1' } as never,
    });
    expect(useAppStore.getState().currentPath).toBe('/home/b');
    expect(useAppStore.getState().requestedPath).toBeNull();
    expect(useAppStore.getState().dirError).toBeNull();
    expect(useAppStore.getState().isLoadingDir).toBe(false);
  });

  it('主机离线导致目录请求失败后，HOST_ONLINE 自动重试失败路径并清除 dirError', () => {
    const ws = makeFakeWs();
    useAppStore.setState({
      wsInstance: ws,
      currentPath: '/home/a',
      dirEntries: [{
        name: 'keep.txt', path: '/home/a/keep.txt', type: 'file', size: 1, modifiedAt: 1, extension: 'txt', isPreviewable: true,
      }],
      hostInfo: { hostId: 'h1', name: 'Office-PC', online: false } as never,
    });

    useAppStore.getState().listDir('/home/b');
    dispatchWs({
      type: WSMessageType.ERROR,
      payload: { code: 'PEER_OFFLINE', message: '对方不在线' },
    });
    expect(useAppStore.getState().dirError).toEqual({ path: '/home/b', message: '对方不在线' });
    ws.send.mockClear();

    dispatchWs({ type: WSMessageType.HOST_ONLINE, payload: {} });
    expect(useAppStore.getState().dirError).toBeNull();
    expect(useAppStore.getState().requestedPath).toBe('/home/b');
    const sent = JSON.parse(ws.send.mock.calls[0][0] as string);
    expect(sent.type).toBe(WSMessageType.CMD_LIST_DIR);
    expect(sent.payload.path).toBe('/home/b');

    dispatchWs({
      type: WSMessageType.RESP_DIR_LIST,
      payload: { path: '/home/b', entries: [], parentPath: '/home', requestId: 'r3' } as never,
    });
    expect(useAppStore.getState().currentPath).toBe('/home/b');
    expect(useAppStore.getState().requestedPath).toBeNull();
    expect(useAppStore.getState().dirError).toBeNull();
  });

  it('RESP_DIR_ERROR 保留原 currentPath 与列表，并记录 dirError 供页内重试', () => {
    const ws = makeFakeWs();
    useAppStore.setState({
      wsInstance: ws,
      currentPath: '/home/a',
      dirEntries: [{
        name: 'keep.txt', path: '/home/a/keep.txt', type: 'file', size: 1, modifiedAt: 1, extension: 'txt', isPreviewable: true,
      }],
    });

    useAppStore.getState().listDir('/root/secret');
    dispatchWs({
      type: WSMessageType.RESP_DIR_ERROR,
      payload: { code: 'NOT_IN_WHITELIST', message: '访问被拒绝：目录未授权', requestId: 'r2' } as never,
    });

    expect(useAppStore.getState().currentPath).toBe('/home/a');
    expect(useAppStore.getState().dirEntries[0]?.name).toBe('keep.txt');
    expect(useAppStore.getState().dirError).toEqual({
      path: '/root/secret',
      message: '访问被拒绝：目录未授权',
    });
    expect(useAppStore.getState().isLoadingDir).toBe(false);
  });

  it('requestDownload 权限闸门拦截只读目录文件，不发送 CMD_REQUEST_DOWNLOAD', async () => {
    const ws = makeFakeWs();
    useAppStore.setState({
      wsInstance: ws,
      sharedRoots: [
        { path: '/ro', type: 'dir', permission: 'readonly', name: 'ro', size: 0, modifiedAt: 0, extension: '', isPreviewable: false },
        { path: '/other', type: 'dir', permission: 'download', name: 'other', size: 0, modifiedAt: 0, extension: '', isPreviewable: false },
      ],
    });

    useAppStore.getState().requestDownload('/ro/secret.txt', { promptSaveTarget: false });
    expect(ws.send).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('无法下载此文件', expect.objectContaining({ description: expect.stringContaining('只读权限') }));
    });

    useAppStore.getState().requestDownload('/other/ok.txt', { promptSaveTarget: false });
    expect(ws.send).toHaveBeenCalledTimes(1);
  });
});
