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
  pauseUploadTransfer,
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

async function clientLeft(clientId = 'c1') {
  const handler = jsonHandlers.get(WSMessageType.CLIENT_LEFT);
  await handler!({ clientId, timestamp: Date.now() });
  // pauseUpload 关闭写流后再登记暂停记录（真实重连至少要 1s，这里等异步收尾）
  await new Promise((resolve) => setTimeout(resolve, 150));
}

async function resumeAs(uploadId: string, clientId = 'c1', sessionId = 's1') {
  const handler = jsonHandlers.get(WSMessageType.CMD_UPLOAD_RESUME);
  await handler!({ uploadId, clientId, sessionId });
}

async function cancelUpload(uploadId: string, clientId = 'c1', sessionId = 's1') {
  const handler = jsonHandlers.get(WSMessageType.UPLOAD_CANCEL);
  await handler!({ uploadId, reason: 'user_cancel', clientId, sessionId });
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

function errorFor(uploadId: string) {
  return sentMessages.find(
    (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === uploadId,
  );
}

function uploadsRoot() {
  return uploadPaths.documents;
}

function partFiles(): string[] {
  return fs.readdirSync(uploadsRoot()).filter((name) => name.endsWith('.part'));
}

beforeAll(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-upload-resume-'));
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

describe('upload resume', () => {
  it('pauses on client disconnect and resumes from the Host-written offset', async () => {
    const bytes = Buffer.alloc(300 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;

    await startUpload('uid-resume', 'large.bin', bytes.length, {
      resumable: true,
      digest: sha256(bytes),
    });
    await sendChunk('uid-resume', 0, false, bytes.subarray(0, CHUNK));

    await clientLeft();
    expect(partFiles()).toHaveLength(1);
    expect(errorFor('uid-resume')).toBeUndefined();

    await resumeAs('uid-resume');
    const info = reply('uid-resume');
    expect(info?.payload.error).toBeUndefined();
    expect(info?.payload.receivedBytes).toBe(CHUNK);
    expect(info?.payload.nextSeq).toBe(1);
    expect(info?.payload.totalSize).toBe(bytes.length);

    await sendChunk('uid-resume', 1, true, bytes.subarray(CHUNK));

    const saved = ack('uid-resume');
    expect(saved).toBeTruthy();
    // 续传会重新读取已落盘字节重建摘要，最终仍应匹配整份文件
    expect(fs.readFileSync(saved.payload.savedPath).equals(bytes)).toBe(true);
    expect(partFiles()).toEqual([]);
  });

  it('detects a hash mismatch after resuming', async () => {
    const bytes = Buffer.alloc(300 * 1024, 7);
    await startUpload('uid-resume-bad', 'bad.bin', bytes.length, {
      resumable: true,
      digest: sha256(Buffer.alloc(bytes.length, 8)),
    });
    await sendChunk('uid-resume-bad', 0, false, bytes.subarray(0, CHUNK));
    await clientLeft();
    await resumeAs('uid-resume-bad');
    await sendChunk('uid-resume-bad', 1, true, bytes.subarray(CHUNK));

    expect(errorFor('uid-resume-bad')?.payload.code).toBe('HASH_MISMATCH');
    expect(ack('uid-resume-bad')).toBeUndefined();
    expect(fs.readdirSync(uploadsRoot())).toEqual([]);
  });

  it('still cancels non-resumable uploads on disconnect', async () => {
    const bytes = Buffer.alloc(CHUNK, 1);
    await startUpload('uid-nonresume', 'n.bin', bytes.length);
    await sendChunk('uid-nonresume', 0, false, bytes.subarray(0, CHUNK));
    await clientLeft();

    expect(partFiles()).toEqual([]);
    expect(errorFor('uid-nonresume')?.payload.code).toBe('CANCELLED');
  });

  it('rejects a resume request from another client', async () => {
    const bytes = Buffer.alloc(CHUNK, 2);
    await startUpload('uid-owner', 'owner.bin', bytes.length, { resumable: true });
    await sendChunk('uid-owner', 0, false, bytes);
    await clientLeft();

    await resumeAs('uid-owner', 'other-client', 's1');
    expect(reply('uid-owner')?.payload.error).toBeTruthy();
    expect(partFiles()).toHaveLength(1);
  });

  it('deletes a paused temp file when the client cancels', async () => {
    const bytes = Buffer.alloc(CHUNK, 3);
    await startUpload('uid-cancel', 'cancel.bin', bytes.length, { resumable: true });
    await sendChunk('uid-cancel', 0, false, bytes);
    await clientLeft();
    expect(partFiles()).toHaveLength(1);

    await cancelUpload('uid-cancel');
    expect(partFiles()).toEqual([]);
  });

  it('reports a completed upload when the ACK was lost with the old connection', async () => {
    const bytes = Buffer.from('finished before disconnect');
    await startUpload('uid-done', 'done.txt', bytes.length, {
      resumable: true,
      digest: sha256(bytes),
    });
    await sendChunk('uid-done', 0, true, bytes);
    expect(ack('uid-done')).toBeTruthy();

    await resumeAs('uid-done');
    const info = reply('uid-done');
    expect(info?.payload.status).toBe('completed');
    expect(info?.payload.savedPath).toContain('done');
    expect(info?.payload.receivedBytes).toBe(bytes.length);
  });

  it('returns an error for an unknown upload id', async () => {
    await resumeAs('uid-missing');
    expect(reply('uid-missing')?.payload.error).toBeTruthy();
  });

  it('pauses from the P2P stop path and enforces upload ownership', async () => {
    const bytes = Buffer.from('p2p stop path');
    await startUpload('uid-p2p-stop', 'p2p.bin', bytes.length, { resumable: true });
    await sendChunk('uid-p2p-stop', 0, false, bytes);

    // 其他客户端的 STOP 不能暂停别人的上传
    await expect(pauseUploadTransfer('uid-p2p-stop', 'intruder', 's1')).resolves.toBeNull();
    const info = await pauseUploadTransfer('uid-p2p-stop', 'c1', 's1');
    expect(info).toMatchObject({
      status: 'paused',
      receivedBytes: bytes.length,
      nextSeq: 1,
      totalSize: bytes.length,
    });
    expect(partFiles()).toHaveLength(1);

    // 已暂停的任务再次暂停是幂等的
    await expect(pauseUploadTransfer('uid-p2p-stop', 'c1', 's1')).resolves.toMatchObject({
      status: 'paused',
      receivedBytes: bytes.length,
    });

    await resumeAs('uid-p2p-stop');
    const resumed = reply('uid-p2p-stop');
    expect(resumed?.payload.error).toBeUndefined();
    expect(resumed?.payload.receivedBytes).toBe(bytes.length);
    await sendChunk('uid-p2p-stop', 1, true, Buffer.alloc(0));
    expect(ack('uid-p2p-stop')).toBeTruthy();
  });
});
