import { describe, it, expect } from 'vitest';
import { validateMessage, validatePayload, TransferState } from '../src/protocol/schemas';
import { WSMessageType } from '../src/ws-types';
import { InvalidPayloadError, InvalidEnvelopeError } from '../src/protocol/errors';

describe('validateMessage — envelope', () => {
  it('accepts a well-formed message', () => {
    const msg = validateMessage({
      id: 'm1',
      type: 'CMD_LIST_DIR',
      payload: { path: '/docs', requestId: 'r1' },
      timestamp: Date.now(),
      sessionId: 's1',
    });
    expect(msg.type).toBe(WSMessageType.CMD_LIST_DIR);
    expect(msg.id).toBe('m1');
  });

  it('rejects non-object input', () => {
    expect(() => validateMessage(null)).toThrow(InvalidEnvelopeError);
    expect(() => validateMessage('string')).toThrow(InvalidEnvelopeError);
    expect(() => validateMessage(42)).toThrow(InvalidEnvelopeError);
  });

  it('rejects unknown type', () => {
    expect(() =>
      validateMessage({ type: 'FOOBAR', payload: {}, timestamp: Date.now() }),
    ).toThrow(InvalidEnvelopeError);
  });

  it('rejects missing / invalid timestamp', () => {
    expect(() =>
      validateMessage({ type: 'CMD_LIST_DIR', payload: {}, timestamp: 'now' as unknown as number }),
    ).toThrow(InvalidEnvelopeError);
    expect(() =>
      validateMessage({ type: 'CMD_LIST_DIR', payload: {} }),
    ).toThrow(InvalidEnvelopeError);
  });

  it('defaults missing id to empty string', () => {
    const msg = validateMessage({ type: 'PING', payload: {}, timestamp: 1 });
    expect(msg.id).toBe('');
  });
});

describe('validatePayload — CMD_FETCH_FILE', () => {
  it('accepts valid payload', () => {
    const p = validatePayload(WSMessageType.CMD_FETCH_FILE, {
      transferId: 't1',
      token: 'tok-abc',
      rangeStart: 0,
      rangeEnd: 1023,
      clientId: 'c1',
    });
    expect(p).toEqual({
      transferId: 't1',
      token: 'tok-abc',
      rangeStart: 0,
      rangeEnd: 1023,
      clientId: 'c1',
    });
  });

  it('rejects missing transferId', () => {
    expect(() =>
      validatePayload(WSMessageType.CMD_FETCH_FILE, { token: 't' }),
    ).toThrow(InvalidPayloadError);
  });

  it('rejects negative range', () => {
    expect(() =>
      validatePayload(WSMessageType.CMD_FETCH_FILE, { transferId: 't', token: 'k', rangeStart: -1 }),
    ).toThrow(InvalidPayloadError);
  });
});

describe('validatePayload — CMD_CANCEL_TRANSFER', () => {
  it('accepts valid payload', () => {
    const p = validatePayload(WSMessageType.CMD_CANCEL_TRANSFER, {
      transferId: 't1',
      reason: 'user_cancel',
    });
    expect(p).toEqual({ transferId: 't1', reason: 'user_cancel' });
  });

  it('accepts payload without optional reason', () => {
    const p = validatePayload(WSMessageType.CMD_CANCEL_TRANSFER, { transferId: 't1' });
    expect(p).toEqual({ transferId: 't1', reason: undefined });
  });

  it('rejects invalid reason', () => {
    expect(() =>
      validatePayload(WSMessageType.CMD_CANCEL_TRANSFER, { transferId: 't1', reason: 'bogus' }),
    ).toThrow(InvalidPayloadError);
  });
});

describe('validatePayload — MSG_TEXT', () => {
  it('accepts valid payload', () => {
    const p = validatePayload(WSMessageType.MSG_TEXT, {
      content: 'hello',
      senderId: 'c1',
      senderLabel: 'Web',
    });
    expect(p).toEqual({ content: 'hello', senderId: 'c1', senderLabel: 'Web' });
  });

  it('rejects missing content', () => {
    expect(() =>
      validatePayload(WSMessageType.MSG_TEXT, { senderId: 'c1', senderLabel: 'Web' }),
    ).toThrow(InvalidPayloadError);
  });
});

