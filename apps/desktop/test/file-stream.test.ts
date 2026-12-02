import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { streamFileRange } from '../src/main/transfer/file-stream';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('streamFileRange', () => {
  let dir = '';
  let filePath = '';

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(__dirname, 'tmp-file-stream-'));
    filePath = path.join(dir, 'data.bin');
    fs.writeFileSync(filePath, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('streams the requested range in order with seq/eof metadata', async () => {
    const handle = await fsp.open(filePath, 'r');
    const chunks: Array<{ seq: number; eof: boolean; data: number[] }> = [];
    try {
      const result = await streamFileRange({
        handle,
        start: 0,
        end: 9,
        chunkSize: 4,
        signal: new AbortController().signal,
        sendChunk: (chunk, meta) => {
          chunks.push({ seq: meta.seq, eof: meta.eof, data: Array.from(chunk) });
          return true;
        },
      });

      expect(result.completed).toBe(true);
      expect(result.aborted).toBe(false);
      expect(result.sendFailed).toBe(false);
      expect(result.sentBytes).toBe(10);
      expect(chunks.map((c) => c.seq)).toEqual([0, 1, 2]);
      expect(chunks.map((c) => c.eof)).toEqual([false, false, true]);
      expect(chunks.flatMap((c) => c.data)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    } finally {
      await handle.close();
    }
  });

  it('reports incomplete when the file ends before the requested range', async () => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const result = await streamFileRange({
        handle,
        start: 0,
        end: 99,
        chunkSize: 4,
        signal: new AbortController().signal,
        sendChunk: () => true,
      });
      expect(result.completed).toBe(false);
      expect(result.sentBytes).toBe(10);
    } finally {
      await handle.close();
    }
  });

  it('stops reading after AbortSignal fires', async () => {
    const handle = await fsp.open(filePath, 'r');
    const controller = new AbortController();
    const chunks: number[][] = [];
    try {
      const result = await streamFileRange({
        handle,
        start: 0,
        end: 9,
        chunkSize: 2,
        signal: controller.signal,
        sendChunk: (chunk) => {
          chunks.push(Array.from(chunk));
          controller.abort();
          return true;
        },
      });
      expect(result.aborted).toBe(true);
      expect(result.completed).toBe(false);
      expect(chunks).toHaveLength(1);
    } finally {
      await handle.close();
    }
  });

  it('stops before reading when capacity wait fails', async () => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const result = await streamFileRange({
        handle,
        start: 0,
        end: 9,
        chunkSize: 4,
        signal: new AbortController().signal,
        beforeChunk: () => false,
        sendChunk: () => true,
      });
      expect(result.sendFailed).toBe(true);
      expect(result.sentBytes).toBe(0);
    } finally {
      await handle.close();
    }
  });

  it('stops when sendChunk reports the sender is gone', async () => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const result = await streamFileRange({
        handle,
        start: 0,
        end: 9,
        chunkSize: 4,
        signal: new AbortController().signal,
        sendChunk: () => false,
      });
      expect(result.sendFailed).toBe(true);
      expect(result.completed).toBe(false);
    } finally {
      await handle.close();
    }
  });
});
