/**
 * 数据保留清理 — sessions 生命周期回归测试
 *
 * 每次 PIN 连接新增一行 session：已撤销/已过期超过保留期的行若不清理，
 * sessions 表与 /hosts/:hostId/clients 的全量查询会随运行时长无限膨胀。
 * 使用 RB_DATA_DIR 指向临时目录，隔离真实用户数据。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

let tmpDir = '';
let db: Database.Database;

async function insertSession(
  id: string,
  opts: { revokedAt?: number; expiresAt: number; createdAt?: number },
): Promise<void> {
  db.prepare(
    `INSERT INTO sessions (id, host_id, client_id, expires_at, created_at, revoked_at)
     VALUES (?, 'host-retention-test', 'client-retention-test', ?, ?, ?)`,
  ).run(id, opts.expiresAt, opts.createdAt ?? Math.floor(Date.now() / 1000), opts.revokedAt ?? null);
}

function countSessions(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
}

describe('runRetentionCleanup — sessions 清理', () => {
  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-retention-'));
    process.env.RB_DATA_DIR = tmpDir;
    const client = await import('../src/db/client');
    // db/client 打开库但不随 import 建 DDL（由 main/index.ts 显式调用）
    client.initDatabase();
    db = new Database(path.join(tmpDir, 'remotebridge.db'));
    // sessions.host_id 对 hosts 有外键约束
    db.prepare(
      `INSERT INTO hosts (id, name, pin_hash) VALUES ('host-retention-test', 'retention-test', '')`,
    ).run();
  });

  afterAll(async () => {
    db?.close();
    // 关闭 db/client 的单例连接并 checkpoint，否则 Windows 上 WAL/主库仍被占用
    const client = await import('../src/db/client');
    client.closeDatabase();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } finally {
      delete process.env.RB_DATA_DIR;
    }
  });

  it('只清理已撤销/已过期超过保留期的会话，保留活跃会话', async () => {
    const { runRetentionCleanup } = await import('../src/db/client');
    const day = 24 * 60 * 60;
    const nowSec = Math.floor(Date.now() / 1000);

    // 保留：未撤销且未过期
    await insertSession('s-active', { expiresAt: nowSec + day });
    // 保留：过期但未超过保留期（90 天）
    await insertSession('s-recent-expired', { expiresAt: nowSec - day });
    // 清理：已撤销超过保留期
    await insertSession('s-old-revoked', { expiresAt: nowSec + day, revokedAt: nowSec - 91 * day });
    // 清理：过期超过保留期
    await insertSession('s-old-expired', { expiresAt: nowSec - 91 * day });

    await runRetentionCleanup();

    expect(countSessions()).toBe(2);
    const ids = (db.prepare('SELECT id FROM sessions').all() as { id: string }[]).map((r) => r.id).sort();
    expect(ids).toEqual(['s-active', 's-recent-expired']);
  });
});