describe('validatePayload — RESP_FILE_CHUNK', () => {
  it('accepts valid payload with base64 data', () => {
    const p = validatePayload(WSMessageType.RESP_FILE_CHUNK, {
      transferId: 't1',
      seq: 0,
      data: 'aGVsbG8=',
      eof: false,
      totalSize: 1024,
    });
    expect(p).toMatchObject({ transferId: 't1', seq: 0, eof: false });
  });

  it('rejects negative seq', () => {
    expect(() =>
      validatePayload(WSMessageType.RESP_FILE_CHUNK, { transferId: 't1', seq: -1, data: '', eof: true }),
    ).toThrow(InvalidPayloadError);
  });
});

describe('validatePayload — fail-closed for unregistered types', () => {
  it('throws when no validator is registered for the declared type', () => {
    const payload = { anything: true, nested: { x: 1 } };
    expect(() =>
      validatePayload('NOT_A_REAL_TYPE' as WSMessageType, payload),
    ).toThrow(InvalidPayloadError);
  });

  it('normalizes registered payloads instead of returning raw input', () => {
    const payload = { message: 'ok', type: 'client', extra: 'dropped' };
    const result = validatePayload(WSMessageType.ACK, payload);
    expect(result).toEqual({ message: 'ok', type: 'client' });
  });
});

describe('TransferState enum', () => {
  it('has all required states', () => {
    expect(TransferState.PENDING).toBe('pending');
    expect(TransferState.ACCEPTED).toBe('accepted');
    expect(TransferState.STREAMING).toBe('streaming');
    expect(TransferState.PAUSED).toBe('paused');
    expect(TransferState.CANCELLED).toBe('cancelled');
    expect(TransferState.FAILED).toBe('failed');
    expect(TransferState.COMPLETED).toBe('completed');
  });
});

describe('validateMessage — sender direction policy', () => {
  it('accepts a client command from a client', () => {
    const msg = validateMessage(
      {
        type: 'CMD_LIST_DIR',
        payload: { path: '/docs', requestId: 'r1' },
        timestamp: Date.now(),
      },
      'client',
    );
    expect(msg.type).toBe(WSMessageType.CMD_LIST_DIR);
  });

  it('accepts a host response from a host', () => {
    const msg = validateMessage(
      {
        type: 'RESP_DIR_LIST',
        payload: {
          requestId: 'r1',
          path: '/docs',
          parentPath: null,
          entries: [{
            name: 'a.txt',
            path: '/docs/a.txt',
            type: 'file',
            size: 3,
            modifiedAt: Date.now(),
            extension: 'txt',
            isPreviewable: true,
          }],
        },
        timestamp: Date.now(),
      },
      'host',
    );
    expect(msg.type).toBe(WSMessageType.RESP_DIR_LIST);
  });

  it('rejects a client-only command sent by a host', () => {
    expect(() => validateMessage(
      { type: 'CMD_LIST_DIR', payload: { path: '/docs', requestId: 'r1' }, timestamp: Date.now() },
      'host',
    )).toThrow(InvalidEnvelopeError);
  });

  it('rejects a host-only response sent by a client', () => {
    expect(() => validateMessage(
      { type: 'RESP_DIR_LIST', payload: {}, timestamp: Date.now() },
      'client',
    )).toThrow(InvalidEnvelopeError);
  });

  it('rejects relay-generated messages from a peer', () => {
    expect(() => validateMessage(
      { type: 'ACK', payload: {}, timestamp: Date.now() },
      'client',
    )).toThrow(InvalidEnvelopeError);
    expect(() => validateMessage(
      { type: 'CLIENT_JOINED', payload: {}, timestamp: Date.now() },
      'host',
    )).toThrow(InvalidEnvelopeError);
  });
});

describe('validateMessage — envelope bounds', () => {
  it('rejects an over-long id', () => {
    expect(() => validateMessage({
      id: 'x'.repeat(129),
      type: 'PING',
      payload: {},
      timestamp: Date.now(),
    })).toThrow(InvalidEnvelopeError);
  });

  it('rejects negative and far-future timestamps', () => {
    expect(() => validateMessage({ type: 'PING', payload: {}, timestamp: -1 }))
      .toThrow(InvalidEnvelopeError);
    expect(() => validateMessage({ type: 'PING', payload: {}, timestamp: Date.now() + 25 * 60 * 60 * 1000 }))
      .toThrow(InvalidEnvelopeError);
  });

  it('rejects an unknown senderType', () => {
    expect(() => validateMessage({
      type: 'PING',
      payload: {},
      timestamp: Date.now(),
      senderType: 'admin',
    })).toThrow(InvalidEnvelopeError);
  });
});

