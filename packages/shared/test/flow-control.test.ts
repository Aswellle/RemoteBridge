import { describe, expect, it } from 'vitest';
import {
  BufferedAmountGate,
  DEFAULT_FLOW_HIGH_WATER,
} from '../src/transfer/flow-control';

function createGate(overrides: Partial<ConstructorParameters<typeof BufferedAmountGate>[0]> = {}) {
  let buffered = 0;
  let open = true;
  const gate = new BufferedAmountGate({
    getBufferedAmount: () => buffered,
    highWater: DEFAULT_FLOW_HIGH_WATER,
    isOpen: () => open,
    pollMs: 10,
    timeoutMs: 200,
    sleep: async () => { buffered = 0; },
    ...overrides,
  });
  return {
    gate,
    setBuffered: (v: number) => { buffered = v; },
    close: () => { open = false; },
  };
}

describe('BufferedAmountGate', () => {
  it('derives the low watermark from the high watermark', () => {
    const { gate } = createGate({ highWater: 8 * 1024 * 1024 });
    expect(gate.highWater).toBe(8 * 1024 * 1024);
    expect(gate.lowWater).toBe(4 * 1024 * 1024);
    expect(createGate({ highWater: 100, lowWater: 10 }).gate.lowWater).toBe(10);
  });

  it('passes through immediately when there is capacity', async () => {
    const { gate } = createGate();
    await expect(gate.waitForCapacity(1024)).resolves.toBeUndefined();
  });

  it('counts the pending frame against the high watermark', () => {
    const { gate, setBuffered } = createGate({ highWater: 1000 });
    setBuffered(900);
    expect(gate.hasCapacity(50)).toBe(true);
    expect(gate.hasCapacity(200)).toBe(false);
  });

  it('waits until the buffer drains below the high watermark', async () => {
    let buffered = 8 * 1024 * 1024;
    let polls = 0;
    const gate = new BufferedAmountGate({
      getBufferedAmount: () => buffered,
      highWater: 4 * 1024 * 1024,
      isOpen: () => true,
      pollMs: 5,
      timeoutMs: 200,
      sleep: async () => {
        polls++;
        buffered = 0;
      },
    });
    await gate.waitForCapacity(1024);
    expect(polls).toBe(1);
  });

  it('wakes up from the low-watermark callback instead of polling', async () => {
    let buffered = 8 * 1024 * 1024;
    let lowHandler: (() => void) | undefined;
    const gate = new BufferedAmountGate({
      getBufferedAmount: () => buffered,
      highWater: 4 * 1024 * 1024,
      isOpen: () => true,
      pollMs: 10_000,
      timeoutMs: 10_000,
      onLowWatermark: (handler) => {
        lowHandler = handler;
        return () => { lowHandler = undefined; };
      },
    });

    const waiting = gate.waitForCapacity(1024);
    buffered = 0;
    lowHandler?.();
    await expect(waiting).resolves.toBeUndefined();
    expect(lowHandler).toBeUndefined();
  });

  it('fails with capacity-timeout when the buffer never drains', async () => {
    const { gate } = createGate({
      getBufferedAmount: () => 8 * 1024 * 1024,
      highWater: 4 * 1024 * 1024,
      sleep: async () => {},
      pollMs: 50,
      timeoutMs: 100,
      now: (() => {
        let now = 0;
        return () => { now += 60; return now; };
      })(),
    });
    await expect(gate.waitForCapacity(1)).rejects.toMatchObject({ code: 'capacity-timeout' });
  });

  it('fails with closed when the underlying transport is gone', async () => {
    const { gate, setBuffered, close } = createGate({ sleep: async () => {} });
    setBuffered(8 * 1024 * 1024);
    close();
    await expect(gate.waitForCapacity(1)).rejects.toMatchObject({ code: 'closed' });
  });

  it('honors AbortSignal while waiting', async () => {
    const { gate, setBuffered } = createGate({ sleep: async () => {} });
    setBuffered(8 * 1024 * 1024);
    const controller = new AbortController();
    const waiting = gate.waitForCapacity(1, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'aborted' });
  });

  it('dispose releases the subscription and fails pending waits as closed', async () => {
    let unsubscribed = false;
    const gate = new BufferedAmountGate({
      getBufferedAmount: () => 8 * 1024 * 1024,
      highWater: 1024,
      isOpen: () => true,
      pollMs: 10_000,
      timeoutMs: 10_000,
      onLowWatermark: () => () => { unsubscribed = true; },
    });
    const waiting = gate.waitForCapacity(1);
    gate.dispose();
    await expect(waiting).rejects.toMatchObject({ code: 'closed' });
    expect(unsubscribed).toBe(true);
    await expect(gate.waitForCapacity(1)).rejects.toMatchObject({ code: 'closed' });
  });
});
