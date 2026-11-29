import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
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

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function startUpload(
  uploadId: string,
  fileName: string,
  options: {
    totalSize: number;
    integrity?: unknown;
    conflictPolicy?: string;
    targetCategory?: string;
  },
) {
  const handler = jsonHandlers.get(WSMessageType.UPLOAD_START);
  await handler!({
    uploadId,
    fileName,
    mimeType: 'application/octet-stream',
    category: 'documents',
    targetCategory: options.targetCategory,
    conflictPolicy: options.conflictPolicy,
    totalSize: options.totalSize,
    integrity: options.integrity,
    clientId: 'c1',
    sessionId: 's1',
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
  if (bytes.length === 0) {
    await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq: 0, eof: true }, Buffer.alloc(0)));
  }
}

function uploadsRoot() {
  return uploadPaths.documents;
}

function findAck(uploadId: string) {
  return sentMessages.find(
    (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === uploadId,
  );
}

function findError(uploadId: string) {
  return sentMessages.find(
    (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === uploadId,
  );
}

beforeAll(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-upload-integrity-'));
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

describe('upload SHA-256 integrity', () => {
  it('commits the file when the declared digest matches', async () => {
    const bytes = Buffer.from('hello integrity');
    await startUpload('uid-hash-ok', 'ok.txt', {
      totalSize: bytes.length,
      integrity: { algorithm: 'sha256', digest: sha256(bytes) },
    });
    await sendFileBytes('uid-hash-ok', bytes);

    const ack = findAck('uid-hash-ok');
    expect(ack).toBeTruthy();
    expect(fs.readFileSync(ack.payload.savedPath, 'utf8')).toBe('hello integrity');
  });

  it('discards the temp file and reports HASH_MISMATCH when the digest does not match', async () => {
    const bytes = Buffer.from('tampered content');
    await startUpload('uid-hash-bad', 'bad.txt', {
      totalSize: bytes.length,
      integrity: { algorithm: 'sha256', digest: sha256(Buffer.from('something else')) },
    });
    await sendFileBytes('uid-hash-bad', bytes);

    const error = findError('uid-hash-bad');
    expect(error?.payload.code).toBe('HASH_MISMATCH');
    expect(findAck('uid-hash-bad')).toBeUndefined();
    expect(fs.readdirSync(uploadsRoot())).toEqual([]);
  });

  it('verifies hashes across multiple chunks', async () => {
    const bytes = Buffer.alloc(700 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    await startUpload('uid-hash-multi', 'multi.bin', {
      totalSize: bytes.length,
      integrity: { algorithm: 'sha256', digest: sha256(bytes) },
    });
    await sendFileBytes('uid-hash-multi', bytes);

    const ack = findAck('uid-hash-multi');
    expect(ack).toBeTruthy();
    expect(sha256(fs.readFileSync(ack.payload.savedPath))).toBe(sha256(bytes));
  });

  it('accepts the empty-file digest', async () => {
    const bytes = Buffer.alloc(0);
    await startUpload('uid-hash-empty', 'empty.bin', {
      totalSize: 0,
      integrity: { algorithm: 'sha256', digest: sha256(bytes) },
    });
    await sendFileBytes('uid-hash-empty', bytes);

    const ack = findAck('uid-hash-empty');
    expect(ack).toBeTruthy();
    expect(fs.statSync(ack.payload.savedPath).size).toBe(0);
  });

  it('normalizes an uppercase digest', async () => {
    const bytes = Buffer.from('case-insensitive');
    await startUpload('uid-hash-upper', 'upper.txt', {
      totalSize: bytes.length,
      integrity: { algorithm: 'sha256', digest: sha256(bytes).toUpperCase() },
    });
    await sendFileBytes('uid-hash-upper', bytes);
    expect(findAck('uid-hash-upper')).toBeTruthy();
  });

  it('keeps working when the client declares no integrity (backward compatible)', async () => {
    const bytes = Buffer.from('no declaration');
    await startUpload('uid-hash-none', 'none.txt', { totalSize: bytes.length });
    await sendFileBytes('uid-hash-none', bytes);
    expect(findAck('uid-hash-none')).toBeTruthy();
  });

  it('rejects a malformed integrity declaration before creating the temp file', async () => {
    await startUpload('uid-hash-invalid', 'invalid.txt', {
      totalSize: 3,
      integrity: { algorithm: 'md5', digest: 'abc' },
    });

    const error = findError('uid-hash-invalid');
    expect(error?.payload.code).toBe('INVALID_INTEGRITY');
    expect(fs.readdirSync(uploadsRoot())).toEqual([]);
  });
});
