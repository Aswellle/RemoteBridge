import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { WSMessageType, encodeUploadChunkFrame } from '@remotebridge/shared';

interface TestUploadPaths {
  images: string;
  videos: string;
  documents: string;
  archives: string;
  markdown: string;
}

// Isolated module state for upload conflict/preflight tests
var sentMessages: any[] = [];
var jsonHandlers = new Map<string, (payload: any) => Promise<void> | void>();
var binaryHandlers: Array<(data: Buffer) => Promise<void> | void> = [];
var uploadPaths: TestUploadPaths;
var rootDir = '';

vi.mock('../src/main/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron', () => ({
  BrowserWindow: class {
    webContents = { send: vi.fn() };
  },
  Notification: class {
    static isSupported() { return false; }
    show() {}
  },
}));

vi.mock('../src/main/ws-client/client', () => ({
  getRelayClient: () => ({
    on: (type: string, handler: (payload: any) => Promise<void> | void) => {
      jsonHandlers.set(type, handler);
    },
    onBinary: (handler: (data: Buffer) => Promise<void> | void) => {
      binaryHandlers.push(handler);
    },
    send: (msg: any) => { sentMessages.push(msg); return true; },
    isConnected: () => true,
  }),
}));

vi.mock('../src/main/db/client', () => {
  const db = {
    insertMessage: vi.fn(() => {}),
    upsertConnectedClient: vi.fn(() => {}),
  };
  return { db, default: db };
});

vi.mock('../src/main/config/store', () => ({
  config: { getUploadPaths: vi.fn(() => uploadPaths) },
  getDefaultUploadPaths: async () => uploadPaths,
}));

import { setupMessageHandlers, resetUploadTransfersForTests } from '../src/main/ws-client/handlers';

async function dispatchBinary(frame: Buffer) {
  for (const handler of binaryHandlers) {
    await handler(frame);
  }
}

function buildPaths(base: string): TestUploadPaths {
  return {
    images: path.join(base, 'images'),
    videos: path.join(base, 'videos'),
    documents: path.join(base, 'documents'),
    archives: path.join(base, 'archives'),
    markdown: path.join(base, 'markdown'),
  };
}

async function startUpload(
  uploadId: string,
  fileName: string,
  options: {
    category?: string;
    targetCategory?: string;
    conflictPolicy?: string;
    totalSize: number;
    clientId?: string;
    sessionId?: string;
  },
) {
  const handler = jsonHandlers.get(WSMessageType.UPLOAD_START);
  await handler!({
    uploadId,
    fileName,
    mimeType: 'text/plain',
    category: options.category ?? 'documents',
    targetCategory: options.targetCategory,
    conflictPolicy: options.conflictPolicy,
    totalSize: options.totalSize,
    clientId: options.clientId ?? 'c1',
    sessionId: options.sessionId ?? 's1',
  });
}

async function sendFileBytes(uploadId: string, bytes: Buffer) {
  const chunkSize = 256 * 1024;
  let seq = 0;
  let offset = 0;
  while (offset < bytes.length) {
    const end = Math.min(offset + chunkSize, bytes.length);
    const isEof = end >= bytes.length;
    await dispatchBinary(encodeUploadChunkFrame({
      transferId: uploadId,
      seq,
      eof: isEof,
    }, bytes.subarray(offset, end)));
    offset = end;
    seq++;
  }
  // 0 字节文件：需要一帧空数据 EOF 才会触发 finalize
  if (bytes.length === 0) {
    await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq: 0, eof: true }, Buffer.alloc(0)));
  }
}

function uploadsRoot() {
  return uploadPaths.documents;
}

