import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeWriteStream, writeChunkToStream } from '../src/main/transfer/upload-writer';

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

    await expect(writeChunkToStream(stream, Buffer.from([1]))).rejects.toThrow(
      '上传写入流不可用',
    );
  });

  it('treats closing an already-destroyed stream as a no-op', async () => {
    const stream = fs.createWriteStream(tempFile(), { flags: 'wx', mode: 0o600 });
    stream.destroy();
    await waitForClose(stream);

    await expect(closeWriteStream(stream)).resolves.toBeUndefined();
  });
});
