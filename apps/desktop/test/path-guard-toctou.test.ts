import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { open } from 'fs/promises';
import {
  getHandleValidationMode,
  validatePathTOCTOU,
} from '../src/main/security/path-guard';

vi.mock('../src/main/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Test directories live inside the project tree so the platform blacklist
// (os.tmpdir() is under %LOCALAPPDATA% on Windows) cannot interfere with the
// whitelist assertions.
let allowedDir = '';
let outsideDir = '';
let insideFile = '';
let outsideFile = '';

const allowedDirs = () => [
  { id: 1, path: allowedDir, permission: 'download' as const, recursive: true, is_active: true },
];

beforeAll(() => {
  allowedDir = fs.mkdtempSync(path.join(__dirname, 'tmp-toctou-allowed-'));
  outsideDir = fs.mkdtempSync(path.join(__dirname, 'tmp-toctou-outside-'));
  insideFile = path.join(allowedDir, 'inside.txt');
  outsideFile = path.join(outsideDir, 'outside.txt');
  fs.writeFileSync(insideFile, 'inside');
  fs.writeFileSync(outsideFile, 'outside');
});

afterAll(() => {
  for (const dir of [allowedDir, outsideDir]) {
    if (!dir) continue;
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        // Windows can hold handles briefly after the test finishes
      }
    }
  }
});

describe('getHandleValidationMode', () => {
  it('reports fd→path support only on Linux', () => {
    expect(getHandleValidationMode('linux')).toBe('fd-path');
    expect(getHandleValidationMode('win32')).toBe('type-only');
    expect(getHandleValidationMode('darwin')).toBe('type-only');
  });
});

describe('validatePathTOCTOU', () => {
  it('rejects a closed file descriptor', async () => {
    const handle = await open(insideFile, 'r');
    const fd = handle.fd;
    await handle.close();

    await expect(validatePathTOCTOU(fd, allowedDirs())).resolves.toBe(false);
  });

  it('accepts an open regular file inside the whitelist', async () => {
    const handle = await open(insideFile, 'r');
    try {
      await expect(validatePathTOCTOU(handle.fd, allowedDirs())).resolves.toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('rejects an open file outside the whitelist when the fd path is resolvable', async () => {
    if (getHandleValidationMode() !== 'fd-path') {
      // Windows/macOS cannot map a handle back to a path in Node; the
      // documented contract is type check only (see path-guard.ts).
      return;
    }

    const handle = await open(outsideFile, 'r');
    try {
      await expect(validatePathTOCTOU(handle.fd, allowedDirs())).resolves.toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('rejects handles for inactive whitelist entries', async () => {
    if (getHandleValidationMode() !== 'fd-path') return;

    const handle = await open(insideFile, 'r');
    try {
      const inactive = [{ ...allowedDirs()[0], is_active: false }];
      await expect(validatePathTOCTOU(handle.fd, inactive)).resolves.toBe(false);
    } finally {
      await handle.close();
    }
  });
});
