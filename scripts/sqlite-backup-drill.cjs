#!/usr/bin/env node
/**
 * SQLite 备份 / 恢复演练（M8）
 *
 * 默认在临时目录创建与 server 相同的表结构（hosts / sessions / messages /
 * security_logs），写入样例数据（含 PIN 哈希字段、会话、安全日志），执行
 * `VACUUM INTO` 在线备份，校验 `PRAGMA integrity_check` 与逐表行数，再复制
 * 备份文件模拟恢复并再次校验。全部通过退出 0，否则退出 1。
 *
 * 也可对真实数据目录做一次备份演练：
 *   node scripts/sqlite-backup-drill.cjs --source <remotebridge.db> --out <backup.db>
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const serverRequire = createRequire(path.join(__dirname, '..', 'apps', 'server', 'package.json'));
const Database = serverRequire('better-sqlite3');

const TABLES = ['hosts', 'sessions', 'messages', 'security_logs'];

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS hosts (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    os            TEXT,
    version       TEXT,
    pin_hash      TEXT NOT NULL,
    pin_hmac      TEXT,
    pin_expires_at INTEGER,
    last_seen_at  INTEGER,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
    is_banned     INTEGER NOT NULL DEFAULT 0,
    token_version INTEGER NOT NULL DEFAULT 0,
    token_rotated_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id            TEXT PRIMARY KEY,
    host_id       TEXT NOT NULL REFERENCES hosts(id),
    client_id     TEXT NOT NULL,
    client_label  TEXT,
    expires_at    INTEGER NOT NULL,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
    revoked_at    INTEGER,
    last_active_at INTEGER,
    refresh_version INTEGER NOT NULL DEFAULT 0,
    refresh_rotated_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS messages (
    id            TEXT PRIMARY KEY,
    session_id    TEXT NOT NULL REFERENCES sessions(id),
    direction     TEXT NOT NULL CHECK (direction IN ('host_to_client','client_to_host')),
    content       TEXT NOT NULL,
    type          TEXT NOT NULL DEFAULT 'text',
    created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
    read_at       INTEGER
  );
  CREATE TABLE IF NOT EXISTS security_logs (
    id            TEXT PRIMARY KEY,
    host_id       TEXT REFERENCES hosts(id),
    client_id     TEXT,
    event_type    TEXT NOT NULL,
    detail        TEXT,
    ip_address    TEXT,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch())
  );
`;

function log(message) {
  console.log(`[backup-drill] ${message}`);
}

function fail(message) {
  console.error(`[backup-drill] FAIL: ${message}`);
  process.exitCode = 1;
}

function tableCounts(db) {
  const counts = {};
  for (const table of TABLES) {
    counts[table] = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  }
  return counts;
}

function integrityOk(db) {
  const row = db.prepare('PRAGMA integrity_check').get();
  return row && Object.values(row)[0] === 'ok';
}

function seedSampleData(db) {
  const now = Math.floor(Date.now() / 1000);
  const insertHost = db.prepare(
    `INSERT INTO hosts (id, name, os, version, pin_hash, pin_hmac, pin_expires_at, last_seen_at, created_at, token_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertHost.run('host-1', 'Test Host', 'win32', '1.2.0', '$2b$10$pin-hash-1', 'hmac-1', now + 300, now, now, 1);
  insertHost.run('host-2', 'Second Host', 'linux', '1.2.0', '$2b$10$pin-hash-2', 'hmac-2', now + 300, now, now, 0);

  const insertSession = db.prepare(
    `INSERT INTO sessions (id, host_id, client_id, client_label, expires_at, created_at, last_active_at, refresh_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertSession.run('session-1', 'host-1', 'client-1', 'Browser A', now + 7200, now, now, 2);
  insertSession.run('session-2', 'host-1', 'client-2', 'Browser B', now + 7200, now, now, 0);
  insertSession.run('session-3', 'host-2', 'client-3', 'Browser C', now + 7200, now, now, 1);

  const insertMessage = db.prepare(
    `INSERT INTO messages (id, session_id, direction, content, type, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertMessage.run('msg-1', 'session-1', 'host_to_client', 'hello', 'text', now);
  insertMessage.run('msg-2', 'session-1', 'client_to_host', 'hi', 'text', now);

  const insertLog = db.prepare(
    `INSERT INTO security_logs (id, host_id, client_id, event_type, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertLog.run('log-1', 'host-1', 'client-1', 'SESSION_CREATED', '{"sessionId":"session-1"}', now);
  insertLog.run('log-2', 'host-1', 'client-1', 'ACCESS_DOWNLOAD', '{"file":"a.txt"}', now);
  insertLog.run('log-3', 'host-2', 'client-3', 'REVOKE', '{"sessionId":"session-3"}', now);
}

function vacuumInto(db, destination) {
  if (fs.existsSync(destination)) fs.rmSync(destination);
  db.prepare('VACUUM INTO ?').run(destination);
}

function verifyBackup(backupPath, expectedCounts) {
  const db = new Database(backupPath, { readonly: true, fileMustExist: true });
  try {
    if (!integrityOk(db)) throw new Error('integrity_check 未返回 ok');
    const counts = tableCounts(db);
    for (const table of TABLES) {
      if (counts[table] !== expectedCounts[table]) {
        throw new Error(`${table} 行数不一致: 期望 ${expectedCounts[table]}，实际 ${counts[table]}`);
      }
    }
    return counts;
  } finally {
    db.close();
  }
}

function runDrill() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-backup-drill-'));
  try {
    const sourcePath = path.join(workDir, 'remotebridge.db');
    const backupPath = path.join(workDir, 'backup.db');
    const restorePath = path.join(workDir, 'restored.db');

    const source = new Database(sourcePath);
    source.pragma('journal_mode = WAL');
    source.pragma('foreign_keys = ON');
    source.exec(SCHEMA);
    seedSampleData(source);
    const expectedCounts = tableCounts(source);
    log(`源库行数: ${JSON.stringify(expectedCounts)}`);

    // WAL 中尚有未 checkpoint 的提交时，VACUUM INTO 也必须包含它们
    vacuumInto(source, backupPath);
    source.close();
    log(`在线备份完成: ${backupPath} (${fs.statSync(backupPath).size} bytes)`);

    const backupCounts = verifyBackup(backupPath, expectedCounts);
    log(`备份校验通过: integrity_check=ok, 行数=${JSON.stringify(backupCounts)}`);

    // 模拟恢复：把备份复制到新的数据目录路径并重新打开
    fs.copyFileSync(backupPath, restorePath);
    const restored = new Database(restorePath, { readonly: true });
    try {
      if (!integrityOk(restored)) throw new Error('恢复后 integrity_check 失败');
      const restoredCounts = tableCounts(restored);
      for (const table of TABLES) {
        if (restoredCounts[table] !== expectedCounts[table]) {
          throw new Error(`恢复后 ${table} 行数不一致`);
        }
      }
      const host = restored.prepare('SELECT name, pin_hash FROM hosts WHERE id = ?').get('host-1');
      if (!host || host.pin_hash !== '$2b$10$pin-hash-1') {
        throw new Error('恢复后 hosts 样例数据不匹配');
      }
      log(`恢复演练通过: integrity_check=ok, 行数=${JSON.stringify(restoredCounts)}`);
    } finally {
      restored.close();
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function runSourceBackup(sourcePath, outPath) {
  if (!fs.existsSync(sourcePath)) throw new Error(`源数据库不存在: ${sourcePath}`);
  const source = new Database(sourcePath, { fileMustExist: true });
  try {
    const expectedCounts = tableCounts(source);
    vacuumInto(source, outPath);
    log(`已备份 ${sourcePath} -> ${outPath}，源行数=${JSON.stringify(expectedCounts)}`);
    verifyBackup(outPath, expectedCounts);
    log('备份校验通过: integrity_check=ok 且行数一致');
  } finally {
    source.close();
  }
}

function main() {
  const args = process.argv.slice(2);
  const sourceIndex = args.indexOf('--source');
  const outIndex = args.indexOf('--out');
  try {
    if (sourceIndex >= 0 || outIndex >= 0) {
      const sourcePath = args[sourceIndex + 1];
      const outPath = args[outIndex + 1];
      if (!sourcePath || !outPath) {
        throw new Error('用法: --source <db> --out <backup.db>');
      }
      runSourceBackup(path.resolve(sourcePath), path.resolve(outPath));
    } else {
      runDrill();
    }
    if (!process.exitCode) {
      log('PASS');
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

main();
