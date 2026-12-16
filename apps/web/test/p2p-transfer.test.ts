import { describe, expect, it, vi } from 'vitest';
import {
  WSMessageType,
  decodeP2pFrame,
  encodeP2pFrame,
  type WSMessage,
} from '@remotebridge/shared';
import { P2pTransferClient, configuredP2pChunkSize, resolveP2pChunkSize, type P2pProgressInfo } from '../src/lib/peer/p2p-transfer';

class FakeRTCDataChannel {
  readyState: RTCDataChannelState = 'open';
  binaryType = 'arraybuffer';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sent: Array<Uint8Array | ArrayBuffer | string> = [];
  private listeners = new Map<string, Set<(event: any) => void>>();

  addEventListener(type: string, handler: (event: any) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(handler);
  }
  removeEventListener(type: string, handler: (event: any) => void): void {
    this.listeners.get(type)?.delete(handler);
  }
  send(data: Uint8Array | ArrayBuffer | string): void { this.sent.push(data); }
  close(): void { this.readyState = 'closed'; }
  emit(type: string, event: any): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(event);
  }
}

function asChannel(channel: FakeRTCDataChannel): RTCDataChannel {
  return channel as unknown as RTCDataChannel;
}

function control(type: WSMessageType, payload: Record<string, unknown>): WSMessage {
  return { id: 'm', type, payload, timestamp: Date.now() } as WSMessage;
}

function createClient(channel: FakeRTCDataChannel, overrides: Partial<ConstructorParameters<typeof P2pTransferClient>[0]> = {}) {
  const controls: any[] = [];
  const progress: P2pProgressInfo[] = [];
  const client = new P2pTransferClient({
    sessionId: 'session-1',
    clientId: 'client-1',
    sendControl: (message) => { controls.push(message); return true; },
    getDataChannel: () => asChannel(channel),
    maxMessageSize: 65536,
    controlTimeoutMs: 2000,
    onProgress: (info) => progress.push(info),
    ...overrides,
  });
  return { client, controls, progress };
}