describe('validatePayload — field bounds', () => {
  it('rejects an over-long path', () => {
    expect(() => validatePayload(WSMessageType.CMD_LIST_DIR, {
      path: '/' + 'x'.repeat(4096),
      requestId: 'r1',
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a file name containing path separators', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      uploadId: 'u1',
      fileName: '../evil.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1,
    })).toThrow(InvalidPayloadError);
  });

  it('rejects an uploadId containing path traversal characters', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      uploadId: '../../evil',
      fileName: 'ok.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1,
    })).toThrow(InvalidPayloadError);
  });

  it('rejects an over-long chat message', () => {
    expect(() => validatePayload(WSMessageType.MSG_TEXT, {
      content: 'a'.repeat(32 * 1024 + 1),
    })).toThrow(InvalidPayloadError);
  });

  it('drops unknown payload fields during normalization', () => {
    const payload = { content: 'hi', clientId: 'c1', extra: 'dropped' };
    const result = validatePayload(WSMessageType.MSG_TEXT, payload) as Record<string, unknown>;
    expect(result).toEqual({
      content: 'hi',
      senderId: undefined,
      senderLabel: undefined,
      clientId: 'c1',
      sessionId: undefined,
      messageId: undefined,
      senderType: undefined,
    });
    expect(result.extra).toBeUndefined();
  });

  it('rejects an invalid directory entry', () => {
    expect(() => validatePayload(WSMessageType.RESP_DIR_LIST, {
      requestId: 'r1',
      path: '/docs',
      parentPath: null,
      entries: [{ name: 'a.txt', path: '/docs/a.txt', type: 'symlink', size: 1, modifiedAt: 1, extension: 'txt', isPreviewable: true }],
    })).toThrow(InvalidPayloadError);
  });
});

