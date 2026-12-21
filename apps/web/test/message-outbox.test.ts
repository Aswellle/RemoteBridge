import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_OUTBOX_ENTRIES,
  MAX_SEND_ATTEMPTS,
  OUTBOX_TTL_MS,
  clearOutbox,
  getOutboxEntry,
  listOutboxEntries,
  listPendingOutboxEntries,
  listUndeliveredOutboxEntries,
  nextRetryDelayMs,
  noteSendAttempt,
  outboxSizeForTests,
  putOutboxEntry,
  removeOutboxEntry,
  resetOutboxForTests,
  updateOutboxEntry,
  type OutboxEntry,
} from '../src/lib/message-outbox';

function entry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  return {
    id: 'm1',
    sessionId: 's1',
    content: 'hello',
    createdAt: Date.now(),
    state: 'queued',
    attempts: 0,
    ...overrides,
  };
}

describe('message outbox', () => {
  beforeEach(() => {
    resetOutboxForTests();
  });

  afterEach(() => {
    resetOutboxForTests();
  });

  it('stores a queued message and reads it back', () => {
    putOutboxEntry(entry());
    expect(getOutboxEntry('m1')).toMatchObject({ content: 'hello', state: 'queued' });
    expect(outboxSizeForTests()).toBe(1);
  });

  it('overwrites the same id instead of duplicating', () => {
    putOutboxEntry(entry());
    putOutboxEntry(entry({ content: 'updated' }));
    expect(outboxSizeForTests()).toBe(1);
    expect(getOutboxEntry('m1')?.content).toBe('updated');
  });

  it('scopes listing by session and sorts by creation time', () => {
    const now = Date.now();
    putOutboxEntry(entry({ id: 'b', createdAt: now - 200 }));
    putOutboxEntry(entry({ id: 'a', createdAt: now - 300 }));
    putOutboxEntry(entry({ id: 'x', sessionId: 's2', createdAt: now - 400 }));

    expect(listOutboxEntries('s1').map((e) => e.id)).toEqual(['a', 'b']);
    expect(listOutboxEntries('s2').map((e) => e.id)).toEqual(['x']);
  });

  it('only lists queued entries that are still retryable', () => {
    putOutboxEntry(entry({ id: 'queued' }));
    putOutboxEntry(entry({ id: 'accepted', state: 'accepted' }));
    putOutboxEntry(entry({ id: 'exhausted', attempts: MAX_SEND_ATTEMPTS }));
    expect(listPendingOutboxEntries('s1').map((e) => e.id)).toEqual(['queued']);
  });

  it('lists accepted entries for redelivery but not delivered ones', () => {
    // accepted 只代表 Relay 落库，Host 离线时投递会失败，仍需补投
    putOutboxEntry(entry({ id: 'queued' }));
    putOutboxEntry(entry({ id: 'accepted', state: 'accepted' }));
    putOutboxEntry(entry({ id: 'delivered', state: 'delivered' }));
    putOutboxEntry(entry({ id: 'exhausted', state: 'accepted', attempts: MAX_SEND_ATTEMPTS }));
    expect(listUndeliveredOutboxEntries('s1').map((e) => e.id)).toEqual(['queued', 'accepted']);
  });

  it('keeps the accepted state when a redelivery attempt is counted', () => {
    // 补投不能把状态降级成 queued：UI 会从「已保存」倒回「待发送」
    putOutboxEntry(entry({ id: 'm1', state: 'accepted' }));
    expect(noteSendAttempt('m1')).toBe(true);
    expect(getOutboxEntry('m1')).toMatchObject({ state: 'accepted', attempts: 1 });
  });

  it('drops entries past the TTL', () => {
    putOutboxEntry(entry({ createdAt: Date.now() - OUTBOX_TTL_MS - 1 }));
    expect(listOutboxEntries('s1')).toHaveLength(0);
  });

  it('marks the entry failed once retries are exhausted', () => {
    putOutboxEntry(entry());
    for (let i = 0; i < MAX_SEND_ATTEMPTS; i += 1) {
      noteSendAttempt('m1');
    }
    expect(getOutboxEntry('m1')?.state).toBe('failed');
    expect(listPendingOutboxEntries('s1')).toHaveLength(0);
  });

  it('records the server sequence without losing the state', () => {
    putOutboxEntry(entry());
    updateOutboxEntry('m1', { state: 'accepted', seq: 42 });
    expect(getOutboxEntry('m1')).toMatchObject({ state: 'accepted', seq: 42 });
  });

  it('removes and clears entries', () => {
    putOutboxEntry(entry({ id: 'a' }));
    putOutboxEntry(entry({ id: 'b' }));
    removeOutboxEntry('a');
    expect(outboxSizeForTests()).toBe(1);
    clearOutbox('s1');
    expect(outboxSizeForTests()).toBe(0);
  });

  it('caps the queue and prefers dropping terminal entries', () => {
    const now = Date.now();
    putOutboxEntry(entry({ id: 'done', state: 'delivered', createdAt: now - 5000 }));
    for (let i = 0; i < MAX_OUTBOX_ENTRIES; i += 1) {
      putOutboxEntry(entry({ id: `q${i}`, createdAt: now - 1000 + i }));
    }
    expect(outboxSizeForTests()).toBe(MAX_OUTBOX_ENTRIES);
    // 已送达的旧条目先被淘汰，待发条目保留
    expect(getOutboxEntry('done')).toBeNull();
  });

  it('backs off exponentially up to 30 seconds', () => {
    expect(nextRetryDelayMs(0)).toBe(0);
    expect(nextRetryDelayMs(1)).toBe(1000);
    expect(nextRetryDelayMs(3)).toBe(4000);
    expect(nextRetryDelayMs(10)).toBe(30_000);
  });

  it('returns null for unknown entries', () => {
    expect(getOutboxEntry('missing')).toBeNull();
    expect(updateOutboxEntry('missing', { state: 'accepted' })).toBeNull();
    expect(noteSendAttempt('missing')).toBe(false);
  });
});
