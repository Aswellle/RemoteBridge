import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBoundedResponse } from '../src/lib/preview/bounded-read';

function streamOf(chunks: Uint8Array[], onCancel?: () => void): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]);
      index += 1;
    },
    cancel() {
      onCancel?.();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
}

describe('readBoundedResponse', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stops reading once the limit is reached and cancels the stream', async () => {
    const cancelled = vi.fn();
    // 10 个 1KB 块，只允许读 2.5KB
    const chunks = Array.from({ length: 10 }, () => new Uint8Array(1024).fill(7));
    const blob = await readBoundedResponse(streamOf(chunks, cancelled), 2560);

    expect(blob.size).toBe(2560);
    // 读满即取消：剩余 7.5KB 不会被读进内存
    expect(cancelled).toHaveBeenCalled();
  });

  it('returns the whole body when it is smaller than the limit', async () => {
    const blob = await readBoundedResponse(
      streamOf([new Uint8Array(100), new Uint8Array(50)]),
      10_000,
    );
    expect(blob.size).toBe(150);
  });

  it('preserves the content type', async () => {
    const blob = await readBoundedResponse(streamOf([new Uint8Array(10)]), 100);
    expect(blob.type).toBe('text/plain');
  });

  it('truncates exactly at the limit for a single oversized chunk', async () => {
    const blob = await readBoundedResponse(streamOf([new Uint8Array(5000).fill(1)]), 1234);
    expect(blob.size).toBe(1234);
  });

  it('returns an empty blob for an empty body', async () => {
    const blob = await readBoundedResponse(streamOf([]), 100);
    expect(blob.size).toBe(0);
  });
});
