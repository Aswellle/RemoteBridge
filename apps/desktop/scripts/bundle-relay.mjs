/**
 * Bundles the relay server into a single CJS file for production packaging.
 * Run before packaging: node scripts/bundle-relay.mjs
 * Dependencies: esbuild (devDep), pre-built apps/server/dist/
 */
import { build } from 'esbuild';
import { cpSync, copyFileSync, mkdirSync, existsSync, writeFileSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { resolve, join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');
const serverRoot = join(repoRoot, 'apps/server');
// 默认输出到 apps/desktop/resources/relay（仅 opt-in 的 local-relay 打包配置会引用）；
// CI/本地冒烟可通过 RB_RELAY_BUNDLE_OUT 指定临时目录，避免污染默认桌面产物。
const outDir = process.env.RB_RELAY_BUNDLE_OUT
  ? resolve(process.env.RB_RELAY_BUNDLE_OUT)
  : join(__dirname, '../resources/relay');
const requireFromScript = createRequire(import.meta.url);

const serverEntry = join(serverRoot, 'dist/index.js');
if (!existsSync(serverEntry)) {
  console.error('ERROR: apps/server/dist/index.js not found.');
  console.error('Run: pnpm --filter @remotebridge/server build');
  process.exit(1);
}

mkdirSync(join(outDir, 'node_modules'), { recursive: true });
console.log('Bundling relay server...');

await build({
  entryPoints: [serverEntry],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: join(outDir, 'bundle.js'),
  // @node-rs/bcrypt uses napi-rs (N-API stable ABI — no Electron rebuild needed).
  // Mark all platform packages external so esbuild doesn't try to load .node binaries;
  // they are copied below alongside the main @node-rs/bcrypt package.
  external: ['better-sqlite3', '@node-rs/bcrypt', '@node-rs/bcrypt-*'],
  logLevel: 'warning',
});
console.log('  ✓ bundle.js');

// Copy better-sqlite3 JS + the prebuilt N-API binary for this build host.
// v13 bundles prebuilds directly (no `bindings` / `file-uri-to-path` helper).
// Resolve through pnpm so version bumps do not leave a stale hard-coded store path.
const bsq3PkgPath = requireFromScript.resolve('better-sqlite3/package.json');
const bsq3Src = dirname(bsq3PkgPath);
const { version: bsq3Version } = JSON.parse(readFileSync(bsq3PkgPath, 'utf-8'));
const bsq3Dst = join(outDir, 'node_modules/better-sqlite3');
mkdirSync(join(bsq3Dst, 'prebuilds'), { recursive: true });
cpSync(join(bsq3Src, 'lib'), join(bsq3Dst, 'lib'), { recursive: true });
// lib/binding.js falls back to prebuilds/<platform>-<arch>.node. Copy the
// current host's binary (plus the musl variant on Linux); packaging runs on
// the target OS, so this is the binary the bundled relay will load.
const prebuildTargets = process.platform === 'linux'
  ? [`linux-${process.arch}.node`, `linuxmusl-${process.arch}.node`]
  : [`${process.platform}-${process.arch}.node`];
let copiedPrebuilds = 0;
for (const target of prebuildTargets) {
  const src = join(bsq3Src, 'prebuilds', target);
  if (existsSync(src)) {
    copyFileSync(src, join(bsq3Dst, 'prebuilds', target));
    copiedPrebuilds++;
    console.log(`  ✓ node_modules/better-sqlite3/prebuilds/${target}`);
  }
}
if (copiedPrebuilds === 0) {
  throw new Error(`No better-sqlite3 prebuild for ${process.platform}-${process.arch}`);
}
// Minimal package.json (the real one references build/ which we omit)
writeFileSync(join(bsq3Dst, 'package.json'), JSON.stringify(
  { name: 'better-sqlite3', version: bsq3Version, main: 'lib/index.js' }, null, 2
));
console.log(`  ✓ node_modules/better-sqlite3 (lib + prebuild, v${bsq3Version})`);

// Copy @node-rs/bcrypt (main package) and its platform-specific binary package.
// binding.js does require('@node-rs/bcrypt-{platform}') at runtime and rejects a
// binary from another major version, so both packages must come from the same
// resolution the server actually uses. Scanning the pnpm store instead would pick
// up a stale copy whenever an older version is still present in it.
const bcryptPkgPath = requireFromScript.resolve('@node-rs/bcrypt/package.json', {
  paths: [serverRoot],
});
const bcryptSrc = dirname(bcryptPkgPath);
const bcryptPkg = JSON.parse(readFileSync(bcryptPkgPath, 'utf-8'));
mkdirSync(join(outDir, 'node_modules/@node-rs'), { recursive: true });
cpSync(bcryptSrc, join(outDir, 'node_modules/@node-rs/bcrypt'), { recursive: true });
console.log(`  ✓ node_modules/@node-rs/bcrypt (v${bcryptPkg.version})`);

// Platform binaries are optionalDependencies of the main package; resolve them
// from the main package so a missing optional dep cannot silently pair two versions.
const requireFromBcrypt = createRequire(bcryptPkgPath);
let copiedBinary = 0;
for (const name of Object.keys(bcryptPkg.optionalDependencies || {})) {
  let resolved;
  try {
    resolved = requireFromBcrypt.resolve(`${name}/package.json`);
  } catch {
    continue;
  }
  cpSync(dirname(resolved), join(outDir, 'node_modules', name), { recursive: true });
  copiedBinary++;
  console.log(`  ✓ node_modules/${name}`);
}
if (copiedBinary === 0) {
  throw new Error(`No @node-rs/bcrypt binary package installed for ${process.platform}-${process.arch}`);
}

// Copy wrapper.js (production entry point for utilityProcess.fork)
copyFileSync(
  join(__dirname, '../resources/relay-wrapper.js'),
  join(outDir, 'wrapper.js')
);
console.log('  ✓ wrapper.js');

// Write a minimal package.json into the relay dir so bundle.js can resolve its version
// (bundle's __dirname = resources/relay/, server reads join(__dirname, '../package.json')
//  which fails when packaged; fallback reads join(__dirname, 'package.json') = this file)
const { version: relayVersion } = JSON.parse(readFileSync(join(serverRoot, 'package.json'), 'utf-8'));
writeFileSync(join(outDir, 'package.json'), JSON.stringify({ name: 'relay-server', version: relayVersion }, null, 2));
console.log(`  ✓ package.json (v${relayVersion})`);

console.log('\nRelay bundle ready at:', outDir);
