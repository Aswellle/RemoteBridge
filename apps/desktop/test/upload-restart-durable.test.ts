import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WSMessageType, encodeUploadChunkFrame } from '@remotebridge/shared';

var jsonHandlers = new Map<string, (payload: any) => Promise<void> | void>();
var binaryHandlers: Array<(data: Buffer) => Promise<void> | void> = [];
var uploadPaths: Record<string, string>;
var rootDir = '';

vi.mock('../src/main/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/main/ws-client/client', () => ({
  getRelayClient: () => ({
    on: (type: string, handler: (payload: any) => Promise<void> | void) => {
      jsonHandlers.set(type, handler);
    },
    onBinary: (handler: (data: Buffer) => Promise<void> | void) => {
      binaryHandlers.push(handler);
    },
    send: () => true,
    sendRaw: () => true,
  }),
}));

vi.mock('../src/main/db/client', () => {
  const db = {
    insertMessage: vi.fn(() => {}),
    upsertConnectedClient: vi.fn(() => {}),
  };
  return { db, default: db, getSqlite: () => { throw new Error('no sqlite in tests'); } };
});

vi.mock('../src/main/config/store', () => ({
  config: { getUploadPaths: vi.fn(() => uploadPaths) },
  getDefaultUploadPaths: async () => uploadPaths,
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  Notification: { isSupported: () => false },
}));

import {
  pauseUploadTransfer,
  resetUploadTransfersForTests,
  restorePausedUploadsFromDisk,
  setupMessageHandlers,
} from '../src/main/ws-client/handlers';
import { TransferJournal } from '../src/main/transfer/journal';
import { setTransferJournalForTests } from '../src/main/transfer/journal-instance';

const CHUNK = 256 * 1024;

function buildPaths(base: string): Record<string, string> {
  return {
    images: path.join(base, 'images'),
    videos: path.join(base, 'videos'),
    documents: path.join(base, 'documents'),
    archives: path.join(base, 'archives'),
    markdown: path.join(base, 'markdown'),
  };
}

async function dispatchBinary(frame: Buffer): Promise<void> {
  for (const handler of binaryHandlers) {
    await handler(frame);
  }
}

function docsDir(): string {
  return uploadPaths.documents;
}

function partFiles(): string[] {
  return fs.readdirSync(docsDir()).filter((name) => name.endsWith('.part'));
}

function sidecarFiles(): string[] {
  return fs.readdirSync(docsDir()).filter((name) => name.endsWith('.json'));
}

async function startUpload(uploadId: string, fileName: string, totalSize: number) {
  const start = jsonHandlers.get(WSMessageType.UPLOAD_START);
  expect(start).toBeDefined();
  await start!({
    uploadId,
    fileName,
    mimeType: 'application/octet-stream',
    category: 'documents',
    totalSize,
    resumable: true,
    clientId: 'client-1',
    sessionId: 'session-1',
  });
}

