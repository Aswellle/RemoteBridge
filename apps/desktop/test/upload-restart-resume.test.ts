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

import {
  setupMessageHandlers,
  resetUploadTransfersForTests,
  restorePausedUploadsFromDisk,
} from '../src/main/ws-client/handlers';

const CHUNK = 256 * 1024;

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
  totalSize: number,
  options: { resumable?: boolean; digest?: string } = {},
) {
  const handler = jsonHandlers.get(WSMessageType.UPLOAD_START);
  await handler!({
    uploadId,
    fileName,
    mimeType: 'application/octet-stream',
    category: 'documents',
    conflictPolicy: 'rename',
    totalSize,
    resumable: options.resumable,
    integrity: options.digest ? { algorithm: 'sha256', digest: options.digest } : undefined,
    clientId: 'c1',
    sessionId: 's1',
  });
}

async function sendChunk(uploadId: string, seq: number, eof: boolean, data: Buffer) {
  await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq, eof }, data));
}

async function resumeAs(uploadId: string) {
  const handler = jsonHandlers.get(WSMessageType.CMD_UPLOAD_RESUME);
  await handler!({ uploadId, clientId: 'c1', sessionId: 's1' });
}

function reply(uploadId: string) {
  return sentMessages.find(
    (m) => m.type === WSMessageType.RESP_UPLOAD_RESUME && m.payload.uploadId === uploadId,
  );
}

function ack(uploadId: string) {
  return sentMessages.find(
    (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === uploadId,
  );
}

function uploadsRoot() {
  return uploadPaths.documents;
}

function sidecars(): string[] {
  return fs.readdirSync(uploadsRoot()).filter((name) => name.endsWith('.json'));
}

function parts(): string[] {
  return fs.readdirSync(uploadsRoot()).filter((name) => name.endsWith('.part'));
}

/** 模拟 Host 进程崩溃：内存状态清空，临时文件与 sidecar 留在磁盘 */
async function simulateHostRestart() {
  resetUploadTransfersForTests();
  await new Promise((resolve) => setTimeout(resolve, 100));
}

beforeAll(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-upload-restart-'));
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

describe('upload restart recovery', () => {
  it('restores a paused upload from disk and resumes it after a Host restart', async () => {
    const bytes = Buffer.alloc(300 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;

    await startUpload('uid-restart', 'large.bin', bytes.length, {
      resumable: true,
      digest: sha256(bytes),
    });
    await sendChunk('uid-restart', 0, false, bytes.subarray(0, CHUNK));
    expect(sidecars()).toHaveLength(1);

    await simulateHostRestart();
    expect(await restorePausedUploadsFromDisk()).toBe(1);

    await resumeAs('uid-restart');
    const info = reply('uid-restart');
    expect(info?.payload.error).toBeUndefined();
    expect(info?.payload.receivedBytes).toBe(CHUNK);
    // 重启后 seq 重新对齐，由 Host 告知客户端从 0 开始
    expect(info?.payload.nextSeq).toBe(0);

    await sendChunk('uid-restart', 0, true, bytes.subarray(CHUNK));

    const saved = ack('uid-restart');
    expect(saved).toBeTruthy();
    expect(fs.readFileSync(saved.payload.savedPath).equals(bytes)).toBe(true);
    expect(parts()).toEqual([]);
    expect(sidecars()).toEqual([]);
  });

  it('drops sidecars and temp files older than the resume TTL', async () => {
    const bytes = Buffer.alloc(CHUNK, 1);
    await startUpload('uid-stale', 'stale.bin', bytes.length, { resumable: true });
    await sendChunk('uid-stale', 0, false, bytes);
    await simulateHostRestart();

    const old = new Date(Date.now() - 11 * 60 * 1000);
    for (const name of parts()) {
      fs.utimesSync(path.join(uploadsRoot(), name), old, old);
    }

    expect(await restorePausedUploadsFromDisk()).toBe(0);
    expect(parts()).toEqual([]);
    expect(sidecars()).toEqual([]);
  });

  it('does not write recovery metadata for non-resumable uploads', async () => {
    const bytes = Buffer.alloc(CHUNK, 2);
    await startUpload('uid-nonres', 'nonres.bin', bytes.length);
    await sendChunk('uid-nonres', 0, false, bytes);
    expect(sidecars()).toEqual([]);
    expect(parts()).toHaveLength(1);
  });

  it('removes malformed sidecar files without restoring anything', async () => {
    fs.writeFileSync(
      path.join(uploadsRoot(), '.rb-upload-broken.json'),
      '{not valid json',
      { mode: 0o600 },
    );
    expect(await restorePausedUploadsFromDisk()).toBe(0);
    expect(sidecars()).toEqual([]);
  });
});
