import { describe, expect, it } from 'vitest';
import { validateMessage, InvalidPayloadError, WSMessageType } from '../src/index';

function envelope(type: WSMessageType, payload: unknown) {
  return { id: 'm1', type, payload, timestamp: Date.now() };
}

const upload = {
  uploadId: 'u-1',
  fileName: 'a.txt',
  mimeType: 'text/plain',
  category: 'documents',
  totalSize: 5,
};

describe('P2P transfer control schemas', () => {
  it('accepts a download start with token and range', () => {
    const msg = validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 't-1',
      mode: 'download',
      token: 'token-1',
      rangeStart: 0,
      rangeEnd: 4,
    }), 'client');
    expect(msg.payload).toMatchObject({ transferId: 't-1', mode: 'download', token: 'token-1' });
  });

  it('accepts an upload start whose transferId matches uploadId', () => {
    const msg = validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 'u-1',
      mode: 'upload',
      upload,
    }), 'client');
    expect(msg.payload).toMatchObject({ transferId: 'u-1', mode: 'upload' });
  });

  it('enforces mode/token/upload coupling', () => {
    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 't-1',
      mode: 'download',
    }))).toThrow(InvalidPayloadError);

    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 't-1',
      mode: 'upload',
      token: 'tok',
      upload,
    }))).toThrow(InvalidPayloadError);

    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 'different',
      mode: 'upload',
      upload,
    }))).toThrow(InvalidPayloadError);

    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 'u-1',
      mode: 'upload',
      upload,
      rangeStart: 0,
    }))).toThrow(InvalidPayloadError);
  });

  it('rejects invalid transferId characters', () => {
    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 'bad id',
      mode: 'download',
      token: 't',
    }))).toThrow(InvalidPayloadError);
  });

  it('validates host responses and directions', () => {
    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_TRANSFER_ACCEPTED, {
      transferId: 't-1',
      mode: 'download',
    }), 'host')).not.toThrow();

    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_TRANSFER_PROGRESS, {
      transferId: 't-1',
      mode: 'download',
      transferredBytes: 1,
      totalBytes: 2,
    }), 'host')).not.toThrow();

    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_TRANSFER_COMPLETE, {
      transferId: 't-1',
      mode: 'upload',
      sha256: 'a'.repeat(64),
    }), 'host')).not.toThrow();

    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_TRANSFER_ERROR, {
      transferId: 't-1',
      code: 'FS_ERROR',
      message: 'failed',
    }), 'host')).not.toThrow();

    // 错误方向
    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_TRANSFER_ACCEPTED, {
      transferId: 't-1',
      mode: 'download',
    }), 'client')).toThrow();
  });

  it('rejects malformed progress/complete payloads', () => {
    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_TRANSFER_PROGRESS, {
      transferId: 't-1',
      mode: 'download',
      transferredBytes: -1,
    }))).toThrow(InvalidPayloadError);

    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_TRANSFER_COMPLETE, {
      transferId: 't-1',
      mode: 'download',
      sha256: 'not-hex',
    }))).toThrow(InvalidPayloadError);
  });

  it('accepts a download start with an opaque p2pHandle', () => {
    const msg = validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 't-1',
      mode: 'download',
      p2pHandle: 'handle-1',
      rangeStart: 10,
    }), 'client');
    expect(msg.payload).toMatchObject({ p2pHandle: 'handle-1', mode: 'download' });
  });

  it('requires exactly one download authorization for download mode', () => {
    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 't-1',
      mode: 'download',
      token: 'tok',
      p2pHandle: 'h',
    }))).toThrow(InvalidPayloadError);

    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_START, {
      transferId: 'u-1',
      mode: 'upload',
      p2pHandle: 'h',
      upload,
    }))).toThrow(InvalidPayloadError);
  });

  it('validates upload stop and host-confirmed stopped responses', () => {
    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_UPLOAD_STOP, {
      transferId: 'u-1',
    }), 'client')).not.toThrow();

    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_UPLOAD_STOPPED, {
      transferId: 'u-1',
      status: 'paused',
      receivedBytes: 100,
      nextSeq: 1,
      totalSize: 200,
    }), 'host')).not.toThrow();

    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_UPLOAD_STOPPED, {
      transferId: 'u-1',
      status: 'paused',
      receivedBytes: 100,
      nextSeq: 1,
      totalSize: 200,
    }), 'client')).toThrow();

    expect(() => validateMessage(envelope(WSMessageType.RESP_P2P_UPLOAD_STOPPED, {
      transferId: 'u-1',
      status: 'running',
      receivedBytes: 1,
      nextSeq: 0,
      totalSize: 2,
    }))).toThrow(InvalidPayloadError);
  });

  it('accepts cancel with a bounded reason', () => {
    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_CANCEL, {
      transferId: 't-1',
      reason: 'user_cancel',
    }), 'client')).not.toThrow();

    expect(() => validateMessage(envelope(WSMessageType.CMD_P2P_TRANSFER_CANCEL, {
      transferId: 't-1',
      reason: 'other',
    }))).toThrow(InvalidPayloadError);
  });
});
