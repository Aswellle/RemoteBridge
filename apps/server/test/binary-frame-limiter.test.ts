import { describe, it, expect } from 'vitest';
import { BinaryFrameLimiter } from '../src/ws/binary-frame-limiter';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('BinaryFrameLimiter', () => {
  it('caps concurrency and reports overload when the waiter queue is full', async () => {
    const limiter = new BinaryFrameLimiter(2, 1);
    const gates = [deferred(), deferred(), deferred()];
    let concurrent = 0;
    let maxConcurrent = 0;
    let thirdStarted = false;

    const tasks = gates.map((gate, index) => limiter.run(async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      if (index === 2) thirdStarted = true;
      await gate.promise;
      concurrent--;
    }));

    await tick();
    expect(limiter.activeCount).toBe(2);
    expect(limiter.waitingCount).toBe(1);
    expect(limiter.isOverloaded()).toBe(true);
    expect(thirdStarted).toBe(false);

    gates[0].resolve();
    await tasks[0];
    await tick();
    expect(thirdStarted).toBe(true);
    expect(limiter.waitingCount).toBe(0);
    expect(limiter.isOverloaded()).toBe(false);

    gates[1].resolve();
    gates[2].resolve();
    await Promise.all(tasks);
    expect(maxConcurrent).toBe(2);
    expect(limiter.activeCount).toBe(0);
  });

  it('runs work immediately below the concurrency cap', async () => {
    const limiter = new BinaryFrameLimiter(1, 1);
    await expect(limiter.run(async () => 'ok')).resolves.toBe('ok');
    expect(limiter.activeCount).toBe(0);
    expect(limiter.waitingCount).toBe(0);
  });
});
