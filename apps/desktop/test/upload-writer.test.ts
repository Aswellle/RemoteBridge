import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  UploadWriteError,
  closeWriteStream,
  syncWriteStream,
  uploadWriteErrorCode,
  writeChunkToStream,
} from '../src/main/transfer/upload-writer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function waitForClose(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve) => stream.once('close', () => resolve()));
}

describe('upload-writer', () => {
  let dir = '';
  let counter = 0;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(__dirname, 'tmp-upload-writer-'));
  });

  afterAll(async () => {
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });

  function tempFile(): string {
    counter++;
    return path.join(dir, `file-${counter}.bin`);
  }

  it('writes chunks in order and closes the stream', async () => {
    const target = tempFile();
    const stream = fs.createWriteStream(target, { flags: 'wx', mode: 0o600 });

    await writeChunkToStream(stream, Buffer.from([1, 2, 3]));
    await writeChunkToStream(stream, Buffer.from([4, 5]));
    await closeWriteStream(stream);

    expect(Array.from(fs.readFileSync(target))).toEqual([1, 2, 3, 4, 5]);
  });

  it('rejects writes after the stream is destroyed', async () => {
    const stream = fs.createWriteStream(tempFile(), { flags: 'wx', mode: 0o600 });
    stream.destroy();
    await waitForClose(stream);

    await expect(writeChunkToStream(stream, Buffer.from([1]))).rejects.toMatchObject({
      code: 'WRITE_STREAM_CLOSED',
    });
  });

  it('rejects when the stream closes while waiting for drain', async () => {
    const stream = fs.createWriteStream(tempFile(), { flags: 'wx', mode: 0o600 });
    // 强制 write() 返回 false，进入 drain 等待分支
    Object.defineProperty(stream, 'write', {
      value: () => {
        setImmediate(() => stream.emit('close'));
        return false;
      },
    });

    const err = await writeChunkToStream(stream, Buffer.from([1])).catch((e) => e);
    expect(err).toBeInstanceOf(UploadWriteError);
    expect(err.code).toBe('WRITE_STREAM_CLOSED');
  });

  it('rejects when the stream errors while waiting for drain', async () => {
    const stream = fs.createWriteStream(tempFile(), { flags: 'wx', mode: 0o600 });
    Object.defineProperty(stream, 'write', {
      value: () => {
        setImmediate(() => stream.emit('error', new Error('ENOSPC')));
        return false;
      },
    });

    const err = await writeChunkToStream(stream, Buffer.from([1])).catch((e) => e);
    expect(err).toBeInstanceOf(UploadWriteError);
    expect(err.code).toBe('WRITE_STREAM_ERROR');
    expect(String(err.cause)).toContain('ENOSPC');
  });

  it('rejects with WRITE_BACKPRESSURE_TIMEOUT when drain never fires', async () => {
    const stream = fs.createWriteStream(tempFile(), { flags: 'wx', mode: 0o600 });
    Object.defineProperty(stream, 'write', { value: () => false });

    const err = await writeChunkToStream(stream, Buffer.from([1]), { drainTimeoutMs: 20 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(UploadWriteError);
    expect(err.code).toBe('WRITE_BACKPRESSURE_TIMEOUT');
    stream.destroy();
  });

  it('treats closing an already-destroyed stream as a no-op', async () => {
    const stream = fs.createWriteStream(tempFile(), { flags: 'wx', mode: 0o600 });
    stream.destroy();
    await waitForClose(stream);

    await expect(closeWriteStream(stream)).resolves.toBeUndefined();
  });

  it('flushes written bytes with syncWriteStream', async () => {
    const target = tempFile();
    const stream = fs.createWriteStream(target, { flags: 'wx', mode: 0o600 });
    await writeChunkToStream(stream, Buffer.from([7, 7]));
    await syncWriteStream(stream);
    await closeWriteStream(stream);
    expect(Array.from(fs.readFileSync(target))).toEqual([7, 7]);
  });

  it('rejects syncing a destroyed stream', async () => {
    const stream = fs.createWriteStream(tempFile(), { flags: 'wx', mode: 0o600 });
    stream.destroy();
    await waitForClose(stream);
    await expect(syncWriteStream(stream)).rejects.toMatchObject({ code: 'WRITE_STREAM_CLOSED' });
  });

  it('classifies write errors for callers', () => {
    expect(uploadWriteErrorCode(new UploadWriteError('WRITE_BACKPRESSURE_TIMEOUT', 'x')))
      .toBe('WRITE_BACKPRESSURE_TIMEOUT');
    expect(uploadWriteErrorCode(new Error('other'))).toBeUndefined();
  });
});
