import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { TransferState } from '@remotebridge/shared';
import { TransferJournal, type TransferJournalRecord } from '../src/main/transfer/journal';

function record(overrides: Partial<TransferJournalRecord> = {}): TransferJournalRecord {
  return {
    transferId: 'u-1',
    sessionId: 'session-1',
    ownerDeviceId: 'client-1',
    direction: 'upload',
    fileName: 'a.txt',
    mimeType: 'text/plain',
    totalSize: 1024,
    sourceFingerprint: 'size=1024;mtime=1',
    tempPath: '/tmp/.rb-upload-1.part',
    state: TransferState.STREAMING,
    receivedOffset: 0,
    durableOffset: 0,
    nextExpectedSeq: 0,
    expiresAt: 2_000,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function createJournal(now = 1_000) {
  const db = new Database(':memory:');
  return { db, journal: new TransferJournal(db, { now: () => now }) };
}

describe('TransferJournal', () => {
  it('creates its table and stores a record', () => {
    const { journal } = createJournal();
    journal.begin(record());
    expect(journal.get('u-1')).toMatchObject({
      transferId: 'u-1',
      state: TransferState.STREAMING,
      durableOffset: 0,
      totalSize: 1024,
    });
  });

  it('does not overwrite an existing transfer on duplicate begin', () => {
    const { journal } = createJournal();
    journal.begin(record());
    journal.updateProgress('u-1', { receivedOffset: 256 });
    journal.begin(record({ receivedOffset: 0 }));
    expect(journal.get('u-1')?.receivedOffset).toBe(256);
  });

  it('advances durableOffset monotonically and never beyond received', () => {
    const { journal } = createJournal();
    journal.begin(record());
    journal.updateProgress('u-1', { receivedOffset: 512, durableOffset: 512 });
    expect(journal.get('u-1')).toMatchObject({ receivedOffset: 512, durableOffset: 512 });

    expect(() => journal.updateProgress('u-1', { durableOffset: 256 })).toThrow(/backwards/);
    expect(() => journal.updateProgress('u-1', { durableOffset: 1024 })).toThrow(/exceed/);
    expect(() => journal.updateProgress('u-1', { receivedOffset: 2048 })).toThrow(/totalSize/);
  });

  it('rejects progress for unknown transfers', () => {
    const { journal } = createJournal();
    expect(() => journal.updateProgress('missing', { receivedOffset: 1 })).toThrow(/unknown/);
  });

  it('commits checkpoints in a single transaction', () => {
    const { journal } = createJournal();
    journal.begin(record());
    journal.commitCheckpoint('u-1', {
      receivedOffset: 1024,
      durableOffset: 1024,
      nextExpectedSeq: 4,
    });
    expect(journal.get('u-1')).toMatchObject({
      receivedOffset: 1024,
      durableOffset: 1024,
      nextExpectedSeq: 4,
      state: TransferState.STREAMING,
    });
  });

  it('lists only resumable, unexpired records', () => {
    let now = 1_000;
    const db = new Database(':memory:');
    const journal = new TransferJournal(db, { now: () => now });
    journal.begin(record({ transferId: 'keep', durableOffset: 256, receivedOffset: 256 }));
    journal.begin(record({ transferId: 'done', state: TransferState.COMPLETED, expiresAt: 5_000 }));
    journal.begin(record({ transferId: 'stale', expiresAt: 900 }));

    expect(journal.listResumable().map((r) => r.transferId)).toEqual(['keep']);
    now = 2_000;
    expect(journal.listResumable().map((r) => r.transferId)).toEqual([]);
  });

  it('purges expired records and terminal records past TTL', () => {
    let now = 1_000;
    const db = new Database(':memory:');
    const journal = new TransferJournal(db, { now: () => now });
    const day = 24 * 60 * 60 * 1000;
    journal.begin(record({ transferId: 'expired', expiresAt: 1_200 }));
    journal.begin(record({ transferId: 'active', expiresAt: 10 * day }));
    journal.begin(record({ transferId: 'finished', state: TransferState.COMPLETED, expiresAt: 10 * day }));

    now = 1_500;
    expect(journal.purgeExpired()).toBe(1);
    expect(journal.get('expired')).toBeNull();
    expect(journal.get('active')).not.toBeNull();

    // 终态记录 24h 后才清理
    now = 1_000 + day / 2;
    expect(journal.purgeExpired()).toBe(0);
    expect(journal.get('finished')).not.toBeNull();

    now = 1_000 + day + 1;
    expect(journal.purgeExpired()).toBe(1);
    expect(journal.get('finished')).toBeNull();
    expect(journal.get('active')).not.toBeNull();
  });

  it('deletes records and reports terminal state', () => {
    const { journal } = createJournal();
    journal.begin(record({ state: TransferState.COMPLETED }));
    expect(journal.isTerminal('u-1')).toBe(true);
    expect(journal.delete('u-1')).toBe(true);
    expect(journal.delete('u-1')).toBe(false);
    expect(journal.get('u-1')).toBeNull();
  });
});
