import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

var mockState: {
  tokenValid: boolean;
  tokenReason?: string;
  pathAllowed: boolean;
  toctouAllowed: boolean;
} = {
  tokenValid: true,
  pathAllowed: true,
  toctouAllowed: true,
};

vi.mock('../src/main/db/client', () => ({
  default: {
    getAllowedDirectories: () => [
      { id: 1, path: 'D:\\share', permission: 'download', recursive: true, is_active: true },
    ],
  },
}));

vi.mock('../src/main/security/path-guard', () => ({
  validatePath: vi.fn(() => ({ allowed: mockState.pathAllowed })),
  validatePathTOCTOU: vi.fn(async () => mockState.toctouAllowed),
}));

vi.mock('../src/main/security/audit-logger', () => ({
  logAccess: vi.fn(async () => {}),
}));

vi.mock('../src/main/file-server/token-manager', () => ({
  validateDownloadToken: vi.fn((_token: string, _clientId?: string) => {
    if (!mockState.tokenValid) {
      return { valid: false, reason: mockState.tokenReason || 'TOKEN_NOT_FOUND' };
    }
    return {
      valid: true,
      token: { filePath: mockFilePath, clientId: 'client-1' },
    };
  }),
  consumeDownloadToken: vi.fn(() => true),
}));

vi.mock('../src/main/file-server/server', () => ({
  getContentTypeForExt: () => 'application/octet-stream',
}));

let mockFilePath = '';
import { openAuthorizedDownload } from '../src/main/transfer/open-download';
import { consumeDownloadToken } from '../src/main/file-server/token-manager';

describe('openAuthorizedDownload', () => {
  let dir = '';
  let filePath = '';

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(__dirname, 'tmp-open-download-'));
    filePath = path.join(dir, 'file.bin');
    fs.writeFileSync(filePath, Buffer.alloc(10, 7));
    mockFilePath = filePath;
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockState = { tokenValid: true, pathAllowed: true, toctouAllowed: true };
    vi.mocked(consumeDownloadToken).mockClear();
    vi.mocked(consumeDownloadToken).mockReturnValue(true);
  });

  it('opens an authorized file and returns range metadata', async () => {
    const opened = await openAuthorizedDownload({
      token: 'token',
      clientId: 'client-1',
      action: 'P2P_FETCH',
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.totalSize).toBe(10);
    expect(opened.start).toBe(0);
    expect(opened.end).toBe(9);
    expect(opened.fileName).toBe('file.bin');
    expect(consumeDownloadToken).toHaveBeenCalledWith('token', 'client-1');
    await opened.handle.close();
  });

  it('rejects an invalid token before touching the path', async () => {
    mockState.tokenValid = false;
    mockState.tokenReason = 'TOKEN_EXPIRED';
    const opened = await openAuthorizedDownload({
      token: 'bad',
      clientId: 'client-1',
      action: 'P2P_FETCH',
    });
    expect(opened).toMatchObject({ ok: false, code: 'INVALID_TOKEN', message: 'TOKEN_EXPIRED' });
    expect(consumeDownloadToken).not.toHaveBeenCalled();
  });

  it('rejects a path outside the whitelist', async () => {
    mockState.pathAllowed = false;
    const opened = await openAuthorizedDownload({
      token: 'token',
      clientId: 'client-1',
      action: 'P2P_FETCH',
    });
    expect(opened).toMatchObject({ ok: false, code: 'PATH_FORBIDDEN' });
    expect(consumeDownloadToken).not.toHaveBeenCalled();
  });

  it('rejects when handle-level TOCTOU validation fails', async () => {
    mockState.toctouAllowed = false;
    const opened = await openAuthorizedDownload({
      token: 'token',
      clientId: 'client-1',
      action: 'P2P_FETCH',
    });
    expect(opened).toMatchObject({ ok: false, code: 'PATH_FORBIDDEN' });
  });

  it('rejects invalid ranges', async () => {
    const opened = await openAuthorizedDownload({
      token: 'token',
      clientId: 'client-1',
      rangeStart: 8,
      rangeEnd: 3,
      action: 'P2P_FETCH',
    });
    expect(opened).toMatchObject({ ok: false, code: 'INVALID_RANGE' });
  });
});