describe('validator registry — every message type validates a sample', () => {
  const samples: Array<[WSMessageType, unknown]> = [
    [WSMessageType.PING, {}],
    [WSMessageType.PONG, {}],
    [WSMessageType.CLIENT_JOINED, { clientId: 'c1', clientLabel: 'Web', timestamp: 1 }],
    [WSMessageType.CLIENT_LEFT, { clientId: 'c1', timestamp: 1 }],
    [WSMessageType.HOST_ONLINE, { hostId: 'h1', hostName: 'Host', timestamp: 1 }],
    [WSMessageType.HOST_OFFLINE, { hostId: 'h1', timestamp: 1 }],
    [WSMessageType.SESSION_REVOKED, { sessionId: 's1', reason: 'revoked_by_host', timestamp: 1 }],
    [WSMessageType.CMD_LIST_DIR, { path: '/docs', requestId: 'r1' }],
    [WSMessageType.RESP_DIR_LIST, {
      requestId: 'r1',
      path: '/docs',
      parentPath: null,
      entries: [{
        name: 'a.txt',
        path: '/docs/a.txt',
        type: 'file',
        size: 1,
        modifiedAt: 1,
        extension: 'txt',
        isPreviewable: true,
        permission: 'download',
      }],
    }],
    [WSMessageType.RESP_DIR_ERROR, { requestId: 'r1', code: 'FS_ERROR', message: 'failed' }],
    [WSMessageType.CMD_LIST_ALLOWED, { requestId: 'r1' }],
    [WSMessageType.CMD_REQUEST_PREVIEW, { filePath: '/docs/a.txt', requestId: 'r1' }],
    [WSMessageType.RESP_PREVIEW_READY, {
      requestId: 'r1',
      previewUrl: 'http://127.0.0.1/preview?token=t',
      fileName: 'a.txt',
      fileSize: 1,
      extension: 'txt',
      category: 'text',
      expiresAt: 1,
    }],
    [WSMessageType.RESP_PREVIEW_ERROR, { requestId: 'r1', code: 'FS_ERROR', message: 'failed' }],
    [WSMessageType.CMD_REQUEST_DOWNLOAD, { filePath: '/docs/a.txt', requestId: 'r1' }],
    [WSMessageType.RESP_DOWNLOAD_READY, {
      requestId: 'r1',
      downloadUrl: 'http://127.0.0.1/download?token=t',
      fileName: 'a.txt',
      fileSize: 1,
      expiresAt: 1,
      resourceId: 'res-1',
    }],
    [WSMessageType.RESP_DOWNLOAD_ERROR, { requestId: 'r1', code: 'FS_ERROR', message: 'failed' }],
    [WSMessageType.CMD_FETCH_FILE, { transferId: 't1', token: 'tok' }],
    [WSMessageType.RESP_FILE_CHUNK, { transferId: 't1', seq: 0, data: '', eof: true }],
    [WSMessageType.RESP_FILE_ERROR, { transferId: 't1', code: 'FS_ERROR', message: 'failed' }],
    [WSMessageType.MSG_TEXT, { content: 'hello' }],
    [WSMessageType.MSG_SYSTEM, { content: 'hello', level: 'info' }],
    [WSMessageType.MSG_NOTIFICATION, { message: 'hello', level: 'warning' }],
    [WSMessageType.MSG_ACCEPTED, { messageId: 'm1', seq: 1, acceptedAt: 1_700_000_000_000 }],
    [WSMessageType.MSG_DELIVERED, { messageId: 'm1', deliveredAt: 1_700_000_000_000 }],
    [WSMessageType.MSG_DELIVERY_RECEIPT, { messageId: 'm1', deliveredAt: 1_700_000_000_000 }],
    [WSMessageType.CMD_CANCEL_TRANSFER, { transferId: 't1' }],
    [WSMessageType.RESP_TRANSFER_STATE, {
      transferId: 't1',
      state: TransferState.STREAMING,
      transferredBytes: 1,
      expectedBytes: 2,
    }],
    [WSMessageType.CMD_UPLOAD_FILE_CHUNK, {
      uploadId: 'u1',
      fileName: 'a.txt',
      mimeType: 'text/plain',
      category: 'documents',
      chunkIndex: 0,
      totalChunks: 1,
      totalSize: 1,
      data: '',
    }],
    [WSMessageType.RESP_UPLOAD_ACK, {
      uploadId: 'u1',
      fileName: 'a.txt',
      savedPath: '/docs/a.txt',
      fileSize: 1,
    }],
    [WSMessageType.RESP_UPLOAD_ERROR, { uploadId: 'u1', message: 'failed' }],
    [WSMessageType.UPLOAD_START, {
      uploadId: 'u1',
      fileName: 'a.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1,
    }],
    [WSMessageType.UPLOAD_END, { uploadId: 'u1' }],
    [WSMessageType.UPLOAD_CANCEL, { uploadId: 'u1', reason: 'user_cancel' }],
    [WSMessageType.CMD_UPLOAD_RESUME, { uploadId: 'u1' }],
    [WSMessageType.RESP_UPLOAD_RESUME, {
      uploadId: 'u1',
      receivedBytes: 1,
      nextSeq: 1,
      totalSize: 2,
    }],
    [WSMessageType.CMD_LIST_UPLOAD_TARGETS, { requestId: 'r1' }],
    [WSMessageType.RESP_UPLOAD_TARGETS, {
      requestId: 'r1',
      targets: [{ category: 'documents', path: '/home/user/RemoteBridge-Files/documents' }],
    }],
    [WSMessageType.CMD_UPLOAD_PRECHECK, {
      requestId: 'r1',
      fileName: 'a.txt',
      category: 'documents',
    }],
    [WSMessageType.RESP_UPLOAD_PRECHECK, {
      requestId: 'r1',
      fileName: 'a.txt',
      exists: true,
      suggestedName: 'a (1).txt',
    }],
    [WSMessageType.RESP_UPLOAD_PROGRESS, {
      uploadId: 'u1',
      receivedBytes: 1,
      totalSize: 2,
    }],
    [WSMessageType.HOST_DIRS_UPDATED, { timestamp: 1 }],
    [WSMessageType.RTC_SIGNAL, {
      version: 1,
      kind: 'offer',
      sessionId: 's1',
      signalId: 'sig-1',
      description: { type: 'offer', sdp: 'v=0' },
      sentAt: 1,
    }],
    [WSMessageType.RTC_STATS, {
      version: 1,
      path: 'turn',
      role: 'client',
      selectedLocalType: 'relay',
      selectedRemoteType: 'host',
      transportType: 'udp',
      rttMs: 20,
      bytesSent: 1,
      bytesReceived: 2,
    }],
    [WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 't-1',
      mode: 'download',
      token: 'tok',
    }],
    [WSMessageType.CMD_P2P_TRANSFER_CANCEL, { transferId: 't-1' }],
    [WSMessageType.CMD_P2P_UPLOAD_STOP, { transferId: 't-1' }],
    [WSMessageType.RESP_P2P_TRANSFER_ACCEPTED, { transferId: 't-1', mode: 'download' }],
    [WSMessageType.RESP_P2P_TRANSFER_PROGRESS, {
      transferId: 't-1',
      mode: 'download',
      transferredBytes: 1,
    }],
    [WSMessageType.RESP_P2P_TRANSFER_ACK, {
      transferId: 't-1',
      attemptId: 'a-1',
      peerGeneration: 1,
      ackKind: 'checkpointed',
      nextExpectedSeq: 2,
      receivedOffset: 512,
      durableOffset: 512,
      updatedAt: 1,
    }],
    [WSMessageType.RESP_P2P_TRANSFER_COMPLETE, {
      transferId: 't-1',
      mode: 'download',
      totalBytes: 1,
    }],
    [WSMessageType.RESP_P2P_TRANSFER_ERROR, {
      transferId: 't-1',
      code: 'E',
      message: 'failed',
    }],
    [WSMessageType.RESP_P2P_UPLOAD_STOPPED, {
      transferId: 't-1',
      status: 'paused',
      receivedBytes: 1,
      nextSeq: 1,
      totalSize: 2,
    }],
    [WSMessageType.ERROR, { code: 'E', message: 'failed' }],
    [WSMessageType.ACK, { message: 'ok', type: 'client' }],
  ];

  it('accepts telemetry correlation and metrics on RTC stats (Phase 1)', () => {
    const out = validatePayload(WSMessageType.RTC_STATS, {
      version: 1,
      path: 'turn',
      role: 'client',
      connectionId: 'conn-1',
      transferId: 'tx-1',
      attemptId: 'att-1',
      peerGeneration: 3,
      handshakeMs: 120,
      iceMs: 80,
      ttfbMs: 300,
      throughputBps: 1024,
      bufferedBytes: 4096,
      receiverWriteLatencyMs: 12,
      checkpointBytes: 512,
      resumeCount: 1,
    }) as Record<string, unknown>;
    expect(out).toMatchObject({
      connectionId: 'conn-1',
      transferId: 'tx-1',
      attemptId: 'att-1',
      peerGeneration: 3,
      handshakeMs: 120,
      iceMs: 80,
      ttfbMs: 300,
      throughputBps: 1024,
      bufferedBytes: 4096,
      receiverWriteLatencyMs: 12,
      checkpointBytes: 512,
      resumeCount: 1,
    });
  });

  it('redacts fallbackReason text and rejects unsafe telemetry fields', () => {
    const out = validatePayload(WSMessageType.RTC_STATS, {
      version: 1,
      path: 'failed',
      fallbackReason: 'failed /home/alice/secret.txt from 10.0.0.2',
    }) as Record<string, unknown>;
    expect(String(out.fallbackReason)).not.toContain('/home/alice');
    expect(String(out.fallbackReason)).not.toContain('10.0.0.2');

    expect(() => validatePayload(WSMessageType.RTC_STATS, {
      version: 1,
      path: 'direct',
      connectionId: 'bad id with space',
    })).toThrow();
    expect(() => validatePayload(WSMessageType.RTC_STATS, {
      version: 1,
      path: 'direct',
      handshakeMs: -1,
    })).toThrow();
  });

  it('rejects invalid RTC stats reports', () => {
    expect(() => validatePayload(WSMessageType.RTC_STATS, {
      version: 1,
      path: 'p2p',
    })).toThrow();
    expect(() => validatePayload(WSMessageType.RTC_STATS, {
      version: 2,
      path: 'turn',
    })).toThrow();
    expect(() => validatePayload(WSMessageType.RTC_STATS, {
      version: 1,
      path: 'turn',
      selectedLocalType: 'ethernet',
    })).toThrow();
  });

  it('covers every WSMessageType', () => {
    const covered = new Set(samples.map(([type]) => type));
    expect(covered.size).toBe(Object.values(WSMessageType).length);
  });

  for (const [type, payload] of samples) {
    it(`accepts a valid ${type} payload`, () => {
      expect(() => validatePayload(type, payload)).not.toThrow();
    });
  }
});