describe('upload restart recovery from journal', () => {
  let journal: TransferJournal;
  let db: Database.Database;

  beforeAll(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-upload-durable-'));
  });

  beforeEach(() => {
    jsonHandlers = new Map();
    binaryHandlers = [];
    resetUploadTransfersForTests();
    uploadPaths = buildPaths(fs.mkdtempSync(path.join(rootDir, 'case-')));
    fs.mkdirSync(uploadPaths.documents, { recursive: true });
    db = new Database(':memory:');
    journal = new TransferJournal(db);
    setTransferJournalForTests(journal);
    setupMessageHandlers(() => null);
  });

  afterAll(async () => {
    setTransferJournalForTests(null);
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('truncates the temp file to the journal durable offset on restore', async () => {
    const uploadId = 'durable-1';
    const data = Buffer.alloc(CHUNK * 2, 5);
    await startUpload(uploadId, 'durable.bin', data.length);

    await dispatchBinary(encodeUploadChunkFrame(
      { transferId: uploadId, seq: 0, eof: false },
      Buffer.from(data.subarray(0, CHUNK)),
    ));
    const snapshot = await pauseUploadTransfer(uploadId, 'client-1', 'session-1');
    expect(snapshot).toMatchObject({ status: 'paused', receivedBytes: CHUNK });

    const record = journal.get(uploadId);
    expect(record?.durableOffset).toBe(CHUNK);

    // 模拟崩溃前写进内核缓冲、从未 fsync 的尾部字节
    const [part] = partFiles();
    const partPath = path.join(docsDir(), part);
    fs.appendFileSync(partPath, Buffer.alloc(4096, 9));
    expect(fs.statSync(partPath).size).toBe(CHUNK + 4096);

    resetUploadTransfersForTests();
    expect(await restorePausedUploadsFromDisk()).toBe(1);

    // 未落盘的尾部被丢弃，续传点回到 durableOffset
    expect(fs.statSync(partPath).size).toBe(CHUNK);
    expect(partFiles()).toHaveLength(1);
    expect(sidecarFiles()).toHaveLength(1);
  });

  it('resumes from the truncated offset and keeps the digest consistent', async () => {
    const uploadId = 'durable-2';
    const data = Buffer.alloc(CHUNK * 2, 6);
    await startUpload(uploadId, 'durable2.bin', data.length);

    await dispatchBinary(encodeUploadChunkFrame(
      { transferId: uploadId, seq: 0, eof: false },
      Buffer.from(data.subarray(0, CHUNK)),
    ));
    await pauseUploadTransfer(uploadId, 'client-1', 'session-1');

    const [part] = partFiles();
    const partPath = path.join(docsDir(), part);
    fs.appendFileSync(partPath, Buffer.alloc(2048, 1));

    resetUploadTransfersForTests();
    expect(await restorePausedUploadsFromDisk()).toBe(1);

    const resume = jsonHandlers.get(WSMessageType.CMD_UPLOAD_RESUME);
    await resume!({ uploadId, clientId: 'client-1', sessionId: 'session-1' });

    // 重启恢复后 seq 由 Host 重新告知为 0，客户端从 0 继续编号
    await dispatchBinary(encodeUploadChunkFrame(
      { transferId: uploadId, seq: 0, eof: true },
      Buffer.from(data.subarray(CHUNK)),
    ));

    const end = jsonHandlers.get(WSMessageType.UPLOAD_END);
    await end!({ uploadId });

    const saved = journal.get(uploadId);
    expect(saved?.state).toBe('completed');
    expect(fs.readFileSync(saved!.finalPath!).equals(data)).toBe(true);
    expect(partFiles()).toEqual([]);
  });

  it('falls back to the file size when the journal has no checkpoint yet', async () => {
    const uploadId = 'durable-3';
    const data = Buffer.alloc(CHUNK, 4);
    await startUpload(uploadId, 'fallback.bin', data.length * 2);

    await dispatchBinary(encodeUploadChunkFrame(
      { transferId: uploadId, seq: 0, eof: false },
      Buffer.from(data),
    ));
    await pauseUploadTransfer(uploadId, 'client-1', 'session-1');

    // 从未检查点：durableOffset 为 0，Journal 不比磁盘信息更多
    const record = journal.get(uploadId)!;
    journal.delete(uploadId);
    journal.begin({ ...record, durableOffset: 0, receivedOffset: 0, nextExpectedSeq: 0 });

    resetUploadTransfersForTests();
    expect(await restorePausedUploadsFromDisk()).toBe(1);

    const [part] = partFiles();
    expect(fs.statSync(path.join(docsDir(), part)).size).toBe(CHUNK);
  });

  it('ignores the journal entry when the recorded temp path no longer matches', async () => {
    const uploadId = 'durable-4';
    const data = Buffer.alloc(CHUNK, 8);
    await startUpload(uploadId, 'mismatch.bin', data.length * 2);

    await dispatchBinary(encodeUploadChunkFrame(
      { transferId: uploadId, seq: 0, eof: false },
      Buffer.from(data),
    ));
    await pauseUploadTransfer(uploadId, 'client-1', 'session-1');

    const record = journal.get(uploadId)!;
    journal.delete(uploadId);
    journal.begin({ ...record, tempPath: path.join(docsDir(), 'other-file.part'), durableOffset: 1024 });

    resetUploadTransfersForTests();
    expect(await restorePausedUploadsFromDisk()).toBe(1);

    const [part] = partFiles();
    expect(fs.statSync(path.join(docsDir(), part)).size).toBe(CHUNK);
  });
});
