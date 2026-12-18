import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';
import path from 'path';
import fs from 'fs';
import { logger } from '../utils/logger';

// 确保数据目录存在（支持环境变量 RB_DATA_DIR 自定义路径）
const dataDir = process.env.RB_DATA_DIR || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.remotebridge', 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// 创建数据库连接
const dbPath = path.join(dataDir, 'remotebridge.db');
const sqlite = new Database(dbPath);

/**
 * 原生句柄：outbox 的 seq 分配需要事务 + `MAX(seq)+1` 读取，
 * Drizzle 的查询构建器无法在单个事务里安全表达，故对这类模块暴露原始连接。
 * 只读/写 messages 表，不得用于其他表的结构变更。
 */
export { sqlite };

// 启用 WAL 模式提高并发性能
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');

// 创建 Drizzle 实例
export const db = drizzle(sqlite, { schema });

/**
 * 关闭单例连接前把 WAL 合并回主库，确保进程退出后直接复制
 * remotebridge.db 不会丢掉仍在 WAL 里的已提交事务。
 * 仅供进程关闭与测试使用；调用后不要再访问 db。
 */
export function closeDatabase(): void {
  try {
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // 数据库已关闭或处于不可 checkpoint 状态：继续尝试关闭
  }
  try {
    sqlite.close();
  } catch {
    // 已关闭
  }
}

export interface HostTokenState {
  version: number;
  rotatedAt: number | null;
}

/** 读取 Host token 版本；Host 不存在时返回 null（调用方决定兼容策略）。 */
export function getHostTokenState(hostId: string): HostTokenState | null {
  const row = sqlite.prepare(
    'SELECT token_version, token_rotated_at FROM hosts WHERE id = ?'
  ).get(hostId) as { token_version: number; token_rotated_at: number | null } | undefined;
  if (!row) return null;
  return { version: row.token_version, rotatedAt: row.token_rotated_at };
}

/**
 * 原子递增 Host token 版本并记录轮换时间，返回新版本。
 * Host 不存在时返回 null（不凭空创建主机）。
 */
export function rotateHostTokenVersion(hostId: string, nowSec: number): number | null {
  const result = sqlite.prepare(
    'UPDATE hosts SET token_version = token_version + 1, token_rotated_at = ? WHERE id = ?'
  ).run(nowSec, hostId);
  if (result.changes === 0) return null;
  return getHostTokenState(hostId)?.version ?? null;
}

// SM6: 同步会话吊销检查（用于 WS 连接升级阶段，早于消息处理器注册）
export function isSessionRevoked(sessionId: string): boolean {
  const row = sqlite.prepare(
    'SELECT revoked_at FROM sessions WHERE id = ?'
  ).get(sessionId) as { revoked_at: number | null } | undefined;
  return !row || row.revoked_at != null;
}

// ===== 初始化数据库表 =====
export function initDatabase(): void {
  logger.info('初始化数据库...');

  sqlite.exec(`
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
      read_at       INTEGER,
      -- outbox cursor：会话内单调递增，接收端按 seq > cursor 增量拉取。
      -- 历史遗留行保持 NULL，按 created_at 排序作为兼容路径。
      seq           INTEGER,
      idempotency_key TEXT,
      accepted_at   INTEGER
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

    CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_security_logs_host_created ON security_logs(host_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_client_host ON sessions(client_id, host_id);
  `);

  // 消息 outbox 列：预迁移库补列。seq 允许 NULL（历史行无序号）；
  // 唯一索引保证同一幂等键不会落库两次（幂等键为空时不参与约束）。
  try { sqlite.exec('ALTER TABLE messages ADD COLUMN seq INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE messages ADD COLUMN idempotency_key TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE messages ADD COLUMN accepted_at INTEGER'); } catch {}
  try {
    sqlite.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_idempotency ON messages(session_id, idempotency_key) WHERE idempotency_key IS NOT NULL'
    );
  } catch {}
  try {
    sqlite.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq) WHERE seq IS NOT NULL'
    );
  } catch {}

  // SEC-C2: 从已有库删除明文 token 列（新库建表时就不含这两列）。
  // SQLite 3.35+（Node 18+ 内置）支持 DROP COLUMN；列不存在时报错由 catch 忽略。
  try { sqlite.exec('ALTER TABLE sessions DROP COLUMN access_token'); } catch {}
  try { sqlite.exec('ALTER TABLE sessions DROP COLUMN refresh_token'); } catch {}

  // BP-M1: 为已有库的 hosts 表添加 pin_hmac 列。
  // CREATE TABLE 已包含 pin_hmac TEXT（新库自带此列），此 ALTER TABLE 仅用于预迁移库（pre-existing databases）；
  // 列已存在时 SQLite 会报错，catch 忽略；NULL 表示旧记录，connect 路由降级为 bcrypt-only。
  try { sqlite.exec('ALTER TABLE hosts ADD COLUMN pin_hmac TEXT'); } catch {}
  // Host token 轮换版本：预迁移库补列，旧 token 无 ver 声明时按 0 处理
  try { sqlite.exec('ALTER TABLE hosts ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE hosts ADD COLUMN token_rotated_at INTEGER'); } catch {}

  // Refresh token 轮换版本：预迁移库补列，版本从 0 开始，旧 token（无 ver 声明）按 0 处理
  try { sqlite.exec('ALTER TABLE sessions ADD COLUMN refresh_version INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE sessions ADD COLUMN refresh_rotated_at INTEGER'); } catch {}
  // P1-06: Index for exact HMAC lookup (avoids full table scan + bcrypt on every host)
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_hosts_pin_hmac ON hosts(pin_hmac) WHERE pin_hmac IS NOT NULL AND pin_hmac != \'\''); } catch {}

  logger.info('数据库初始化完成');
}

