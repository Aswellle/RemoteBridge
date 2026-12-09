import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { WSMessageType, encodeUploadChunkFrame } from '@remotebridge/shared';

// Captured state from mocked client
var sentMessages: any[] = [];
var jsonHandlers = new Map<string, (payload: any) => Promise<void> | void>();
var binaryHandlers = Array<(data: Buffer) => Promise<void> | void>();
var testUploadDir = '';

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

vi.mock('../src/main/db/client', () => ({
  default: {
    insertMessage: vi.fn(),
    upsertConnectedClient: vi.fn(),
  },
}));

vi.mock('../src/main/config/store', () => ({
  config: { getUploadPaths: vi.fn(() => null) },
  getDefaultUploadPaths: async () => ({
    images: path.join(testUploadDir, 'images'),
    videos: path.join(testUploadDir, 'videos'),
    documents: testUploadDir,
    archives: path.join(testUploadDir, 'archives'),
    markdown: path.join(testUploadDir, 'markdown'),
  }),
}));

import { setupMessageHandlers, resetUploadTransfersForTests } from '../src/main/ws-client/handlers';

async function dispatchBinary(frame: Buffer) {
  for (const handler of binaryHandlers) {
    await handler(frame);
  }
}

beforeAll(() => {
  testUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-handlers-test-'));
  setupMessageHandlers(() => null);
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 200));
  if (testUploadDir) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(testUploadDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
});

beforeEach(() => {
  sentMessages = [];
  jsonHandlers = new Map();
  binaryHandlers = [];
  resetUploadTransfersForTests();
  setupMessageHandlers(() => null);
});