describe('P2pTransferClient', () => {
  it('downloads frames and resolves after eof plus completion', async () => {
    const channel = new FakeRTCDataChannel();
    const { client, controls } = createClient(channel);

    const resultPromise = client.download({ transferId: 't-1', token: 'tok' });
    expect(controls[0]).toMatchObject({
      type: WSMessageType.CMD_P2P_TRANSFER_START,
      payload: { transferId: 't-1', mode: 'download', token: 'tok' },
    });

    // COMPLETE 先于最后一帧到达，仍必须等待 eof
    client.handleControlMessage(control(WSMessageType.RESP_P2P_TRANSFER_COMPLETE, {
      transferId: 't-1',
      mode: 'download',
      totalBytes: 6,
    }));

    channel.emit('message', {
      data: encodeP2pFrame({
        kind: 'download',
        transferId: 't-1',
        seq: 0,
        eof: false,
        data: new Uint8Array([1, 2, 3]),
        meta: {
          totalSize: 6,
          rangeStart: 0,
          rangeEnd: 5,
          contentType: 'application/octet-stream',
          fileName: 'a.bin',
        },
      }).buffer,
    });
    channel.emit('message', {
      data: encodeP2pFrame({
        kind: 'download',
        transferId: 't-1',
        seq: 1,
        eof: true,
        data: new Uint8Array([4, 5, 6]),
      }).buffer,
    });

    const result = await resultPromise;
    expect(Array.from(result.data ?? [])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.totalBytes).toBe(6);
  });

  it('rejects on download error control', async () => {
    const channel = new FakeRTCDataChannel();
    const { client } = createClient(channel);
    const resultPromise = client.download({ transferId: 't-2', token: 'tok' });
    client.handleControlMessage(control(WSMessageType.RESP_P2P_TRANSFER_ERROR, {
      transferId: 't-2',
      code: 'PATH_FORBIDDEN',
      message: '路径不在白名单中',
    }));
    await expect(resultPromise).rejects.toThrow('路径不在白名单中');
  });

  it('rejects on a sequence gap', async () => {
    const channel = new FakeRTCDataChannel();
    const { client } = createClient(channel);
    const resultPromise = client.download({ transferId: 't-3', token: 'tok' });
    const first = encodeP2pFrame({
      kind: 'download',
      transferId: 't-3',
      seq: 0,
      eof: false,
      data: new Uint8Array([1]),
      meta: { totalSize: 2, rangeStart: 0, rangeEnd: 1, contentType: 'x', fileName: 'a' },
    });
    channel.emit('message', { data: first.buffer });
    channel.emit('message', {
      data: encodeP2pFrame({
        kind: 'download',
        transferId: 't-3',
        seq: 2,
        eof: true,
        data: new Uint8Array([2]),
      }).buffer,
    });
    await expect(resultPromise).rejects.toThrow(/序号不连续/);
  });

  it('uploads frames and waits for the shared upload ack', async () => {
    const channel = new FakeRTCDataChannel();
    const { client, controls, progress } = createClient(channel);
    const file = new Blob([new Uint8Array([9, 8, 7, 6, 5])]);

    const uploadPromise = client.upload({
      transferId: 'u-1',
      file,
      upload: {
        uploadId: 'u-1',
        fileName: 'a.bin',
        mimeType: 'application/octet-stream',
        category: 'documents',
        totalSize: 5,
      },
    });
    expect(controls[0]).toMatchObject({
      type: WSMessageType.CMD_P2P_TRANSFER_START,
      payload: { transferId: 'u-1', mode: 'upload' },
    });

    client.handleControlMessage(control(WSMessageType.RESP_P2P_TRANSFER_ACCEPTED, {
      transferId: 'u-1',
      mode: 'upload',
    }));

    await vi.waitFor(() => expect(channel.sent.length).toBe(1));
    const frame = decodeP2pFrame(channel.sent[0] as Uint8Array);
    expect(frame).toMatchObject({ kind: 'upload', transferId: 'u-1', seq: 0, eof: true });
    expect(Array.from(frame.data)).toEqual([9, 8, 7, 6, 5]);

    client.handleControlMessage(control(WSMessageType.RESP_UPLOAD_PROGRESS, {
      uploadId: 'u-1',
      receivedBytes: 3,
      totalSize: 5,
    }));
    expect(progress.at(-1)).toMatchObject({ transferId: 'u-1', mode: 'upload', transferredBytes: 3 });

    client.handleControlMessage(control(WSMessageType.RESP_UPLOAD_ACK, {
      uploadId: 'u-1',
      fileName: 'a.bin',
      savedPath: '/tmp/a.bin',
      fileSize: 5,
    }));
    await expect(uploadPromise).resolves.toBeUndefined();
  });

  it('does not cancel the host upload on session timeout (fallback keeps resume point)', async () => {
    const channel = new FakeRTCDataChannel();
    const { client, controls } = createClient(channel, { controlTimeoutMs: 50 });
    const uploadPromise = client.upload({
      transferId: 'u-2',
      file: new Blob([new Uint8Array([1])]),
      upload: {
        uploadId: 'u-2',
        fileName: 'b.bin',
        mimeType: 'application/octet-stream',
        category: 'documents',
        totalSize: 1,
      },
    });
    client.handleControlMessage(control(WSMessageType.RESP_P2P_TRANSFER_ACCEPTED, {
      transferId: 'u-2',
      mode: 'upload',
    }));

    await expect(uploadPromise).rejects.toThrow();
    // 通道/超时失败不得发送 CANCEL：Host 需要保留临时文件等 CMD_P2P_UPLOAD_STOP
    expect(controls.some((m) => m.type === WSMessageType.CMD_P2P_TRANSFER_CANCEL)).toBe(false);
  });

  it('rejects when the data channel is not open', async () => {
    const channel = new FakeRTCDataChannel();
    channel.readyState = 'closed';
    const { client } = createClient(channel);
    await expect(client.download({ transferId: 't-4', token: 't' })).rejects.toThrow('P2P 数据通道尚未建立');
  });

  it('streams download frames into a write sink without buffering them', async () => {
    const channel = new FakeRTCDataChannel();
    const { client, controls } = createClient(channel);
    const written: number[] = [];

    const resultPromise = client.download({
      transferId: 't-sink',
      p2pHandle: 'h-1',
      write: (chunk) => { written.push(...chunk); },
    });
    expect(controls[0]).toMatchObject({
      type: WSMessageType.CMD_P2P_TRANSFER_START,
      payload: { transferId: 't-sink', p2pHandle: 'h-1' },
    });

    channel.emit('message', {
      data: encodeP2pFrame({
        kind: 'download',
        transferId: 't-sink',
        seq: 0,
        eof: false,
        data: new Uint8Array([1, 2, 3]),
        meta: {
          totalSize: 6,
          rangeStart: 0,
          rangeEnd: 5,
          contentType: 'application/octet-stream',
          fileName: 'a.bin',
        },
      }).buffer,
    });
    channel.emit('message', {
      data: encodeP2pFrame({
        kind: 'download',
        transferId: 't-sink',
        seq: 1,
        eof: true,
        data: new Uint8Array([4, 5, 6]),
      }).buffer,
    });
    client.handleControlMessage(control(WSMessageType.RESP_P2P_TRANSFER_COMPLETE, {
      transferId: 't-sink',
      mode: 'download',
      totalBytes: 3,
    }));

    const result = await resultPromise;
    expect(result.data).toBeUndefined();
    expect(result.bytesWritten).toBe(6);
    expect(written).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('rejects a p2p download whose etag differs from the authorization', async () => {
    const channel = new FakeRTCDataChannel();
    const { client } = createClient(channel);
    const resultPromise = client.download({
      transferId: 't-etag',
      p2pHandle: 'h-1',
      expectedEtag: '"old"',
    });

    channel.emit('message', {
      data: encodeP2pFrame({
        kind: 'download',
        transferId: 't-etag',
        seq: 0,
        eof: true,
        data: new Uint8Array([1]),
        meta: {
          totalSize: 1,
          rangeStart: 0,
          rangeEnd: 0,
          contentType: 'text/plain',
          fileName: 'a.txt',
          etag: '"new"',
        },
      }).buffer,
    });

    await expect(resultPromise).rejects.toThrow('ETag');
  });

  it('requests CMD_P2P_UPLOAD_STOP and returns the host-confirmed offset', async () => {
    const channel = new FakeRTCDataChannel();
    const { client, controls } = createClient(channel);

    const stoppedPromise = client.stopUpload('u-stop');
    expect(controls[0]).toMatchObject({
      type: WSMessageType.CMD_P2P_UPLOAD_STOP,
      payload: { transferId: 'u-stop', clientId: 'client-1', sessionId: 'session-1' },
    });
    client.handleControlMessage(control(WSMessageType.RESP_P2P_UPLOAD_STOPPED, {
      transferId: 'u-stop',
      status: 'paused',
      receivedBytes: 1024,
      nextSeq: 4,
      totalSize: 4096,
    }));

    await expect(stoppedPromise).resolves.toMatchObject({
      status: 'paused',
      receivedBytes: 1024,
      nextSeq: 4,
      totalSize: 4096,
    });
  });
});

describe('P2P chunk size configuration (web)', () => {
  it('uses the default, clamps configured values and respects the channel limit', () => {
    expect(configuredP2pChunkSize({} as unknown as NodeJS.ProcessEnv)).toBe(256 * 1024);
    expect(configuredP2pChunkSize({ NEXT_PUBLIC_RTC_P2P_CHUNK_SIZE: '1024' } as unknown as NodeJS.ProcessEnv)).toBe(16 * 1024);
    expect(configuredP2pChunkSize({ NEXT_PUBLIC_RTC_P2P_CHUNK_SIZE: String(64 * 1024 * 1024) } as unknown as NodeJS.ProcessEnv)).toBe(1024 * 1024);

    expect(resolveP2pChunkSize(65536, {} as unknown as NodeJS.ProcessEnv)).toBe(65536 - 2048);
    expect(resolveP2pChunkSize(65536, { NEXT_PUBLIC_RTC_P2P_CHUNK_SIZE: String(32 * 1024) } as unknown as NodeJS.ProcessEnv)).toBe(32 * 1024);
  });
});
