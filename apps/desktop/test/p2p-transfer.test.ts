import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeP2pFrame,
  encodeP2pFrame,
  WSMessageType,
  type CmdP2pTransferStartPayload,
} from '@remotebridge/shared';
import type { NativeDataChannel } from '../src/main/peer/peer-manager';
import { P2pTransferManager } from '../src/main/peer/p2p-transfer';
import { transferTransportRegistry } from '../src/main/transfer/transfer-registry';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class FakeDataChannel implements NativeDataChannel {
  open = true;
  sent: Uint8Array[] = [];
  maxSize = 65536;
  private messageCb?: (msg: string | ArrayBuffer | Uint8Array) => void;
  private closedCb?: () => void;

  getLabel(): string { return 'rb-file-v1'; }
  isOpen(): boolean { return this.open; }
  bufferedAmount(): number { return 0; }
  maxMessageSize(): number { return this.maxSize; }
  close(): void { this.open = false; }
  sendMessageBinary(data: Uint8Array): boolean { this.sent.push(data); return true; }
  onClosed(cb: () => void): void { this.closedCb = cb; }
  onError(): void {}
  onMessage(cb: (msg: string | ArrayBuffer | Uint8Array) => void): void { this.messageCb = cb; }
  onBufferedAmountLow(): void {}
  setBufferedAmountLowThreshold(): void {}

  emitMessage(data: Uint8Array): void { this.messageCb?.(data); }
  emitClosed(): void { this.open = false; this.closedCb?.(); }
}

function downloadStart(overrides: Partial<CmdP2pTransferStartPayload> = {}): CmdP2pTransferStartPayload {
  return {
    transferId: 't-1',
    mode: 'download',
    token: 'tok',
    sessionId: 'session-1',
    clientId: 'client-1',
    ...overrides,
  };
}

function uploadStart(): CmdP2pTransferStartPayload {
  return {
    transferId: 'u-1',
    mode: 'upload',
    sessionId: 'session-1',
    clientId: 'client-1',
    upload: {
      uploadId: 'u-1',
      fileName: 'a.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 6,
    },
  };
}

