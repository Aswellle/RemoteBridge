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
  resetUploadTransfersForTests,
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

describe('upload checkpoint journal', () => {
  let journal: TransferJournal;
  let db: Database.Database;

  beforeAll(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-upload-checkpoint-'));
    uploadPaths = buildPaths(rootDir);
  });

  beforeEach(() => {
    jsonHandlers = new Map();
    binaryHandlers = [];
    resetUploadTransfersForTests();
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

  it('records a completed transfer with durable offsets in the journal', async () => {
    const uploadId = 'journal-upload-1';
    const data = Buffer.alloc(CHUNK + 1024, 7);
    const start = jsonHandlers.get(WSMessageType.UPLOAD_START);
    expect(start).toBeDefined();
    await start!({
      uploadId,
      fileName: 'checkpoint.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: data.length,
      resumable: true,
      clientId: 'client-1',
      sessionId: 'session-1',
    });

    let seq = 0;
    for (let offset = 0; offset < data.length; offset += CHUNK) {
      const slice = data.subarray(offset, Math.min(offset + CHUNK, data.length));
      const eof = offset + slice.length >= data.length;
      await dispatchBinary(encodeUploadChunkFrame(
        { transferId: uploadId, seq, eof },
        Buffer.from(slice),
      ));
      seq++;
    }

    const end = jsonHandlers.get(WSMessageType.UPLOAD_END);
    await end!({ uploadId });

    const record = journal.get(uploadId);
    expect(record).toMatchObject({
      transferId: uploadId,
      state: 'completed',
      totalSize: data.length,
      receivedOffset: data.length,
      durableOffset: data.length,
      nextExpectedSeq: seq,
      ownerDeviceId: 'client-1',
      sessionId: 'session-1',
    });
    expect(record?.finalPath).toBeTruthy();
    expect(fs.existsSync(record!.finalPath!)).toBe(true);
    expect(fs.statSync(record!.finalPath!).size).toBe(data.length);
  });

  it('keeps a paused transfer resumable after the stream is synced', async () => {
    const uploadId = 'journal-upload-2';
    const data = Buffer.alloc(CHUNK, 3);
    const start = jsonHandlers.get(WSMessageType.UPLOAD_START);
    await start!({
      uploadId,
      fileName: 'paused.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: data.length * 2,
      resumable: true,
      clientId: 'client-1',
      sessionId: 'session-1',
    });

    await dispatchBinary(encodeUploadChunkFrame(
      { transferId: uploadId, seq: 0, eof: false },
      data,
    ));

    // 模拟通道断开：Host 暂停上传，保留临时文件与恢复点
    const { pauseUploadTransfer } = await import('../src/main/ws-client/handlers');
    const snapshot = await pauseUploadTransfer(uploadId, 'client-1', 'session-1');
    expect(snapshot).toMatchObject({ status: 'paused', receivedBytes: data.length });

    const record = journal.get(uploadId);
    expect(record).toMatchObject({
      state: 'paused',
      receivedOffset: data.length,
      durableOffset: data.length,
      nextExpectedSeq: 1,
    });
    expect(journal.listResumable('client-1').map((r) => r.transferId)).toContain(uploadId);
  });
});
