import { describe, expect, it } from 'vitest';
import {
  SEND_BUFFER_HIGH_WATER,
  waitForSendCapacity,
} from '../src/lib/send-backpressure';

describe('waitForSendCapacity', () => {
  it('returns ready immediately when below the high-water mark', async () => {
    let sleeps = 0;
    const result = await waitForSendCapacity({
      getBufferedAmount: () => SEND_BUFFER_HIGH_WATER,
      isOpen: () => true,
      sleep: async () => { sleeps++; },
    });
    expect(result).toBe('ready');
    expect(sleeps).toBe(0);
  });

  it('waits until the buffer drains below the high-water mark', async () => {
    let buffered = SEND_BUFFER_HIGH_WATER + 3 * 1024 * 1024;
    let sleeps = 0;
    const result = await waitForSendCapacity({
      getBufferedAmount: () => buffered,
      isOpen: () => true,
      highWater: SEND_BUFFER_HIGH_WATER,
      sleep: async () => {
        sleeps++;
        buffered -= 1024 * 1024;
      },
    });
    expect(result).toBe('ready');
    expect(sleeps).toBe(3);
  });

  it('stops waiting when the socket closes', async () => {
    const result = await waitForSendCapacity({
      getBufferedAmount: () => SEND_BUFFER_HIGH_WATER + 1,
      isOpen: () => false,
      sleep: async () => {},
    });
    expect(result).toBe('closed');
  });

  it('times out instead of buffering forever', async () => {
    let now = 0;
    const result = await waitForSendCapacity({
      getBufferedAmount: () => SEND_BUFFER_HIGH_WATER + 1,
      isOpen: () => true,
      timeoutMs: 100,
      pollMs: 25,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    expect(result).toBe('timeout');
  });

  it('reports closed if the socket closes right after draining', async () => {
    const result = await waitForSendCapacity({
      getBufferedAmount: () => 0,
      isOpen: () => false,
      sleep: async () => {},
    });
    expect(result).toBe('closed');
  });

  it('returns aborted when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let sleeps = 0;
    const result = await waitForSendCapacity({
      getBufferedAmount: () => SEND_BUFFER_HIGH_WATER + 1,
      isOpen: () => true,
      signal: controller.signal,
      sleep: async () => { sleeps++; },
    });
    expect(result).toBe('aborted');
    expect(sleeps).toBe(0);
  });

  it('stops waiting when the signal aborts during a poll', async () => {
    const controller = new AbortController();
    const result = await waitForSendCapacity({
      getBufferedAmount: () => SEND_BUFFER_HIGH_WATER + 1,
      isOpen: () => true,
      signal: controller.signal,
      sleep: async () => { controller.abort(); },
    });
    expect(result).toBe('aborted');
  });
});
