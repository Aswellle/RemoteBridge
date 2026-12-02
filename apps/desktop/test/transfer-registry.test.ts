import { describe, expect, it } from 'vitest';
import { TransferTransportRegistry } from '../src/main/transfer/transfer-registry';

describe('TransferTransportRegistry', () => {
  it('locks a transfer to one transport until released', () => {
    const registry = new TransferTransportRegistry();
    expect(registry.bind('t1', 'ws')).toBe(true);
    expect(registry.get('t1')).toBe('ws');
    expect(registry.bind('t1', 'ws')).toBe(false);
    expect(registry.bind('t1', 'p2p')).toBe(false);

    expect(registry.release('t1')).toBe(true);
    expect(registry.get('t1')).toBeUndefined();
    expect(registry.bind('t1', 'p2p')).toBe(true);
  });

  it('allows independent transfers on different transports', () => {
    const registry = new TransferTransportRegistry();
    expect(registry.bind('ws-1', 'ws')).toBe(true);
    expect(registry.bind('p2p-1', 'p2p')).toBe(true);
    expect(registry.has('ws-1')).toBe(true);
    expect(registry.has('p2p-1')).toBe(true);
  });

  it('clear releases everything', () => {
    const registry = new TransferTransportRegistry();
    registry.bind('a', 'ws');
    registry.bind('b', 'p2p');
    registry.clear();
    expect(registry.has('a')).toBe(false);
    expect(registry.has('b')).toBe(false);
  });
});