beforeAll(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-upload-conflict-'));
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (rootDir) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(rootDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

beforeEach(() => {
  sentMessages = [];
  jsonHandlers = new Map();
  binaryHandlers = [];
  resetUploadTransfersForTests();
  uploadPaths = buildPaths(fs.mkdtempSync(path.join(rootDir, 'case-')));
  fs.mkdirSync(uploadPaths.documents, { recursive: true });
  setupMessageHandlers(() => null);
});

describe('upload conflict policy', () => {
  it('rename keeps both files and saves the new one under a unique name', async () => {
    fs.writeFileSync(path.join(uploadsRoot(), 'report.txt'), 'old');
    await startUpload('uid-rename', 'report.txt', { conflictPolicy: 'rename', totalSize: 3 });
    await sendFileBytes('uid-rename', Buffer.from('new'));

    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === 'uid-rename',
    );
    expect(ack).toBeTruthy();
    expect(path.basename(ack.payload.savedPath)).toBe('report (1).txt');
    expect(fs.readFileSync(path.join(uploadsRoot(), 'report.txt'), 'utf8')).toBe('old');
    expect(fs.readFileSync(path.join(uploadsRoot(), 'report (1).txt'), 'utf8')).toBe('new');
  });

  it('overwrite replaces the existing file without creating a duplicate', async () => {
    fs.writeFileSync(path.join(uploadsRoot(), 'report.txt'), 'old');
    await startUpload('uid-overwrite', 'report.txt', { conflictPolicy: 'overwrite', totalSize: 5 });
    await sendFileBytes('uid-overwrite', Buffer.from('newer'));

    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === 'uid-overwrite',
    );
    expect(ack).toBeTruthy();
    expect(path.basename(ack.payload.savedPath)).toBe('report.txt');
    expect(fs.readFileSync(path.join(uploadsRoot(), 'report.txt'), 'utf8')).toBe('newer');
    expect(fs.readdirSync(uploadsRoot()).filter((name) => name.endsWith('.txt'))).toEqual(['report.txt']);
  });

  it('skip rejects before any bytes are written when the target already exists', async () => {
    fs.writeFileSync(path.join(uploadsRoot(), 'report.txt'), 'old');
    await startUpload('uid-skip', 'report.txt', { conflictPolicy: 'skip', totalSize: 3 });

    const error = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-skip',
    );
    expect(error?.payload.code).toBe('UPLOAD_SKIPPED');
    expect(sentMessages.some((m) => m.type === WSMessageType.RESP_UPLOAD_ACK)).toBe(false);
    expect(fs.readdirSync(uploadsRoot())).toEqual(['report.txt']);
  });

  it('skip also wins when the file appears after UPLOAD_START', async () => {
    await startUpload('uid-skip-race', 'report.txt', { conflictPolicy: 'skip', totalSize: 3 });
    // 模拟预检之后、提交之前另一客户端写入同名文件
    fs.writeFileSync(path.join(uploadsRoot(), 'report.txt'), 'old');
    await sendFileBytes('uid-skip-race', Buffer.from('new'));

    const error = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-skip-race',
    );
    expect(error?.payload.code).toBe('UPLOAD_SKIPPED');
    expect(fs.readFileSync(path.join(uploadsRoot(), 'report.txt'), 'utf8')).toBe('old');
    expect(fs.readdirSync(uploadsRoot())).toEqual(['report.txt']);
  });

  it('falls back to rename when no policy is supplied (old clients)', async () => {
    fs.writeFileSync(path.join(uploadsRoot(), 'report.txt'), 'old');
    await startUpload('uid-default', 'report.txt', { totalSize: 3 });
    await sendFileBytes('uid-default', Buffer.from('new'));

    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === 'uid-default',
    );
    expect(path.basename(ack.payload.savedPath)).toBe('report (1).txt');
  });

  it('honours an explicit targetCategory instead of the file category', async () => {
    await startUpload('uid-target', 'photo.jpg', {
      category: 'images',
      targetCategory: 'documents',
      totalSize: 4,
    });
    await sendFileBytes('uid-target', Buffer.from('data'));

    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === 'uid-target',
    );
    expect(ack.payload.savedPath).toBe(path.join(uploadPaths.documents, 'photo.jpg'));
    expect(fs.existsSync(path.join(uploadPaths.images, 'photo.jpg'))).toBe(false);
  });

  it('rejects an unknown target category', async () => {
    await startUpload('uid-bad-target', 'a.txt', {
      targetCategory: 'secrets',
      totalSize: 1,
    });
    const error = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-bad-target',
    );
    expect(error?.payload.code).toBe('INVALID_TARGET_CATEGORY');
  });

  it('rejects an unknown conflict policy', async () => {
    await startUpload('uid-bad-policy', 'a.txt', {
      conflictPolicy: 'replace-everything',
      totalSize: 1,
    });
    const error = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-bad-policy',
    );
    expect(error?.payload.code).toBe('INVALID_CONFLICT_POLICY');
  });
});