describe('validatePayload — RESP_PREVIEW_READY category', () => {
  const base = {
    requestId: 'r1',
    previewUrl: 'http://127.0.0.1/preview?token=t',
    fileName: 'a.mp4',
    fileSize: 1024,
    extension: 'mp4',
    expiresAt: 1,
  };

  // Host 直接回传 getFileCategory()，取值覆盖 FileCategory 全量。
  // 曾经只登记 image/text/pdf/unknown，视频预览因此整帧被丢弃。
  it.each(['image', 'text', 'pdf', 'video', 'spreadsheet', 'document', 'unknown'] as const)(
    'accepts category %s',
    (category) => {
      const p = validatePayload(WSMessageType.RESP_PREVIEW_READY, { ...base, category });
      expect(p).toMatchObject({ category });
    },
  );

  it('rejects a category outside FileCategory', () => {
    expect(() => validatePayload(WSMessageType.RESP_PREVIEW_READY, {
      ...base,
      category: 'audio',
    })).toThrow(InvalidPayloadError);
  });
});

describe('validatePayload — RESP_DOWNLOAD_READY resume validators', () => {
  const base = {
    requestId: 'r1',
    downloadUrl: 'http://127.0.0.1/download?token=t',
    fileName: 'a.txt',
    fileSize: 1024,
    expiresAt: 1,
  };

  it('keeps etag and lastModified', () => {
    const p = validatePayload(WSMessageType.RESP_DOWNLOAD_READY, {
      ...base,
      etag: '"1024-1770000000000"',
      lastModified: 'Tue, 01 Jan 2030 00:00:00 GMT',
    });
    expect(p).toMatchObject({
      etag: '"1024-1770000000000"',
      lastModified: 'Tue, 01 Jan 2030 00:00:00 GMT',
    });
  });

  it('accepts a ready payload without validators', () => {
    expect(() => validatePayload(WSMessageType.RESP_DOWNLOAD_READY, base)).not.toThrow();
  });

  it('rejects an over-long etag', () => {
    expect(() => validatePayload(WSMessageType.RESP_DOWNLOAD_READY, {
      ...base,
      etag: '"' + 'x'.repeat(300) + '"',
    })).toThrow(InvalidPayloadError);
  });
});

