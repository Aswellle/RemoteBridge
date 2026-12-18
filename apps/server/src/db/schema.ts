import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// ===== hosts 表 =====
export const hosts = sqliteTable('hosts', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  os: text('os'),
  version: text('version'),
  pinHash: text('pin_hash').notNull(),
  pinHmac: text('pin_hmac'),
  pinExpiresAt: integer('pin_expires_at'),
  lastSeenAt: integer('last_seen_at'),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`(unixepoch())`),
  isBanned: integer('is_banned')
    .notNull()
    .default(0),
  /** Host JWT 轮换版本；旧 token 的 ver 小于该值且在宽限期外时拒绝 */
  tokenVersion: integer('token_version')
    .notNull()
    .default(0),
  /** 最近一次轮换时间（秒），用于旧 token 的短时宽限 */
  tokenRotatedAt: integer('token_rotated_at'),
});

// ===== sessions 表 =====
export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  hostId: text('host_id')
    .notNull()
    .references(() => hosts.id),
  clientId: text('client_id').notNull(),
  clientLabel: text('client_label'),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`(unixepoch())`),
  revokedAt: integer('revoked_at'),
  lastActiveAt: integer('last_active_at'),
  /** Refresh token 轮换版本；每次成功轮换 +1，旧版本在宽限期后视为重放 */
  refreshVersion: integer('refresh_version')
    .notNull()
    .default(0),
  /** 最近一次轮换时间（秒），用于并发刷新的宽限窗口 */
  refreshRotatedAt: integer('refresh_rotated_at'),
});

// ===== messages 表 =====
// 注意：本表与桌面端 `apps/desktop/src/main/db/schema.ts` 的 `local_messages` 是
// 两个独立进程的独立存储，列集合有意不同（桌面端多 sender_id/sender_label，
// 本表多 read_at；type 枚举都含 'file'）。修改列时需同步对照 shared 的
// `Message`（api-types.ts）与 `local_messages` DDL，避免跨端漂移（已知问题 01a-M5）。
export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  sessionId: text('session_id')
    .notNull()
    .references(() => sessions.id),
  direction: text('direction', { enum: ['host_to_client', 'client_to_host'] }).notNull(),
  content: text('content').notNull(),
  type: text('type', { enum: ['text', 'system', 'notification', 'file'] })
    .notNull()
    .default('text'),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`(unixepoch())`),
  readAt: integer('read_at'),
  /** outbox cursor：会话内单调递增；历史遗留行为 NULL */
  seq: integer('seq'),
  /** 发送端幂等键：重发时保持不变，配合唯一索引防止重复落库 */
  idempotencyKey: text('idempotency_key'),
  /** 服务端落库时间（毫秒） */
  acceptedAt: integer('accepted_at'),
}, (table) => ({
  sessionCreatedIdx: index('idx_messages_session_created').on(table.sessionId, table.createdAt),
}));

// ===== security_logs 表 =====
export const securityLogs = sqliteTable('security_logs', {
  id: text('id').primaryKey(),
  hostId: text('host_id').references(() => hosts.id),
  clientId: text('client_id'),
  eventType: text('event_type', {
    enum: ['AUTH_FAIL', 'BLOCKED_PATH', 'REVOKE', 'PIN_EXPIRED', 'SESSION_CREATED', 'ACCESS_DOWNLOAD', 'ACCESS_PREVIEW', 'ACCESS'],
  }).notNull(),
  detail: text('detail'),
  ipAddress: text('ip_address'),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => ({
  hostCreatedIdx: index('idx_security_logs_host_created').on(table.hostId, table.createdAt),
}));

// ===== 类型导出 =====
export type Host = typeof hosts.$inferSelect;
export type NewHost = typeof hosts.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type SecurityLog = typeof securityLogs.$inferSelect;
export type NewSecurityLog = typeof securityLogs.$inferInsert;