describe('P2pTransferManager', () => {
  let dir = '';
  let filePath = '';
  const fileData = Buffer.from('0123456789'.repeat(60 * 1024)); // 600 KB

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(__dirname, 'tmp-p2p-transfer-'));
    filePath = path.join(dir, 'payload.bin');
    fs.writeFileSync(filePath, fileData);
  });

  afterAll(async () => {
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });

  function createManager(overrides: Partial<ConstructorParameters<typeof P2pTransferManager>[0]> = {}) {
    const controls: any[] = [];
    const processed: Array<[string, number, boolean, number]> = [];
    const cancelled: Array<[string, string | undefined]> = [];
    const manager = new P2pTransferManager({
      sendControl: (message) => { controls.push(message); return true; },
      openDownload: async () => {
        const handle = await fsp.open(filePath, 'r');
        return {
          ok: true as const,
          handle,
          filePath,
          clientId: 'client-1',
          totalSize: fileData.length,
          start: 0,
          end: fileData.length - 1,
          contentType: 'application/octet-stream',
          fileName: 'payload.bin',
        };
      },
      beginUpload: async () => true,
      processUploadChunk: async (transferId, seq, eof, data) => {
        processed.push([transferId, seq, eof, data.length]);
      },
      cancelUpload: async (uploadId, reason) => { cancelled.push([uploadId, reason]); },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ...overrides,
    });
    return { manager, controls, processed, cancelled };
  }

  it('streams an authorized download over the DataChannel', async () => {
    const { manager, controls } = createManager();
    const dc = new FakeDataChannel();
    manager.attachChannel('session-1', dc);

    manager.handleStart(downloadStart());
    await vi.waitFor(() => {
      expect(controls.some((m) => m.type === WSMessageType.RESP_P2P_TRANSFER_COMPLETE)).toBe(true);
    }, { timeout: 5000 });

    const frames = dc.sent.map((raw) => decodeP2pFrame(raw));
    expect(frames.length).toBeGreaterThan(1);
    expect(frames[0].meta).toMatchObject({
      totalSize: fileData.length,
      rangeStart: 0,
      rangeEnd: fileData.length - 1,
      fileName: 'payload.bin',
    });
    frames.forEach((frame, i) => expect(frame.seq).toBe(i));
    expect(frames.at(-1)?.eof).toBe(true);
    const rebuilt = Buffer.concat(frames.map((f) => Buffer.from(f.data)));
    expect(rebuilt.equals(fileData)).toBe(true);

    const complete = controls.find((m) => m.type === WSMessageType.RESP_P2P_TRANSFER_COMPLETE);
    expect(complete.payload).toMatchObject({
      transferId: 't-1',
      mode: 'download',
      totalBytes: fileData.length,
      clientId: 'client-1',
      sessionId: 'session-1',
    });
    expect(controls.some((m) => m.type === WSMessageType.RESP_P2P_TRANSFER_PROGRESS)).toBe(true);
    expect(transferTransportRegistry.has('t-1')).toBe(false);
  });

  it('rejects an unauthorized download without sending frames', async () => {
    const { manager, controls } = createManager({
      openDownload: async () => ({ ok: false, code: 'PATH_FORBIDDEN', message: '路径不在白名单中' }),
    });
    const dc = new FakeDataChannel();
    manager.attachChannel('session-1', dc);

    manager.handleStart(downloadStart({ transferId: 't-denied' }));
    await vi.waitFor(() => {
      expect(controls.some((m) => m.type === WSMessageType.RESP_P2P_TRANSFER_ERROR)).toBe(true);
    });
    const error = controls.find((m) => m.type === WSMessageType.RESP_P2P_TRANSFER_ERROR);
    expect(error.payload).toMatchObject({ transferId: 't-denied', code: 'PATH_FORBIDDEN' });
    expect(dc.sent).toHaveLength(0);
    expect(transferTransportRegistry.has('t-denied')).toBe(false);
  });

  it('rejects a transfer already locked to the WS transport', () => {
    transferTransportRegistry.bind('t-busy', 'ws');
    const { manager, controls } = createManager();
    manager.attachChannel('session-1', new FakeDataChannel());

    manager.handleStart(downloadStart({ transferId: 't-busy' }));
    const error = controls.find((m) => m.type === WSMessageType.RESP_P2P_TRANSFER_ERROR);
    expect(error?.payload.code).toBe('TRANSFER_BUSY');
    transferTransportRegistry.release('t-busy');
  });

  it('routes upload frames through the shared processor in order', async () => {
    const { manager, controls, processed } = createManager();
    const dc = new FakeDataChannel();
    manager.attachChannel('session-1', dc);

    manager.handleStart(uploadStart());
    await vi.waitFor(() => {
      expect(controls.some((m) => m.type === WSMessageType.RESP_P2P_TRANSFER_ACCEPTED)).toBe(true);
    });

    for (const [seq, data, eof] of [
      [0, Buffer.from('abc'), false],
      [1, Buffer.from('def'), true],
    ] as const) {
      dc.emitMessage(encodeP2pFrame({
        kind: 'upload',
        transferId: 'u-1',
        seq,
        eof,
        data,
      }));
    }

    await vi.waitFor(() => expect(processed).toHaveLength(2));
    expect(processed).toEqual([
      ['u-1', 0, false, 3],
      ['u-1', 1, true, 3],
    ]);
  });

  it('ignores upload frames without a matching start', () => {
    const { manager, processed } = createManager();
    const dc = new FakeDataChannel();
    manager.attachChannel('session-1', dc);
    dc.emitMessage(encodeP2pFrame({
      kind: 'upload',
      transferId: 'unknown',
      seq: 0,
      eof: true,
      data: new Uint8Array([1]),
    }));
    expect(processed).toHaveLength(0);
  });

  it('cancels uploads when the session channel closes', async () => {
    const { manager, cancelled, controls } = createManager();
    const dc = new FakeDataChannel();
    manager.attachChannel('session-1', dc);
    manager.handleStart(uploadStart());
    await vi.waitFor(() => {
      expect(controls.some((m) => m.type === WSMessageType.RESP_P2P_TRANSFER_ACCEPTED)).toBe(true);
    });

    dc.emitClosed();
    expect(cancelled).toEqual([['u-1', 'P2P 通道已关闭']]);
  });
});