describe('upload target listing and precheck', () => {
  it('lists the configured upload directories', async () => {
    const handler = jsonHandlers.get(WSMessageType.CMD_LIST_UPLOAD_TARGETS);
    await handler!({ requestId: 'req-1', clientId: 'c1', sessionId: 's1' });

    const response = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_TARGETS && m.payload.requestId === 'req-1',
    );
    expect(response).toBeTruthy();
    expect(response.payload.targets.map((target: any) => target.category)).toEqual([
      'images', 'videos', 'documents', 'archives', 'markdown',
    ]);
    expect(response.payload.clientId).toBe('c1');
    expect(response.payload.sessionId).toBe('s1');
  });

  it('prechecks an existing file and suggests a free name without creating anything', async () => {
    fs.writeFileSync(path.join(uploadsRoot(), 'report.txt'), 'old');
    const before = fs.readdirSync(uploadsRoot());

    const handler = jsonHandlers.get(WSMessageType.CMD_UPLOAD_PRECHECK);
    await handler!({
      requestId: 'req-2',
      fileName: 'report.txt',
      category: 'documents',
      clientId: 'c1',
      sessionId: 's1',
    });

    const response = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_PRECHECK && m.payload.requestId === 'req-2',
    );
    expect(response?.payload).toMatchObject({
      exists: true,
      suggestedName: 'report (1).txt',
      clientId: 'c1',
      sessionId: 's1',
    });
    expect(fs.readdirSync(uploadsRoot())).toEqual(before);
  });

  it('precheck reports no conflict when the target does not exist', async () => {
    const handler = jsonHandlers.get(WSMessageType.CMD_UPLOAD_PRECHECK);
    await handler!({
      requestId: 'req-3',
      fileName: 'missing.txt',
      category: 'documents',
      targetCategory: 'archives',
      clientId: 'c1',
      sessionId: 's1',
    });

    const response = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_PRECHECK && m.payload.requestId === 'req-3',
    );
    expect(response?.payload.exists).toBe(false);
    expect(response?.payload.suggestedName).toBeUndefined();
  });
});

describe('host-confirmed upload progress', () => {
  it('reports bytes after the Host writes them, before the final ACK', async () => {
    await startUpload('uid-progress', 'p.bin', { totalSize: 10 });
    expect(sentMessages.some((m) => m.type === WSMessageType.RESP_UPLOAD_PROGRESS)).toBe(false);

    await dispatchBinary(encodeUploadChunkFrame({ transferId: 'uid-progress', seq: 0, eof: false }, Buffer.alloc(4)));
    const progress = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_PROGRESS && m.payload.uploadId === 'uid-progress',
    );
    expect(progress?.payload).toMatchObject({ receivedBytes: 4, totalSize: 10 });

    await dispatchBinary(encodeUploadChunkFrame({ transferId: 'uid-progress', seq: 1, eof: true }, Buffer.alloc(6)));
    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === 'uid-progress',
    );
    expect(ack?.payload.fileSize).toBe(10);
  });
});
