import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TransferState, WSMessageType } from '@remotebridge/shared';
import {
  activeTransferCount,
  beginFileTransfer,
  cancelFileTransfer,
  cancelTransfersBySession,
  failTransfersByHost,
  getFileTransfer,
  resetFileTransfersForTests,
  resolveFileTunnelBinaryFrame,
  resolveFileTunnelMessage,
} from '../src/ws/file-tunnel';
import { transferRegistry } from '../src/ws/transfer-registry';

vi.mock('../src/db/client', () => ({
  db: {
    insert: vi.fn(() => ({
      values: vi.fn(() => Promise.resolve()),
    })),
  },
}));

function begin(
  transferId: string,
  sessionId = 's1',
  idleTimeoutMs = 30_000,
  hostId = 'h1',
) {
  const onChunk = vi.fn();
  const onError = vi.fn();
  beginFileTransfer(transferId, { onChunk, onError }, idleTimeoutMs, sessionId, hostId, 'c1');
  return { onChunk, onError };
}

function chunkMessage(transferId: string, seq: number, eof: boolean, data = Buffer.alloc(1)) {
  return {
    id: `msg-${seq}`,
    type: WSMessageType.RESP_FILE_CHUNK,
    timestamp: Date.now(),
    payload: {
      transferId,
      seq,
      eof,
      data: data.toString('base64'),
    },
  };
}

beforeEach(() => {
  resetFileTransfersForTests();
});

afterEach(() => {
  vi.useRealTimers();
  resetFileTransfersForTests();
});

describe('file tunnel lifecycle', () => {
  it('completes both the local map and the unified transfer registry at EOF', async () => {
    const { onChunk, onError } = begin('t-complete');

    await resolveFileTunnelMessage(chunkMessage('t-complete', 0, true) as any);

    expect(onChunk).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(getFileTransfer('t-complete')).toBeUndefined();
    expect(activeTransferCount()).toBe(0);
    expect(transferRegistry.get('t-complete')?.state).toBe(TransferState.COMPLETED);
  });

  it('fails the registry on a sequence gap instead of leaving it active', async () => {
    const { onError } = begin('t-seq');

    await resolveFileTunnelMessage(chunkMessage('t-seq', 2, false) as any);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(getFileTransfer('t-seq')).toBeUndefined();
    const record = transferRegistry.get('t-seq');
    expect(record?.state).toBe(TransferState.FAILED);
    expect(record?.errorCode).toBe('SEQUENCE_ERROR');
  });

  it('fails the registry when the host reports a read error', async () => {
    const { onError } = begin('t-host-error');

    await resolveFileTunnelMessage({
      id: 'err',
      type: WSMessageType.RESP_FILE_ERROR,
      timestamp: Date.now(),
      payload: { transferId: 't-host-error', code: 'FS_ERROR', message: '读取失败' },
    } as any);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(transferRegistry.get('t-host-error')?.state).toBe(TransferState.FAILED);
    expect(transferRegistry.get('t-host-error')?.errorCode).toBe('FS_ERROR');
  });

  it('fails the registry when the idle timeout fires', async () => {
    vi.useFakeTimers();
    const { onError } = begin('t-timeout', 's1', 1000);

    await vi.advanceTimersByTimeAsync(1001);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(getFileTransfer('t-timeout')).toBeUndefined();
    expect(transferRegistry.get('t-timeout')?.state).toBe(TransferState.FAILED);
    expect(transferRegistry.get('t-timeout')?.errorCode).toBe('TIMEOUT');
  });

  it('cancels idempotently and ignores late chunks', async () => {
    const { onError } = begin('t-cancel');

    expect(cancelFileTransfer('t-cancel', 'user_cancel')).toBe(true);
    expect(cancelFileTransfer('t-cancel', 'user_cancel')).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(transferRegistry.get('t-cancel')?.state).toBe(TransferState.CANCELLED);

    await resolveFileTunnelMessage(chunkMessage('t-cancel', 0, true) as any);
    expect(transferRegistry.get('t-cancel')?.state).toBe(TransferState.CANCELLED);
  });

  it('cancels every transfer of a revoked session and no others', () => {
    begin('t-a', 'session-a');
    begin('t-b', 'session-a');
    begin('t-c', 'session-b');

    expect(cancelTransfersBySession('session-a', 'session_revoked')).toBe(2);

    expect(transferRegistry.get('t-a')?.state).toBe(TransferState.CANCELLED);
    expect(transferRegistry.get('t-b')?.state).toBe(TransferState.CANCELLED);
    expect(transferRegistry.get('t-c')?.state).toBe(TransferState.PENDING);
  });

  it('fails with INTEGRITY_ERROR when declared range bytes do not match', async () => {
    const { onError } = begin('t-integrity');

    // 第一帧声明 range 0-9（10 字节），实际只写 4 字节
    await resolveFileTunnelMessage({
      id: 'm0',
      type: WSMessageType.RESP_FILE_CHUNK,
      timestamp: Date.now(),
      payload: {
        transferId: 't-integrity',
        seq: 0,
        eof: false,
        totalSize: 10,
        rangeStart: 0,
        rangeEnd: 9,
        data: Buffer.alloc(4).toString('base64'),
      },
    } as any);

    await resolveFileTunnelMessage({
      id: 'm1',
      type: WSMessageType.RESP_FILE_CHUNK,
      timestamp: Date.now(),
      payload: {
        transferId: 't-integrity',
        seq: 1,
        eof: true,
        data: Buffer.alloc(1).toString('base64'),
      },
    } as any);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(transferRegistry.get('t-integrity')?.state).toBe(TransferState.FAILED);
    expect(transferRegistry.get('t-integrity')?.errorCode).toBe('INTEGRITY_ERROR');
  });

  it('completes through the binary frame path', async () => {
    const { onChunk, onError } = begin('t-binary');

    await resolveFileTunnelBinaryFrame({
      transferId: 't-binary',
      seq: 0,
      eof: true,
      data: Buffer.alloc(3),
    });

    expect(onChunk).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(transferRegistry.get('t-binary')?.state).toBe(TransferState.COMPLETED);
  });

  it('fails only the disconnected host\'s active downloads', () => {
    const first = begin('t-host-a', 's1', 30_000, 'h1');
    const second = begin('t-host-b', 's1', 30_000, 'h1');
    const otherHost = begin('t-other-host', 's1', 30_000, 'h2');

    expect(failTransfersByHost('h1')).toBe(2);

    expect(first.onError).toHaveBeenCalledTimes(1);
    expect(second.onError).toHaveBeenCalledTimes(1);
    expect(otherHost.onError).not.toHaveBeenCalled();

    expect(getFileTransfer('t-host-a')).toBeUndefined();
    expect(getFileTransfer('t-host-b')).toBeUndefined();
    expect(getFileTransfer('t-other-host')).toBeTruthy();

    const record = transferRegistry.get('t-host-a');
    expect(record?.state).toBe(TransferState.FAILED);
    expect(record?.errorCode).toBe('HOST_DISCONNECTED');
  });
});
