import { describe, expect, it } from 'vitest';
import { RELAY_UPLOAD_BUFFER_LIMIT, type RespP2pTransferAckPayload } from '@remotebridge/shared';
import {
  DEFAULT_ACK_WINDOW_BYTES,
  UploadAckTracker,
  getUploadAckTracker,
  releaseUploadAckTracker,
  resetUploadAckTrackersForTests,
  resolveUploadAck,
} from '@/lib/upload-ack';

function ack(overrides: Partial<RespP2pTransferAckPayload> = {}): RespP2pTransferAckPayload {
  return {
    transferId: 'u-1',
    attemptId: 'a-1',
    peerGeneration: 0,
    ackKind: 'written',
    nextExpectedSeq: 1,
    receivedOffset: 256 * 1024,
    durableOffset: 0,
    updatedAt: 1,
    ...overrides,
  };
}

describe('UploadAckTracker', () => {
  it('starts with no in-flight bytes and keeps the window below the relay buffer cap', () => {
    const tracker = new UploadAckTracker({ transferId: 'u-1' });
    expect(tracker.inFlightBytes).toBe(0);
    // 窗口必须显著小于 Relay 的出站缓冲上限：相等时窗口填满的同一刻缓冲就越界，
    // Relay 会以 4009 断开，任何超过窗口大小的上传都必然中断。
    expect(DEFAULT_ACK_WINDOW_BYTES).toBe(4 * 1024 * 1024);
    expect(DEFAULT_ACK_WINDOW_BYTES).toBeLessThan(RELAY_UPLOAD_BUFFER_LIMIT);
  });

  it('counts sent bytes and releases them on ACK', () => {
    const tracker = new UploadAckTracker({ transferId: 'u-1' });
    tracker.recordSent(1024);
    tracker.recordSent(1024);
    expect(tracker.inFlightBytes).toBe(2048);

    expect(tracker.applyAck(ack({ receivedOffset: 1024 }))).toBe(true);
    expect(tracker.inFlightBytes).toBe(1024);
    expect(tracker.offsets).toMatchObject({ sent: 2048, acked: 1024, durable: 0 });
  });

  it('ignores ACKs for other transfers, backwards offsets and unsent bytes', () => {
    const tracker = new UploadAckTracker({ transferId: 'u-1' });
    tracker.recordSent(4096);
    tracker.applyAck(ack({ receivedOffset: 2048 }));

    expect(tracker.applyAck(ack({ transferId: 'u-2', receivedOffset: 4096 }))).toBe(false);
    expect(tracker.applyAck(ack({ receivedOffset: 1024 }))).toBe(false);
    expect(tracker.applyAck(ack({ receivedOffset: 8192 }))).toBe(false);
    expect(tracker.offsets.acked).toBe(2048);
  });

  it('tracks the durable offset only from checkpointed ACKs', () => {
    const tracker = new UploadAckTracker({ transferId: 'u-1' });
    tracker.recordSent(4096);
    tracker.applyAck(ack({ receivedOffset: 2048, durableOffset: 2048 }));
    expect(tracker.offsets.durable).toBe(0);

    tracker.applyAck(ack({
      ackKind: 'checkpointed',
      receivedOffset: 4096,
      durableOffset: 4096,
    }));
    expect(tracker.offsets.durable).toBe(4096);

    // 倒退的 durable 不生效
    tracker.applyAck(ack({
      ackKind: 'checkpointed',
      receivedOffset: 4096,
      durableOffset: 1024,
    }));
    expect(tracker.offsets.durable).toBe(4096);
  });

  it('passes immediately while below the window', async () => {
    const tracker = new UploadAckTracker({ transferId: 'u-1', maxInFlight: 4096 });
    tracker.recordSent(1024);
    await expect(tracker.waitForWindow()).resolves.toBe('ready');
  });

  it('waits for ACKs to reopen a full window', async () => {
    let now = 0;
    const tracker = new UploadAckTracker({
      transferId: 'u-1',
      maxInFlight: 2048,
      timeoutMs: 10_000,
      now: () => now,
      sleep: async () => {
        now += 10;
        tracker.applyAck(ack({ receivedOffset: 4096 }));
      },
    });
    tracker.recordSent(4096);
    await expect(tracker.waitForWindow()).resolves.toBe('ready');
    expect(tracker.inFlightBytes).toBe(0);
  });

  it('times out when the receiver stops acknowledging', async () => {
    let now = 0;
    const tracker = new UploadAckTracker({
      transferId: 'u-1',
      maxInFlight: 2048,
      timeoutMs: 100,
      now: () => now,
      sleep: async () => { now += 40; },
    });
    tracker.recordSent(4096);
    await expect(tracker.waitForWindow()).resolves.toBe('timeout');
  });

  it('honors an aborted signal', async () => {
    const controller = new AbortController();
    const tracker = new UploadAckTracker({ transferId: 'u-1', maxInFlight: 1024 });
    tracker.recordSent(4096);
    controller.abort();
    await expect(tracker.waitForWindow(controller.signal)).resolves.toBe('aborted');
  });
});

describe('upload ack registry', () => {
  it('creates and releases per-transfer trackers', () => {
    resetUploadAckTrackersForTests();
    const tracker = getUploadAckTracker('u-1', 512);
    expect(tracker.offsets).toMatchObject({ sent: 512, acked: 512 });
    expect(getUploadAckTracker('u-1')).toBe(tracker);

    expect(resolveUploadAck(ack({ receivedOffset: 1024 }))).toBe(false);
    tracker.recordSent(1024);
    expect(resolveUploadAck(ack({ receivedOffset: 1024 }))).toBe(true);

    releaseUploadAckTracker('u-1');
    expect(resolveUploadAck(ack({ receivedOffset: 1024 }))).toBe(false);
  });
});
