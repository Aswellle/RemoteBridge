#!/usr/bin/env node
/**
 * 为 electron-builder 产物生成 SHA-256 校验文件。
 * 用法: node scripts/release-checksums.mjs <artifact-dir> <label>
 */
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dir = resolve(process.argv[2] || 'apps/desktop/release');
const label = (process.argv[3] || process.platform).replace(/[^A-Za-z0-9._-]/g, '-');
const extensions = [
  '.exe', '.dmg', '.pkg', '.zip', '.AppImage', '.deb', '.rpm', '.snap',
  '.blockmap', '.yml', '.yaml',
];

function sha256(file) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolveHash(hash.digest('hex')));
    stream.on('error', reject);
  });
}

const files = readdirSync(dir)
  .filter((name) => {
    const full = join(dir, name);
    return statSync(full).isFile()
      && extensions.some((ext) => name.endsWith(ext))
      && name !== 'builder-debug.yml'
      && !name.startsWith('SHA256SUMS-');
  })
  .sort();

if (files.length === 0) {
  console.error(`No release artifacts found in ${dir}`);
  process.exit(1);
}

const lines = [];
for (const name of files) {
  lines.push(`${await sha256(join(dir, name))}  ${name}`);
}

const output = join(dir, `SHA256SUMS-${label}.txt`);
writeFileSync(output, lines.join('\n') + '\n');
console.log(`Wrote ${output} (${files.length} artifacts)`);
