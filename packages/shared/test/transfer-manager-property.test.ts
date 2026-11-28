import { describe, it, expect } from 'vitest';
import { BaseTransferManager } from '../src/transfer/manager';
import { TransferState, isTerminalTransferState } from '../src/transfer/model';
import type { TransferEvent } from '../src/transfer/model';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function begin(manager: BaseTransferManager, id: string, sessionId = 's1'): string {
  return manager.begin({
    transferId: id,
    direction: 'download',
    fileName: `${id}.bin`,
    mimeType: 'application/octet-stream',
    totalBytes: 1000,
    sessionId,
  });
}

describe('BaseTransferManager — terminal-state invariants (property)', () => {
  for (let seed = 1; seed <= 30; seed++) {
    it(`seed ${seed}: never leaves a terminal state or decreases bytes`, () => {
      const rand = mulberry32(seed);
      const manager = new BaseTransferManager({ maxRetainedTerminal: 8 });
      const events: TransferEvent[] = [];
      manager.on((event) => events.push(event));

      const ids: string[] = [];
      let nextId = 0;

      for (let step = 0; step < 80; step++) {
        const roll = rand();
        if (ids.length === 0 || roll < 0.2) {
          const id = `t${nextId++}`;
          begin(manager, id, `s${seed % 3}`);
          ids.push(id);
          continue;
        }

        const id = ids[Math.floor(rand() * ids.length)];
        const before = manager.get(id);
        const beforeState = before?.state;
        const beforeBytes = before?.transferredBytes ?? 0;
        const op = Math.floor(rand() * 6);

        if (op === 0) {
          manager.markStreaming(id);
        } else if (op === 1) {
          manager.recordBytes(id, Math.floor(rand() * 100));
        } else if (op === 2) {
          manager.complete(id);
        } else if (op === 3) {
          manager.fail(id, 'injected failure');
        } else if (op === 4) {
          manager.cancel(id, 'timeout');
        } else {
          // 重复 begin 不能覆盖已有记录（尤其终态）；已被淘汰的 id 不重新创建，
          // 否则会引入第二个逻辑传输，干扰终态不变量
          if (manager.get(id)) {
            begin(manager, id);
          }
        }

        const after = manager.get(id);
        if (!beforeState) {
          // 已被终态淘汰策略移除：后续操作必须是 no-op
          expect(after).toBeUndefined();
          continue;
        }

        if (isTerminalTransferState(beforeState)) {
          expect(after?.state).toBe(beforeState);
          expect(after?.transferredBytes).toBe(beforeBytes);
          continue;
        }

        expect(after).toBeDefined();
        const afterState = after!.state;
        if (op === 0) {
          expect(afterState).toBe(TransferState.STREAMING);
        } else if (op === 2) {
          expect(afterState).toBe(TransferState.COMPLETED);
        } else if (op === 3) {
          expect(afterState).toBe(TransferState.FAILED);
        } else if (op === 4) {
          expect(afterState).toBe(TransferState.CANCELLED);
        } else {
          expect(afterState).toBe(beforeState);
        }
        // bytes 只增不减（recordBytes 忽略非正值；其他操作不改字节）
        expect(after!.transferredBytes).toBeGreaterThanOrEqual(beforeBytes);
      }

      const active = manager.getActive();
      expect(active.every((record) => !isTerminalTransferState(record.state))).toBe(true);
      expect(manager.retainedTerminalCount()).toBeLessThanOrEqual(8);
      for (const record of manager.getActive()) {
        expect(Object.values(TransferState)).toContain(record.state);
      }

      // 终态转移最多一次：同一 transferId 不会出现两个不同的终态 state 事件
      const terminalByTransfer = new Map<string, TransferState>();
      for (const event of events) {
        if (event.type !== 'state' || !isTerminalTransferState(event.state)) continue;
        const previousTerminal = terminalByTransfer.get(event.transferId);
        if (previousTerminal) {
          expect(previousTerminal).toBe(event.state);
        }
        terminalByTransfer.set(event.transferId, event.state);
      }
    });
  }
});

describe('BaseTransferManager — explicit terminal guards', () => {
  it('refuses every mutation after completion', () => {
    const manager = new BaseTransferManager();
    begin(manager, 'done');
    manager.complete('done');
    const before = { ...manager.get('done')! };

    manager.markStreaming('done');
    manager.recordBytes('done', 500);
    manager.fail('done', 'late failure');
    expect(manager.cancel('done', 'user_cancel')).toBe(false);

    expect(manager.get('done')).toMatchObject({
      state: TransferState.COMPLETED,
      transferredBytes: before.transferredBytes,
    });
  });

  it('keeps the first terminal reason when failure arrives after cancellation', () => {
    const manager = new BaseTransferManager();
    begin(manager, 'cancelled');
    expect(manager.cancel('cancelled', 'user_cancel')).toBe(true);
    manager.fail('cancelled', 'late failure', 'WRITE_ERROR');

    const record = manager.get('cancelled')!;
    expect(record.state).toBe(TransferState.CANCELLED);
    expect(record.errorMessage).toBeUndefined();
    expect(record.cancelReason).toBe('user_cancel');
  });

  it('ignores non-positive and non-finite byte counts', () => {
    const manager = new BaseTransferManager();
    begin(manager, 'bytes');
    manager.recordBytes('bytes', 10);
    manager.recordBytes('bytes', 0);
    manager.recordBytes('bytes', -5);
    manager.recordBytes('bytes', Number.NaN);
    expect(manager.get('bytes')!.transferredBytes).toBe(10);
  });

  it('does not reset a transfer when begin is called twice with the same id', () => {
    const manager = new BaseTransferManager();
    begin(manager, 'once');
    manager.markStreaming('once');
    manager.recordBytes('once', 42);
    begin(manager, 'once');

    expect(manager.get('once')).toMatchObject({
      state: TransferState.STREAMING,
      transferredBytes: 42,
    });
  });

  it('bounds retained terminal records', () => {
    const manager = new BaseTransferManager({ maxRetainedTerminal: 3 });
    for (let i = 0; i < 10; i++) {
      begin(manager, `t${i}`);
      manager.complete(`t${i}`);
    }
    expect(manager.getActive()).toHaveLength(0);
    expect(manager.retainedTerminalCount()).toBe(3);
    // 最早的终态记录已被淘汰，最近的仍在
    expect(manager.get('t0')).toBeUndefined();
    expect(manager.get('t9')?.state).toBe(TransferState.COMPLETED);
  });

  it('cancels only the matching session', () => {
    const manager = new BaseTransferManager();
    begin(manager, 'a', 'session-a');
    begin(manager, 'b', 'session-a');
    begin(manager, 'c', 'session-b');
    expect(manager.cancelSession('session-a', 'session_revoked')).toBe(2);
    expect(manager.get('a')!.state).toBe(TransferState.CANCELLED);
    expect(manager.get('b')!.state).toBe(TransferState.CANCELLED);
    expect(manager.get('c')!.state).toBe(TransferState.PENDING);
  });
});