describe('V2 Upload Binary Streaming — security & correctness (TST-H2)', () => {
  it('rejects a duplicate UPLOAD_START racing the async initialization', async () => {
    // 回归：查重通过到 uploadTransfers.set 之间隔着多个 await，
    // 并发同 uploadId 的两条 UPLOAD_START 此前都会通过检查并相互覆盖
    const uploadId = 'uid-race';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    const payload = {
      uploadId,
      fileName: 'race.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 10,
      clientId: 'c1',
      sessionId: 's1',
    };

    // 同时发起、不等待第一条完成
    const [first, second] = await Promise.all([
      startHandler!(payload),
      startHandler!(payload),
    ]);

    const errors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === uploadId,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].payload.code).toBe('DUPLICATE_UPLOAD_ID');

    // 第一条正常完成初始化（最终由 EOF/UPLOAD_END 提交，这里只验证无重复注册）
    void first;
    void second;
  });

  it('rejects invalid category, returns INVALID_CATEGORY', async () => {
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    await startHandler!({
      uploadId: 'uid-bad-cat',
      fileName: 'test.txt',
      mimeType: 'text/plain',
      category: 'illegal_category',
      totalSize: 10,
      clientId: 'c1',
      sessionId: 's1',
    });

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].type).toBe(WSMessageType.RESP_UPLOAD_ERROR);
    expect(sentMessages[0].payload.code).toBe('INVALID_CATEGORY');
  });

  it('strips directory traversal from fileName via path.basename', async () => {
    const uploadId = 'uid-traversal';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);

    await startHandler!({
      uploadId,
      fileName: '../../../etc/passwd',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 7,
      clientId: 'c1',
      sessionId: 's1',
    });

    // Send EOF chunk
    await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq: 0, eof: true }, Buffer.from('content')));

    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === uploadId,
    );
    expect(ack).toBeDefined();

    // savedPath must be within documents subdirectory, no '..' components
    const savedPath: string = ack.payload.savedPath;
    expect(savedPath).not.toContain('..');
    expect(savedPath.startsWith(path.resolve(testUploadDir))).toBe(true);

    // Actual saved file name should be path.basename('../../../etc/passwd') = 'passwd'
    expect(path.basename(savedPath)).toBe('passwd');
  });

  it('streams multi-chunk upload and reports exact byte count', async () => {
    const uid = 'uid-multichunk';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);

    await startHandler!({
      uploadId: uid,
      fileName: 'multi.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: 11,
      clientId: 'c1',
      sessionId: 's1',
    });

    const chunk0 = Buffer.from('hello ');
    const chunk1 = Buffer.from('world');

    await dispatchBinary(encodeUploadChunkFrame({ transferId: uid, seq: 0, eof: false }, chunk0));
    await dispatchBinary(encodeUploadChunkFrame({ transferId: uid, seq: 1, eof: true }, chunk1));

    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === uid,
    );
    expect(ack).toBeDefined();
    expect(ack.payload.fileSize).toBe(11); // 'hello world'.length
  });

  it('buffers chunks that arrive while UPLOAD_START is still initializing', async () => {
    // 回归：UPLOAD_START 的初始化要 await mkdir/sidecar/建流，而分块走另一条
    // 回调路径。初始化没完成时分块曾被当作“未知 transfer”丢弃，临时文件永远是
    // 0 字节，上传停在 0%。现在先按序暂存，登记完成后补写。
    const uid = 'uid-early-chunks';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    const endHandler = jsonHandlers.get(WSMessageType.UPLOAD_END);

    // 不 await 初始化，立刻灌分块和 UPLOAD_END
    const starting = startHandler!({
      uploadId: uid,
      fileName: 'early.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: 10,
      clientId: 'c1',
      sessionId: 's1',
    });
    for (const handler of binaryHandlers) {
      void handler(encodeUploadChunkFrame({ transferId: uid, seq: 0, eof: false }, Buffer.from('01234')));
      void handler(encodeUploadChunkFrame({ transferId: uid, seq: 1, eof: false }, Buffer.from('56789')));
    }
    await endHandler!({ uploadId: uid, clientId: 'c1', sessionId: 's1' });
    await starting;

    const sizeErrors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === uid,
    );
    expect(sizeErrors).toHaveLength(0);

    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === uid,
    );
    expect(ack).toBeDefined();
    expect(ack.payload.fileSize).toBe(10);
  });

  it('finalizes only after the queued chunks are written (UPLOAD_END ordering)', async () => {
    // 回归：ws 上 UPLOAD_END 是 JSON 帧、分块是二进制帧，两者回调互不排队。
    // 若 finalize 不等 chunkQueues，会在分块落盘前比对大小（actual=0 →
    // SIZE_MISMATCH），迟到的分块再写进已销毁的流（ERR_STREAM_DESTROYED）。
    const uid = 'uid-end-ordering';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    const endHandler = jsonHandlers.get(WSMessageType.UPLOAD_END);

    await startHandler!({
      uploadId: uid,
      fileName: 'ordering.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: 10,
      clientId: 'c1',
      sessionId: 's1',
    });

    // 不 await：模拟 ws 回调把二进制帧丢进队列后立刻收到 UPLOAD_END
    for (const handler of binaryHandlers) {
      void handler(encodeUploadChunkFrame({ transferId: uid, seq: 0, eof: false }, Buffer.from('01234')));
      void handler(encodeUploadChunkFrame({ transferId: uid, seq: 1, eof: false }, Buffer.from('56789')));
    }
    await endHandler!({ uploadId: uid, clientId: 'c1', sessionId: 's1' });

    const sizeErrors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === uid,
    );
    expect(sizeErrors).toHaveLength(0);

    const ack = sentMessages.find(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === uid,
    );
    expect(ack).toBeDefined();
    expect(ack.payload.fileSize).toBe(10);
  });

  it('rejects out-of-order chunks (sequence validation)', async () => {
    const uploadId = 'uid-oob';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);

    await startHandler!({
      uploadId,
      fileName: 'seq.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 100,
      clientId: 'c1',
      sessionId: 's1',
    });

    // Send chunk with wrong seq (skip seq 0)
    await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq: 1, eof: false }, Buffer.from('data')));

    // No ACK — chunk was rejected
    const acks = sentMessages.filter((m) => m.type === WSMessageType.RESP_UPLOAD_ACK);
    expect(acks).toHaveLength(0);
  });

  it('enforces per-file size cap on actual bytes (SEC-H1)', async () => {
    const uploadId = 'uid-overflow';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);

    await startHandler!({
      uploadId,
      fileName: 'overflow.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: 1, // attacker lies: claim tiny
      clientId: 'c1',
      sessionId: 's1',
    });

    // Stream 100MB+1 in 64MB chunks
    const chunk1 = Buffer.alloc(64 * 1024 * 1024, 0x61);
    const chunk2 = Buffer.alloc((100 * 1024 * 1024 + 1) - 64 * 1024 * 1024, 0x62);

    await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq: 0, eof: false }, chunk1));
    await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq: 1, eof: true }, chunk2));

    const quotaErrors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.code === 'QUOTA_EXCEEDED',
    );
    expect(quotaErrors.length).toBeGreaterThanOrEqual(1);

    const acks = sentMessages.filter((m) => m.type === WSMessageType.RESP_UPLOAD_ACK);
    expect(acks).toHaveLength(0);
  });
});