describe('validatePayload — upload preflight and conflict policy', () => {
  const startPayload = {
    uploadId: 'u1',
    fileName: 'a.txt',
    mimeType: 'text/plain',
    category: 'documents',
    totalSize: 1,
  };

  it('keeps targetCategory and conflictPolicy on UPLOAD_START', () => {
    const payload = validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      targetCategory: 'archives',
      conflictPolicy: 'overwrite',
    });
    expect(payload).toMatchObject({
      targetCategory: 'archives',
      conflictPolicy: 'overwrite',
    });
  });

  it('rejects an unknown conflict policy', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      conflictPolicy: 'replace-everything',
    })).toThrow(InvalidPayloadError);
  });

  it('rejects an unknown targetCategory', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      targetCategory: 'secrets',
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a precheck file name containing path separators', () => {
    expect(() => validatePayload(WSMessageType.CMD_UPLOAD_PRECHECK, {
      requestId: 'r1',
      fileName: '../escape.txt',
      category: 'documents',
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a target list that exceeds the entry cap', () => {
    const targets = Array.from({ length: 17 }, () => ({
      category: 'documents',
      path: '/home/user/RemoteBridge-Files/documents',
    }));
    expect(() => validatePayload(WSMessageType.RESP_UPLOAD_TARGETS, {
      requestId: 'r1',
      targets,
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a target entry without an absolute-looking path string', () => {
    expect(() => validatePayload(WSMessageType.RESP_UPLOAD_TARGETS, {
      requestId: 'r1',
      targets: [{ category: 'documents' }],
    })).toThrow(InvalidPayloadError);
  });

  it('rejects progress beyond the declared upload size cap', () => {
    expect(() => validatePayload(WSMessageType.RESP_UPLOAD_PROGRESS, {
      uploadId: 'u1',
      receivedBytes: 100 * 1024 * 1024 * 1024 + 1,
      totalSize: 1,
    })).toThrow(InvalidPayloadError);
  });

  it('keeps the upload error code so the client can distinguish skip from failure', () => {
    const payload = validatePayload(WSMessageType.RESP_UPLOAD_ERROR, {
      uploadId: 'u1',
      code: 'UPLOAD_SKIPPED',
      message: '同名文件已存在，已跳过',
    });
    expect(payload).toMatchObject({ code: 'UPLOAD_SKIPPED' });
  });
});

describe('validatePayload — upload integrity', () => {
  const startPayload = {
    uploadId: 'u1',
    fileName: 'a.txt',
    mimeType: 'text/plain',
    category: 'documents',
    totalSize: 1,
  };
  const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

  it('accepts a valid sha256 integrity declaration', () => {
    const payload = validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      integrity: { algorithm: 'sha256', digest },
    }) as Record<string, unknown>;
    expect(payload.integrity).toEqual({ algorithm: 'sha256', digest });
  });

  it('normalizes an uppercase digest to lowercase', () => {
    const payload = validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      integrity: { algorithm: 'sha256', digest: digest.toUpperCase() },
    }) as Record<string, unknown>;
    expect(payload.integrity).toEqual({ algorithm: 'sha256', digest });
  });

  it('rejects an unsupported algorithm', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      integrity: { algorithm: 'md5', digest },
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a digest with the wrong length', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      integrity: { algorithm: 'sha256', digest: 'abcdef' },
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a non-hex digest', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      integrity: { algorithm: 'sha256', digest: 'z'.repeat(64) },
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a non-object integrity declaration', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      ...startPayload,
      integrity: digest,
    })).toThrow(InvalidPayloadError);
  });
});

