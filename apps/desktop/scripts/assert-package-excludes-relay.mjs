/**
 * relay-packaging-assert：默认桌面安装包不得包含本地 Relay server bundle。
 *
 * 检查项：
 * 1. 默认 electron-builder.config.js 的 extraResources / files 不引用 resources/relay；
 * 2. package:win/mac/linux 不触发 bundle-relay.mjs，也不使用 local-relay 配置；
 * 3. package.json 依赖不含 @remotebridge/server 或 @node-rs/bcrypt*（仅 Relay 运行时使用）；
 * 4. 若传入 --artifacts <dir>，实际打包产物中不存在 resources/relay（含 mac 的 Contents/Resources/relay）。
 *
 * 用法：
 *   node scripts/assert-package-excludes-relay.mjs
 *   node scripts/assert-package-excludes-relay.mjs --artifacts release
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { basename, dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_DESKTOP_ROOT = resolve(dirname(SCRIPT_PATH), '..');

export function checkPackageExcludesRelay(desktopRoot = DEFAULT_DESKTOP_ROOT) {
  const failures = [];
  const builderConfig = require(join(desktopRoot, 'electron-builder.config.js'));
  const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf-8'));

  for (const entry of builderConfig.extraResources ?? []) {
    const from = String(entry?.from ?? '').replace(/\\/g, '/');
    const to = String(entry?.to ?? '').replace(/\\/g, '/');
    if (to === 'relay' || to.startsWith('relay/') || /resources\/relay($|\/)/.test(from)) {
      failures.push(`default builder config copies relay resources: ${from} -> ${to}`);
    }
  }
  for (const pattern of builderConfig.files ?? []) {
    const normalized = String(pattern).replace(/\\/g, '/');
    if (/(^|\/)resources\/relay($|\/)/.test(normalized) || normalized.includes('relay')) {
      failures.push(`default builder config includes relay files: ${pattern}`);
    }
  }

  for (const scriptName of ['package:win', 'package:mac', 'package:linux']) {
    const script = String(pkg.scripts?.[scriptName] ?? '');
    if (!script) {
      failures.push(`missing script: ${scriptName}`);
      continue;
    }
    if (script.includes('bundle-relay') || script.includes('local-relay')) {
      failures.push(`default script ${scriptName} references relay bundling: ${script}`);
    }
    if (!script.includes('--config=electron-builder.config.js')) {
      failures.push(`default script ${scriptName} does not use electron-builder.config.js: ${script}`);
    }
  }

  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const dep of Object.keys(pkg[field] ?? {})) {
      if (dep === '@remotebridge/server' || dep.startsWith('@node-rs/bcrypt')) {
        failures.push(`desktop ${field} includes relay-only dependency: ${dep}`);
      }
    }
  }
  return failures;
}

export function checkArtifactsExcludeRelay(artifactsDir) {
  const failures = [];
  if (!artifactsDir || !existsSync(artifactsDir)) return failures;

  // 递归查找 Resources/relay（win/linux: resources/relay；mac: *.app/Contents/Resources/relay）
  const stack = [{ dir: artifactsDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      if (entry.name === 'relay' && basename(dir).toLowerCase() === 'resources') {
        failures.push(`packaged artifact contains relay bundle: ${full}`);
      }
      if (depth < 4) stack.push({ dir: full, depth: depth + 1 });
    }
  }
  return failures;
}

const isCli = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (isCli) {
  let artifactsDir = null;
  const idx = process.argv.indexOf('--artifacts');
  if (idx >= 0) artifactsDir = resolve(process.argv[idx + 1] ?? '');
  const failures = [
    ...checkPackageExcludesRelay(),
    ...checkArtifactsExcludeRelay(artifactsDir),
  ];
  if (failures.length > 0) {
    console.error('relay-packaging-assert: FAILED');
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log('relay-packaging-assert: OK (default desktop package excludes relay bundle)');
}
