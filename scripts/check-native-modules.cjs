#!/usr/bin/env node
/**
 * 原生模块加载冒烟（M8）
 *
 * 校验 Electron Host / Server 依赖的原生模块在当前平台与 Node 运行时下可加载、
 * 可初始化：
 * - node-datachannel：加载并创建一个空 PeerConnection 后关闭；
 * - better-sqlite3：打开内存库并执行查询；
 * - @node-rs/bcrypt：执行一次 hash/verify。
 *
 * 用于升级原生依赖或发布前快速确认当前平台二进制可用；失败退出 1。
 */
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.join(__dirname, '..');
const desktopRequire = createRequire(path.join(root, 'apps', 'desktop', 'package.json'));
const serverRequire = createRequire(path.join(root, 'apps', 'server', 'package.json'));

function pkgVersion(req, name) {
  try {
    return req.resolve(`${name}/package.json`) && JSON.parse(
      fs.readFileSync(req.resolve(`${name}/package.json`), 'utf8'),
    ).version;
  } catch {
    // 包的 exports 可能未暴露 package.json：从入口文件向上查找同名 package.json
    try {
      let dir = path.dirname(req.resolve(name));
      for (let i = 0; i < 8; i += 1) {
        const candidate = path.join(dir, 'package.json');
        if (fs.existsSync(candidate)) {
          const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
          if (pkg.name === name) return pkg.version;
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {
      // fall through
    }
    return 'unknown';
  }
}

function log(message) {
  console.log(`[native-smoke] ${message}`);
}

function fail(message) {
  console.error(`[native-smoke] FAIL: ${message}`);
  process.exitCode = 1;
}

function checkNodeDatachannel() {
  const ndc = desktopRequire('node-datachannel');
  const version = pkgVersion(desktopRequire, 'node-datachannel');
  const libVersion = typeof ndc.getLibraryVersion === 'function' ? ndc.getLibraryVersion() : 'unknown';
  const pc = new ndc.PeerConnection('rb-native-smoke', { iceServers: [] });
  const state = pc.state();
  pc.close();
  log(`node-datachannel@${version} (libdatachannel ${libVersion}) loaded; PeerConnection state=${state}`);
}

function checkBetterSqlite3() {
  const Database = serverRequire('better-sqlite3');
  const version = pkgVersion(serverRequire, 'better-sqlite3');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO smoke (value) VALUES (?)').run('ok');
    const row = db.prepare('SELECT value FROM smoke WHERE id = 1').get();
    if (!row || row.value !== 'ok') throw new Error('unexpected query result');
    log(`better-sqlite3@${version} loaded; in-memory query ok`);
  } finally {
    db.close();
  }
}

async function checkBcrypt() {
  const bcrypt = serverRequire('@node-rs/bcrypt');
  const version = pkgVersion(serverRequire, '@node-rs/bcrypt');
  const hash = await bcrypt.hash('native-smoke', 4);
  const ok = await bcrypt.compare('native-smoke', hash);
  if (!ok) throw new Error('bcrypt verify failed');
  log(`@node-rs/bcrypt@${version} loaded; hash/verify ok`);
}

async function main() {
  log(`platform=${process.platform} arch=${process.arch} node=${process.version}`);
  const checks = [
    ['node-datachannel', checkNodeDatachannel],
    ['better-sqlite3', checkBetterSqlite3],
    ['@node-rs/bcrypt', checkBcrypt],
  ];
  for (const [name, fn] of checks) {
    try {
      await fn();
    } catch (err) {
      fail(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!process.exitCode) log('PASS');
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
