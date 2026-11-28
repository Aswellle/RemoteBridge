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
