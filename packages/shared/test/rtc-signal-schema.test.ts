import { describe, expect, it } from 'vitest';
import {
  validateMessage,
  InvalidPayloadError,
  MESSAGE_DIRECTION,
  WSMessageType,
} from '../src/index';

function offer(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind: 'offer',
    sessionId: 'session-1',
    signalId: 'signal-1',
    description: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
    sentAt: Date.now(),
    ...overrides,
  };
}

function envelope(payload: unknown) {
  return {
    id: 'msg-1',
    type: WSMessageType.RTC_SIGNAL,
    payload,
    timestamp: Date.now(),
  };
}

describe('RTC_SIGNAL schema', () => {
  it('accepts offer/answer/candidate/control signals from both roles', () => {
    const messages = [
      offer(),
      offer({
        kind: 'answer',
        signalId: 'signal-2',
        description: { type: 'answer', sdp: 'v=0\r\na=recvonly\r\n' },
      }),
      offer({
        kind: 'ice-candidate',
        signalId: 'signal-3',
        description: undefined,
        candidate: {
          candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
          usernameFragment: 'abcd',
        },
      }),
      offer({ kind: 'ice-complete', signalId: 'signal-4', description: undefined }),
      offer({ kind: 'restart', signalId: 'signal-5', description: undefined }),
      offer({ kind: 'close', signalId: 'signal-6', description: undefined }),
    ];

    for (const payload of messages) {
      expect(() => validateMessage(envelope(payload), 'client')).not.toThrow();
      expect(() => validateMessage(envelope(payload), 'host')).not.toThrow();
    }
    expect(MESSAGE_DIRECTION[WSMessageType.RTC_SIGNAL]).toBe('both');
  });

  it('normalizes fields and drops unknown ones', () => {
    const validated = validateMessage(
      envelope(offer({ clientId: 'client-1', hostId: 'attacker', extra: true })),
      'client',
    );
    expect(validated.payload).toMatchObject({
      version: 1,
      kind: 'offer',
      sessionId: 'session-1',
      signalId: 'signal-1',
      clientId: 'client-1',
    });
    expect((validated.payload as Record<string, unknown>).hostId).toBeUndefined();
    expect((validated.payload as Record<string, unknown>).extra).toBeUndefined();
  });

  it('rejects bad versions, ids and timestamps', () => {
    expect(() => validateMessage(envelope(offer({ version: 2 })))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(envelope(offer({ sessionId: '' })))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(envelope(offer({ signalId: '' })))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(envelope(offer({ sentAt: -1 })))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(envelope(offer({ sentAt: 1.5 })))).toThrow(InvalidPayloadError);
  });

  it('enforces SDP and candidate size limits', () => {
    expect(() =>
      validateMessage(envelope(offer({
        description: { type: 'offer', sdp: 'x'.repeat(64 * 1024 + 1) },
      }))),
    ).toThrow(InvalidPayloadError);

    expect(() =>
      validateMessage(envelope(offer({
        kind: 'ice-candidate',
        description: undefined,
        candidate: { candidate: 'c'.repeat(4097) },
      }))),
    ).toThrow(InvalidPayloadError);
  });

  it('enforces kind/description/candidate coupling', () => {
    expect(() =>
      validateMessage(envelope(offer({ description: undefined }))),
    ).toThrow(InvalidPayloadError);

    expect(() =>
      validateMessage(envelope(offer({
        description: { type: 'answer', sdp: 'v=0' },
      }))),
    ).toThrow(InvalidPayloadError);

    expect(() =>
      validateMessage(envelope(offer({
        candidate: { candidate: 'candidate:1' },
      }))),
    ).toThrow(InvalidPayloadError);

    expect(() =>
      validateMessage(envelope(offer({ kind: 'ice-candidate', description: undefined }))),
    ).toThrow(InvalidPayloadError);

    expect(() =>
      validateMessage(envelope(offer({
        kind: 'close',
        candidate: { candidate: 'candidate:1' },
      }))),
    ).toThrow(InvalidPayloadError);
  });

  it('validates candidate field types', () => {
    expect(() =>
      validateMessage(envelope(offer({
        kind: 'ice-candidate',
        description: undefined,
        candidate: { candidate: 'candidate:1', sdpMid: 42 },
      }))),
    ).toThrow(InvalidPayloadError);

    expect(() =>
      validateMessage(envelope(offer({
        kind: 'ice-candidate',
        description: undefined,
        candidate: { candidate: 'candidate:1', sdpMLineIndex: 70000 },
      }))),
    ).toThrow(InvalidPayloadError);
  });
});

const VALID_FINGERPRINT = `sha-256 ${Array.from({ length: 32 }, () => 'AB').join(':')}`;
const VALID_HOST_IDENTITY = {
  version: 1,
  algorithm: 'ecdsa-p256-sha256',
  publicKey: 'A'.repeat(87),
  fingerprint: VALID_FINGERPRINT,
  signature: 'B'.repeat(86),
};

