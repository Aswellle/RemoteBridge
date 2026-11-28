import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { waitForDrainOrClose } from '../src/utils/http-drain';

describe('waitForDrainOrClose', () => {
  it('resolves when the stream drains', async () => {
    const stream = new EventEmitter();
    const waiting = waitForDrainOrClose(stream);

    stream.emit('drain');
    await expect(waiting).resolves.toBeUndefined();
    expect(stream.listenerCount('drain')).toBe(0);
    expect(stream.listenerCount('close')).toBe(0);
    expect(stream.listenerCount('error')).toBe(0);
  });

  it('resolves when the client disconnects (close)', async () => {
    const stream = new EventEmitter();
    const waiting = waitForDrainOrClose(stream);

    stream.emit('close');
    await expect(waiting).resolves.toBeUndefined();
    expect(stream.listenerCount('drain')).toBe(0);
  });

  it('resolves on a stream error instead of hanging', async () => {
    const stream = new EventEmitter();
    const waiting = waitForDrainOrClose(stream);

    stream.emit('error', new Error('socket hang up'));
    await expect(waiting).resolves.toBeUndefined();
    expect(stream.listenerCount('error')).toBe(0);
  });
});
