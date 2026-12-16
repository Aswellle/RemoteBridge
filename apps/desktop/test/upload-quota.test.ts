import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { WSMessageType, encodeUploadChunkFrame } from '@remotebridge/shared';

// Isolated module state for V2 upload quota tests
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

vi.mock('../src/main/db/client', () => {
  const db = {
    insertMessage: vi.fn(() => {}),
    upsertConnectedClient: vi.fn(() => {}),
  };
  return { db, default: db };
});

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

// 100 MB + 1 byte — one byte over the per-file cap.
const OVER_FILE_CAP = 100 * 1024 * 1024 + 1;

async function dispatchBinary(frame: Buffer) {
  for (const handler of binaryHandlers) {
    await handler(frame);
  }
}

beforeAll(() => {
  testUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-upload-quota-'));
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

/**
 * abortUploadTransfer 在 unlink/清理 sidecar 之后才发送错误消息，
 * 文件系统慢时固定 sleep 不够；这里轮询等待直到条件成立或超时。
 */
async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('V2 Upload Quota (PH1 / SEC-H1)', () => {
  it('rejects upload when accumulated bytes exceed the 100 MB per-file cap', async () => {
    const uploadId = 'uid-over-cap';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);

    await startHandler!({
      uploadId,
      fileName: 'huge.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: 1, // attacker lies: claim it's tiny
      clientId: 'c1',
      sessionId: 's1',
    });

    // Stream chunks that total > 100 MB
    const chunkSize = 64 * 1024 * 1024; // 64 MB each
    const chunk1 = Buffer.alloc(chunkSize, 0x61);
    const chunk2 = Buffer.alloc(OVER_FILE_CAP - chunkSize + 1, 0x62);

    await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq: 0, eof: false }, chunk1));
    await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq: 1, eof: true }, chunk2));

    const quotaErrors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.code === 'QUOTA_EXCEEDED',
    );
    expect(quotaErrors.length).toBeGreaterThanOrEqual(1);

    // No ACK must be emitted — the file was never persisted
    const acks = sentMessages.filter((m) => m.type === WSMessageType.RESP_UPLOAD_ACK);
    expect(acks).toHaveLength(0);
  });

  it('accepts upload at exactly the 100 MB boundary', async () => {
    const uploadId = 'uid-exact-cap';
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);

    const exactSize = 100 * 1024 * 1024;
    await startHandler!({
      uploadId,
      fileName: 'exact.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: exactSize,
      clientId: 'c1',
      sessionId: 's1',
    });

    // Send in 256KB chunks
    const CHUNK = 256 * 1024;
    let seq = 0;
    let offset = 0;
    while (offset < exactSize) {
      const end = Math.min(offset + CHUNK, exactSize);
      const chunk = Buffer.alloc(end - offset, 0x63);
      const isEof = end >= exactSize;
      await dispatchBinary(encodeUploadChunkFrame({ transferId: uploadId, seq, eof: isEof }, chunk));
      offset = end;
      seq++;
    }

    const acks = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ACK && m.payload.uploadId === uploadId,
    );
    expect(acks).toHaveLength(1);
    expect(acks[0].payload.fileSize).toBe(exactSize);
  }, 30_000); // writes 100 MB to disk: allow for slow CI disks under parallel load

  it('rejects UPLOAD_START when totalSize is exactly 100 MB + 1 byte', async () => {
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);

    const overSize = 100 * 1024 * 1024 + 1;
    await startHandler!({
      uploadId: 'uid-one-byte-over-cap',
      fileName: 'over.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: overSize,
      clientId: 'c1',
      sessionId: 's1',
    });

    const errors = sentMessages.filter(
      (m) =>
        m.type === WSMessageType.RESP_UPLOAD_ERROR &&
        m.payload.uploadId === 'uid-one-byte-over-cap' &&
        m.payload.code === 'INVALID_UPLOAD_SIZE',
    );
    expect(errors).toHaveLength(1);
  });

  it('rejects UPLOAD_START when totalSize exceeds MAX_FILE_BYTES but chunk stream stays within cap', async () => {
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    // totalSize over cap → rejected immediately at UPLOAD_START
    const overSize = 100 * 1024 * 1024 + 1;
    await startHandler!({
      uploadId: 'uid-total-over',
      fileName: 'over.bin',
      mimeType: 'application/octet-stream',
      category: 'documents',
      totalSize: overSize,
      clientId: 'c1',
      sessionId: 's1',
    });
    const startErrors = sentMessages.filter(
      (m) =>
        m.type === WSMessageType.RESP_UPLOAD_ERROR &&
        m.payload.uploadId === 'uid-total-over' &&
        m.payload.code === 'INVALID_UPLOAD_SIZE',
    );
    expect(startErrors).toHaveLength(1);
  });

  it('blocks the 6th concurrent upload once MAX_CONCURRENT_UPLOADS (5) is reached', async () => {
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    const cancelHandler = jsonHandlers.get(WSMessageType.UPLOAD_CANCEL);

    // Fill all 5 slots with distinct clients/sessions so the per-client cap
    // does not interfere with this global-limit assertion
    for (let i = 0; i < 5; i++) {
      await startHandler!({
        uploadId: `uid-concurrent-${i}`,
        fileName: `f${i}.txt`,
        mimeType: 'text/plain',
        category: 'documents',
        totalSize: 1000,
        clientId: `c${i}`,
        sessionId: `s${i}`,
      });
    }

    // 6th should be rejected by the global limit
    await startHandler!({
      uploadId: 'uid-concurrent-6',
      fileName: 'f6.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1000,
      clientId: 'c6',
      sessionId: 's6',
    });

    const quotaErrors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.code === 'QUOTA_EXCEEDED',
    );
    expect(quotaErrors.length).toBeGreaterThanOrEqual(1);

    // Clean up
    for (let i = 0; i < 5; i++) {
      await cancelHandler!({ uploadId: `uid-concurrent-${i}`, reason: 'test_end' });
    }
  });

  it('caps concurrent uploads per client while global slots remain', async () => {
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    const cancelHandler = jsonHandlers.get(WSMessageType.UPLOAD_CANCEL);

    for (let i = 0; i < 3; i++) {
      await startHandler!({
        uploadId: `uid-per-client-${i}`,
        fileName: `f${i}.txt`,
        mimeType: 'text/plain',
        category: 'documents',
        totalSize: 1000,
        clientId: 'shared-client',
        sessionId: `session-${i}`,
      });
    }

    // 4th from the same client is rejected even though only 3/5 global slots are used
    await startHandler!({
      uploadId: 'uid-per-client-3',
      fileName: 'f3.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1000,
      clientId: 'shared-client',
      sessionId: 'session-new',
    });
    expect(sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-per-client-3',
    )).toHaveLength(1);

    // Another client can still start uploading
    await startHandler!({
      uploadId: 'uid-other-client',
      fileName: 'other.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1000,
      clientId: 'other-client',
      sessionId: 'other-session',
    });
    expect(sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-other-client',
    )).toHaveLength(0);

    for (let i = 0; i < 3; i++) {
      await cancelHandler!({ uploadId: `uid-per-client-${i}`, reason: 'test_end' });
    }
    await cancelHandler!({ uploadId: 'uid-other-client', reason: 'test_end' });
  });

  it('caps concurrent uploads per session across different clients', async () => {
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    const cancelHandler = jsonHandlers.get(WSMessageType.UPLOAD_CANCEL);

    for (let i = 0; i < 3; i++) {
      await startHandler!({
        uploadId: `uid-per-session-${i}`,
        fileName: `f${i}.txt`,
        mimeType: 'text/plain',
        category: 'documents',
        totalSize: 1000,
        clientId: `client-${i}`,
        sessionId: 'shared-session',
      });
    }

    await startHandler!({
      uploadId: 'uid-per-session-3',
      fileName: 'f3.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1000,
      clientId: 'client-new',
      sessionId: 'shared-session',
    });
    expect(sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-per-session-3',
    )).toHaveLength(1);

    for (let i = 0; i < 3; i++) {
      await cancelHandler!({ uploadId: `uid-per-session-${i}`, reason: 'test_end' });
    }
  });

  it('aborts only the disconnecting client\'s uploads on CLIENT_LEFT', async () => {
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    const leftHandler = jsonHandlers.get(WSMessageType.CLIENT_LEFT);

    for (const clientId of ['leaving-client', 'staying-client']) {
      await startHandler!({
        uploadId: `uid-left-${clientId}`,
        fileName: 'f.txt',
        mimeType: 'text/plain',
        category: 'documents',
        totalSize: 1000,
        clientId,
        sessionId: `session-${clientId}`,
      });
    }

    await leftHandler!({ clientId: 'leaving-client', timestamp: Date.now() });
    // abortUploadTransfer 在 unlink 之后才发送错误消息
    await waitForCondition(() => sentMessages.some(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-left-leaving-client',
    ));

    const leftErrors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-left-leaving-client',
    );
    expect(leftErrors).toHaveLength(1);
    expect(leftErrors[0].payload.code).toBe('CANCELLED');

    const stayingErrors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-left-staying-client',
    );
    expect(stayingErrors).toHaveLength(0);

    // 槽位已释放：同一客户端可以立即重新开始上传
    await startHandler!({
      uploadId: 'uid-left-retry',
      fileName: 'f.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1000,
      clientId: 'leaving-client',
      sessionId: 'session-leaving-client',
    });
    expect(sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-left-retry',
    )).toHaveLength(0);
  });

  it('aborts session uploads when SESSION_REVOKED arrives', async () => {
    const startHandler = jsonHandlers.get(WSMessageType.UPLOAD_START);
    const revokedHandler = jsonHandlers.get(WSMessageType.SESSION_REVOKED);

    await startHandler!({
      uploadId: 'uid-revoked',
      fileName: 'f.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1000,
      clientId: 'c1',
      sessionId: 'revoked-session',
    });

    await revokedHandler!({
      sessionId: 'revoked-session',
      reason: 'revoked_by_host',
      timestamp: Date.now(),
    });
    await waitForCondition(() => sentMessages.some(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-revoked',
    ));

    const errors = sentMessages.filter(
      (m) => m.type === WSMessageType.RESP_UPLOAD_ERROR && m.payload.uploadId === 'uid-revoked',
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].payload.code).toBe('CANCELLED');
  });
});