describe('RTC_SIGNAL host identity fields', () => {
  it('accepts challenge in offer and hostIdentity in answer', () => {
    const offerPayload = offer({ challenge: 'c'.repeat(43) });
    const validatedOffer = validateMessage(envelope(offerPayload), 'client');
    expect((validatedOffer.payload as Record<string, unknown>).challenge).toBe('c'.repeat(43));

    const answerPayload = offer({
      kind: 'answer',
      signalId: 'signal-answer',
      description: { type: 'answer', sdp: 'v=0\r\na=recvonly\r\n' },
      hostIdentity: { ...VALID_HOST_IDENTITY, fingerprint: VALID_FINGERPRINT.toLowerCase() },
    });
    const validatedAnswer = validateMessage(envelope(answerPayload), 'host');
    expect((validatedAnswer.payload as Record<string, unknown>).hostIdentity).toEqual(VALID_HOST_IDENTITY);
  });

  it('rejects challenge/hostIdentity on the wrong kinds', () => {
    expect(() =>
      validateMessage(envelope(offer({
        kind: 'answer',
        description: { type: 'answer', sdp: 'v=0' },
        challenge: 'c'.repeat(43),
      }))),
    ).toThrow(InvalidPayloadError);

    expect(() =>
      validateMessage(envelope(offer({
        kind: 'ice-candidate',
        description: undefined,
        candidate: { candidate: 'candidate:1' },
        hostIdentity: VALID_HOST_IDENTITY,
      }))),
    ).toThrow(InvalidPayloadError);

    expect(() =>
      validateMessage(envelope(offer({ hostIdentity: VALID_HOST_IDENTITY }))),
    ).toThrow(InvalidPayloadError);
  });

  it('rejects malformed challenge and hostIdentity', () => {
    expect(() => validateMessage(envelope(offer({ challenge: 'short' })))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(envelope(offer({ challenge: 'bad char!'.repeat(4) })))).toThrow(InvalidPayloadError);

    const answerBase = {
      kind: 'answer',
      description: { type: 'answer', sdp: 'v=0' },
    };
    expect(() =>
      validateMessage(envelope(offer({
        ...answerBase,
        hostIdentity: { ...VALID_HOST_IDENTITY, algorithm: 'rsa-sha1' },
      }))),
    ).toThrow(InvalidPayloadError);
    expect(() =>
      validateMessage(envelope(offer({
        ...answerBase,
        hostIdentity: { ...VALID_HOST_IDENTITY, fingerprint: 'sha-256 not-a-fingerprint' },
      }))),
    ).toThrow(InvalidPayloadError);
    expect(() =>
      validateMessage(envelope(offer({
        ...answerBase,
        hostIdentity: { ...VALID_HOST_IDENTITY, publicKey: 'short' },
      }))),
    ).toThrow(InvalidPayloadError);
    expect(() =>
      validateMessage(envelope(offer({
        ...answerBase,
        hostIdentity: { ...VALID_HOST_IDENTITY, signature: 'short' },
      }))),
    ).toThrow(InvalidPayloadError);
    expect(() =>
      validateMessage(envelope(offer({
        ...answerBase,
        hostIdentity: { ...VALID_HOST_IDENTITY, version: 2 },
      }))),
    ).toThrow(InvalidPayloadError);
  });
});

describe('RTC_SIGNAL peer generation fields', () => {
  it('accepts optional peerGeneration and signalSeq and passes them through', () => {
    const message = validateMessage(envelope(offer({ peerGeneration: 3, signalSeq: 12 })));
    expect(message.payload).toMatchObject({ peerGeneration: 3, signalSeq: 12 });
  });

  it('omits the fields when the sender does not provide them', () => {
    const message = validateMessage(envelope(offer()));
    expect(message.payload).not.toHaveProperty('peerGeneration');
    expect(message.payload).not.toHaveProperty('signalSeq');
  });

  it('rejects out-of-range or non-integer values', () => {
    expect(() => validateMessage(envelope(offer({ peerGeneration: 65536 })))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(envelope(offer({ peerGeneration: -1 })))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(envelope(offer({ signalSeq: 1.5 })))).toThrow(InvalidPayloadError);
  });
});

describe('RTC_SIGNAL restart negotiation', () => {
  const base = { peerGeneration: 2, signalSeq: 1 };

  it('accepts every restart kind with a structured restart payload', () => {
    const kinds: Array<[string, Record<string, unknown>]> = [
      ['restart', { reason: 'ice failed', nonce: 'nonce_12345' }],
      ['restart-accepted', { nextGeneration: 3 }],
      ['restart-complete', { nextGeneration: 3, selectedPath: 'turn' }],
      ['restart-failed', { code: 'ICE_FAILED', retryAfterMs: 2000, fallbackAllowed: true }],
    ];
    for (const [kind, restart] of kinds) {
      const message = validateMessage(envelope(offer({ ...base, kind, restart, description: undefined })));
      expect(message.payload).toMatchObject({ kind, restart });
    }
  });

  it('rejects restart payloads on non-restart kinds', () => {
    expect(() => validateMessage(envelope(offer({ restart: { reason: 'x' } })))).toThrow(InvalidPayloadError);
    expect(() =>
      validateMessage(envelope(offer({ kind: 'close', restart: { reason: 'x' }, description: undefined }))),
    ).toThrow(InvalidPayloadError);
  });

  it('rejects malformed restart fields', () => {
    const asKind = (restart: Record<string, unknown>) =>
      envelope(offer({ ...base, kind: 'restart', restart, description: undefined }));
    expect(() => validateMessage(asKind({ nonce: 'short' }))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(asKind({ nextGeneration: -1 }))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(asKind({ selectedPath: 'relay' }))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(asKind({ retryAfterMs: 10_000_000 }))).toThrow(InvalidPayloadError);
    expect(() => validateMessage(asKind({ fallbackAllowed: 'yes' }))).toThrow(InvalidPayloadError);
  });

  it('sanitizes restart reason text', () => {
    const message = validateMessage(envelope(offer({
      ...base,
      kind: 'restart',
      restart: { reason: 'ice failed: 10.0.0.7:3478' },
      description: undefined,
    })));
    const reason = (message.payload as { restart?: { reason?: string } }).restart?.reason ?? '';
    expect(reason).not.toContain('10.0.0.7');
  });
});