describe('validatePayload — upload resume', () => {
  it('accepts UPLOAD_START.resumable when it is a boolean', () => {
    const payload = validatePayload(WSMessageType.UPLOAD_START, {
      uploadId: 'u1',
      fileName: 'a.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1,
      resumable: true,
    }) as Record<string, unknown>;
    expect(payload.resumable).toBe(true);
  });

  it('rejects a non-boolean resumable flag', () => {
    expect(() => validatePayload(WSMessageType.UPLOAD_START, {
      uploadId: 'u1',
      fileName: 'a.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 1,
      resumable: 'yes',
    })).toThrow(InvalidPayloadError);
  });

  it('accepts a resume command', () => {
    expect(validatePayload(WSMessageType.CMD_UPLOAD_RESUME, { uploadId: 'u1' }))
      .toMatchObject({ uploadId: 'u1' });
  });

  it('accepts a resume response describing a completed upload', () => {
    const payload = validatePayload(WSMessageType.RESP_UPLOAD_RESUME, {
      uploadId: 'u1',
      receivedBytes: 10,
      nextSeq: 1,
      totalSize: 10,
      status: 'completed',
      savedPath: '/uploads/a.txt',
    }) as Record<string, unknown>;
    expect(payload.status).toBe('completed');
  });

  it('rejects an unknown resume status', () => {
    expect(() => validatePayload(WSMessageType.RESP_UPLOAD_RESUME, {
      uploadId: 'u1',
      receivedBytes: 0,
      nextSeq: 0,
      totalSize: 10,
      status: 'failed',
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a negative received byte count', () => {
    expect(() => validatePayload(WSMessageType.RESP_UPLOAD_RESUME, {
      uploadId: 'u1',
      receivedBytes: -1,
      nextSeq: 0,
      totalSize: 10,
    })).toThrow(InvalidPayloadError);
  });

  it('rejects a nextSeq above the chunk cap', () => {
    expect(() => validatePayload(WSMessageType.RESP_UPLOAD_RESUME, {
      uploadId: 'u1',
      receivedBytes: 0,
      nextSeq: 2_000_000,
      totalSize: 10,
    })).toThrow(InvalidPayloadError);
  });
});
