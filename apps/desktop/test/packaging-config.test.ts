/**
 * relay-packaging-assert 回归：默认桌面安装包不包含 Relay server bundle；
 * Local Relay 仅通过显式的 local-relay 打包配置 opt-in。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assertScript = path.join(desktopRoot, 'scripts', 'assert-package-excludes-relay.mjs');

function runAssert(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [assertScript, ...args], {
      cwd: desktopRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout, stderr: '' };
  } catch (err: any) {
    return { ok: false, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
  }
}

describe('relay-packaging-assert', () => {
  it('passes for the default desktop package configuration', () => {
    const result = runAssert([]);
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('relay-packaging-assert: OK');
  });

  it('fails when a packaged artifact contains resources/relay', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rb-relay-assert-'));
    try {
      const relayDir = path.join(dir, 'win-unpacked', 'resources', 'relay');
      mkdirSync(relayDir, { recursive: true });
      writeFileSync(path.join(relayDir, 'bundle.js'), '// relay bundle');

      const result = runAssert(['--artifacts', dir]);
      expect(result.ok).toBe(false);
      expect(result.stderr).toContain('packaged artifact contains relay bundle');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when a packaged artifact contains a macOS relay directory', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rb-relay-assert-mac-'));
    try {
      mkdirSync(path.join(dir, 'mac-arm64', 'RemoteBridge.app', 'Contents', 'Resources', 'relay'), {
        recursive: true,
      });

      const result = runAssert(['--artifacts', dir]);
      expect(result.ok).toBe(false);
      expect(result.stderr).toContain('packaged artifact contains relay bundle');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps local-relay packaging behind explicit opt-in scripts and config', () => {
    const pkg = JSON.parse(readFileSync(path.join(desktopRoot, 'package.json'), 'utf-8'));
    for (const name of ['package:win:local-relay', 'package:mac:local-relay', 'package:linux:local-relay']) {
      const script = String(pkg.scripts?.[name] ?? '');
      expect(script).toContain('bundle-relay');
      expect(script).toContain('--config=electron-builder.local-relay.config.js');
    }
    const optInConfig = readFileSync(
      path.join(desktopRoot, 'electron-builder.local-relay.config.js'),
      'utf-8',
    );
    expect(optInConfig).toContain("to: 'relay'");
    expect(optInConfig).toContain('resources');
  });
});