// ===== 数据保留任务 =====
// security_logs / messages 无限增长会拖慢全表扫描查询并阻塞单一事件循环；
// 保留 90 天数据，每天清理一次（镜像 routes/auth.ts 的 rateLimitCleaner 模式）
const RETENTION_DAYS = 90;
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 500; // PH2: 每批最多删除行数，防止单次大量 DELETE 阻塞事件循环

// PH2: 分批异步删除，每批 500 行后让出事件循环，防止大表清理时心跳/WS 超时
export async function runRetentionCleanup(): Promise<{ securityLogs: number; messages: number; sessions: number }> {
  const cutoffSeconds = RETENTION_DAYS * 24 * 60 * 60;
  let totalSecurityLogs = 0;
  let totalMessages = 0;
  const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  const deleteSecLogs = sqlite.prepare(
    'DELETE FROM security_logs WHERE id IN (SELECT id FROM security_logs WHERE created_at < unixepoch() - ? LIMIT ?)'
  );
  let slDone = false;
  while (!slDone) {
    const r = deleteSecLogs.run(cutoffSeconds, CLEANUP_BATCH_SIZE);
    totalSecurityLogs += r.changes;
    if (r.changes < CLEANUP_BATCH_SIZE) slDone = true;
    else await yieldLoop();
  }

  const deleteMsgs = sqlite.prepare(
    'DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE created_at < unixepoch() - ? LIMIT ?)'
  );
  let msgDone = false;
  while (!msgDone) {
    const r = deleteMsgs.run(cutoffSeconds, CLEANUP_BATCH_SIZE);
    totalMessages += r.changes;
    if (r.changes < CLEANUP_BATCH_SIZE) msgDone = true;
    else await yieldLoop();
  }

  // sessions：已撤销或已过期超过保留期的会话行没有留存价值（含 refresh 状态），
  // 不清理则每次 PIN 连接新增的行会无限膨胀；hosts 表是注册身份，不在清理范围
  const deleteSessions = sqlite.prepare(
    'DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE ' +
    '(revoked_at IS NOT NULL AND revoked_at < unixepoch() - ?) OR ' +
    '(revoked_at IS NULL AND expires_at < unixepoch() - ?) LIMIT ?)'
  );
  let sessionDone = false;
  let totalSessions = 0;
  while (!sessionDone) {
    const r = deleteSessions.run(cutoffSeconds, cutoffSeconds, CLEANUP_BATCH_SIZE);
    totalSessions += r.changes;
    if (r.changes < CLEANUP_BATCH_SIZE) sessionDone = true;
    else await yieldLoop();
  }

  return { securityLogs: totalSecurityLogs, messages: totalMessages, sessions: totalSessions };
}

export function startRetentionJob(): void {
  const run = async () => {
    try {
      const result = await runRetentionCleanup();
      if (result.securityLogs > 0 || result.messages > 0 || result.sessions > 0) {
        logger.info({ securityLogs: result.securityLogs, messages: result.messages, sessions: result.sessions }, '数据保留清理完成');
      }
    } catch (err) {
      logger.error({ err }, '数据保留清理失败');
    }
  };

  void run();
  const cleaner = setInterval(() => { void run(); }, RETENTION_INTERVAL_MS);
  cleaner.unref?.();
}

// ===== 健康检查统计 =====
// /health 用此函数确认数据库可写，并报告 messages / security_logs 等表的行数
// 与数据库文件大小，便于在保留任务（见上）失效导致无限增长时尽早发现。
export interface DbHealthStats {
  ok: boolean;
  error?: string;
  sizeBytes?: number;
  tables?: {
    hosts: number;
    sessions: number;
    messages: number;
    securityLogs: number;
  };
}

// PL2: 缓存健康检查结果 5 秒，避免高频 /health 轮询每次触发多次同步 DB 写操作
let cachedHealthStats: DbHealthStats | null = null;
let healthCacheExpiry = 0;

export function getHealthStats(): DbHealthStats {
  if (cachedHealthStats && Date.now() < healthCacheExpiry) {
    return cachedHealthStats;
  }
  try {
    // 写性能检查：WAL 模式下普通查询不足以暴露磁盘满/只读等问题
    sqlite.prepare('CREATE TABLE IF NOT EXISTS _health_check (id INTEGER PRIMARY KEY)').run();
    sqlite.prepare('DELETE FROM _health_check').run();
    sqlite.prepare('INSERT INTO _health_check (id) VALUES (1)').run();

    const count = (table: string): number =>
      (sqlite.prepare(`SELECT COUNT(*) as count FROM ${table}`).get() as { count: number }).count;

    const result: DbHealthStats = {
      ok: true,
      sizeBytes: fs.statSync(dbPath).size,
      tables: {
        hosts: count('hosts'),
        sessions: count('sessions'),
        messages: count('messages'),
        securityLogs: count('security_logs'),
      },
    };
    cachedHealthStats = result;
    healthCacheExpiry = Date.now() + 5000;
    return result;
  } catch (err) {
    logger.error({ err }, '数据库健康检查失败');
    return { ok: false, error: '数据库健康检查失败' };
  }
}

// 导出数据库实例和 schema
export { schema };
export default db;
