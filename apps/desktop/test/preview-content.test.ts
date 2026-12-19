import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyPreviewContent } from '../src/main/security/preview-content';

/**
 * 预览内容校验：扩展名不能证明内容是什么。
 *
 * 预览会把字节交给浏览器渲染，按扩展名设置 Content-Type。一个命名为 `.pdf`、
 * 内容却是 HTML/JS 的文件如果被内联打开，就等于让远端内容在应用源下执行。
 * 这里锁定「伪装内容一律拒绝」以及「读不到内容时 fail-closed」。
 */

let dir = '';

function write(name: string, content: Buffer | string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-preview-content-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('verifyPreviewContent', () => {
  it('accepts a genuine PDF', async () => {
    const filePath = write('ok.pdf', '%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
    expect(await verifyPreviewContent(filePath, 'pdf')).toEqual({ ok: true });
  });

  it('accepts a PDF with leading whitespace', async () => {
    const filePath = write('padded.pdf', '\n\n  %PDF-1.4\n');
    expect(await verifyPreviewContent(filePath, '.PDF')).toEqual({ ok: true });
  });

  it('rejects HTML disguised as a PDF', async () => {
    const filePath = write('evil.pdf', '<!doctype html><script>fetch("/api/v1/messages")</script>');
    const verdict = await verifyPreviewContent(filePath, 'pdf');
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe('CONTENT_MISMATCH');
  });

  it('rejects a PNG behind the .pdf extension', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(16),
    ]);
    const filePath = write('image.pdf', png);
    expect((await verifyPreviewContent(filePath, 'pdf')).ok).toBe(false);
  });

  it('rejects a known binary format behind a different binary extension', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(16),
    ]);
    const filePath = write('image.jpg', png);
    expect((await verifyPreviewContent(filePath, 'jpg')).ok).toBe(false);
  });

  it('accepts matching binary content', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(16),
    ]);
    const filePath = write('real.png', png);
    expect(await verifyPreviewContent(filePath, 'png')).toEqual({ ok: true });
  });

  it('lets text files through — there is no binary signature to check', async () => {
    const filePath = write('notes.txt', 'hello\nworld\n');
    expect(await verifyPreviewContent(filePath, 'txt')).toEqual({ ok: true });
  });

  it('fails closed when the file cannot be read', async () => {
    const verdict = await verifyPreviewContent(path.join(dir, 'missing.pdf'), 'pdf');
    expect(verdict.ok).toBe(false);
  });
});
