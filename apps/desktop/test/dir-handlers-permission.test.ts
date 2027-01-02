import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';

const hoisted = vi.hoisted(() => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const send = vi.fn();
  const client = {
    on: vi.fn((type: string, handler: (...args: any[]) => any) => {
      handlers.set(type, handler);
    }),
    send,
  };
  return { handlers, send, client };
});

vi.mock('electron', () => ({ BrowserWindow: class {} }));
vi.mock('../src/main/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/main/ws-client/client', () => ({
  getRelayClient: vi.fn(() => hoisted.client),
}));
vi.mock('../src/main/db/client', () => ({
  default: { getAllowedDirectories: vi.fn(() => []) },
}));
vi.mock('../src/main/security/audit-logger', () => ({
  logAccess: vi.fn(async () => {}),
}));
vi.mock('../src/main/security/preview-content', () => ({
  verifyPreviewContent: vi.fn(() => true),
}));
vi.mock('../src/main/file-server/token-manager', () => ({
  createDownloadToken: vi.fn(),
}));
vi.mock('../src/main/file-server/server', () => ({
  getFileServerPort: vi.fn(() => 0),
}));
vi.mock('../src/main/transfer/p2p-download-auth', () => ({
  createP2pDownloadAuthorization: vi.fn(),
}));

import { WSMessageType } from '@remotebridge/shared';
import db from '../src/main/db/client';
import {
  invalidateAllowedDirsCache,
  isRealPathDownloadAllowed,
  setupDirWsHandlers,
} from '../src/main/ws-client/dir-handlers';

let base = '';
let dl = '';
let dlSecret = '';
let ro = '';
let roOpen = '';
let allowedDirs: Array<Record<string, unknown>> = [];

async function listDir(dirPath: string) {
  const handler = hoisted.handlers.get(WSMessageType.CMD_LIST_DIR);
  if (!handler) throw new Error('CMD_LIST_DIR handler not registered');
  hoisted.send.mockClear();
  await handler({
    path: dirPath,
    requestId: 'req-1',
    clientId: 'client-1',
    sessionId: 'session-1',
  });
  const response = hoisted.send.mock.calls
    .map((call) => call[0])
    .find((msg) => msg?.type === WSMessageType.RESP_DIR_LIST);
  if (!response) throw new Error(`no RESP_DIR_LIST for ${dirPath}`);
  return response.payload.entries as Array<{ name: string; type: string; permission?: string }>;
}

describe('Host 目录列表权限（与下载授权同源）', () => {
  beforeAll(async () => {
    // 使用工作目录下的临时目录：系统临时目录位于 LOCALAPPDATA 下，会被 Host 黑名单拒绝
    base = await fs.realpath(await fs.mkdtemp(path.join(process.cwd(), '.rb-dir-perm-')));
    dl = path.join(base, 'download');
    dlSecret = path.join(dl, 'secret');
    ro = path.join(base, 'readonly');
    roOpen = path.join(ro, 'open');
    await fs.mkdir(dlSecret, { recursive: true });
    await fs.mkdir(roOpen, { recursive: true });
    await fs.writeFile(path.join(dl, 'a.txt'), 'a');
    await fs.writeFile(path.join(dlSecret, 's.txt'), 's');
    await fs.writeFile(path.join(ro, 'r.txt'), 'r');
    await fs.writeFile(path.join(roOpen, 'o.txt'), 'o');

    const dir = (p: string, permission: 'download' | 'readonly') => ({
      id: Math.random(),
      path: p,
      label: path.basename(p),
      permission,
      recursive: 1,
      is_active: 1,
    });
    allowedDirs = [
      dir(dl, 'download'),
      dir(dlSecret, 'readonly'),
      dir(ro, 'readonly'),
      dir(roOpen, 'download'),
    ];
  });

  afterAll(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.mocked(db.getAllowedDirectories).mockReturnValue(allowedDirs as any);
    invalidateAllowedDirsCache();
    setupDirWsHandlers(null);
  });

  it('按真实路径与任一可下载根判定条目权限，嵌套根与下载授权一致', async () => {
    const dlEntries = await listDir(dl);
    expect(dlEntries.find((e) => e.name === 'a.txt')?.permission).toBe('download');
    // 外层可下载根覆盖内层只读根：Host 下载授权允许，列表权限也为 download
    expect(dlEntries.find((e) => e.name === 'secret')?.permission).toBe('download');

    const secretEntries = await listDir(dlSecret);
    expect(secretEntries.find((e) => e.name === 's.txt')?.permission).toBe('download');

    const roEntries = await listDir(ro);
    expect(roEntries.find((e) => e.name === 'r.txt')?.permission).toBe('readonly');
    // 只读根内的嵌套可下载根：子目录条目为 download
    expect(roEntries.find((e) => e.name === 'open')?.permission).toBe('download');

    const openEntries = await listDir(roOpen);
    expect(openEntries.find((e) => e.name === 'o.txt')?.permission).toBe('download');
  });

  it('符号链接条目按目标真实路径判定权限', async () => {
    const linkPath = path.join(dl, 'link-to-ro.txt');
    let linkCreated = false;
    try {
      await fs.symlink(path.join(ro, 'r.txt'), linkPath, 'file');
      linkCreated = true;
    } catch {
      // Windows 无符号链接权限时跳过该断言
    }
    if (!linkCreated) {
      expect(isRealPathDownloadAllowed(path.join(ro, 'r.txt'), allowedDirs as any)).toBe(false);
      return;
    }
    try {
      const entries = await listDir(dl);
      // 链接位于可下载根内，但目标在只读根内：与 Host 下载授权（realpath 后判定）一致为只读
      expect(entries.find((e) => e.name === 'link-to-ro.txt')?.permission).toBe('readonly');
    } finally {
      await fs.rm(linkPath, { force: true });
    }
  });

  it('isRealPathDownloadAllowed 对不在任何可下载根内的路径返回 false', () => {
    expect(isRealPathDownloadAllowed(path.join(base, 'outside.txt'), allowedDirs as any)).toBe(false);
    expect(isRealPathDownloadAllowed(path.join(dl, 'a.txt'), allowedDirs as any)).toBe(true);
  });
});
