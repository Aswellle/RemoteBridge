// ===== 数据库表结构定义 =====

export const CREATE_ALLOWED_DIRECTORIES = `
  CREATE TABLE IF NOT EXISTS allowed_directories (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    path          TEXT NOT NULL UNIQUE,
    label         TEXT,
    permission    TEXT NOT NULL DEFAULT 'download',
    recursive     INTEGER NOT NULL DEFAULT 1,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at    INTEGER NOT NULL DEFAULT (unixepoch()),
    is_active     INTEGER NOT NULL DEFAULT 1
  );
`;

export const CREATE_CONNECTED_CLIENTS = `
  CREATE TABLE IF NOT EXISTS connected_clients (
    id            TEXT PRIMARY KEY,
    label         TEXT,
    last_seen_at  INTEGER,
    is_trusted    INTEGER NOT NULL DEFAULT 0,
    revoked_at    INTEGER,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch())
  );
`;

export const CREATE_DOWNLOAD_TOKENS = `
  CREATE TABLE IF NOT EXISTS download_tokens (
    token         TEXT PRIMARY KEY,
    file_path     TEXT NOT NULL,
    client_id     TEXT NOT NULL,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
    expires_at    INTEGER NOT NULL,
    used_at       INTEGER,
    download_count INTEGER NOT NULL DEFAULT 0
  );
`;

// local_messages：桌面端本地消息存储。与 Relay 端 `apps/server/src/db/schema.ts`
// 的 `messages` 表是有意不同的两个存储：本表多 sender_id/sender_label（来自
// MSG_TEXT payload），无 read_at（已读状态由 Web 端维护）；type 枚举与 shared
// `Message['type']` 一致（含 'file'）。修改列时需对照两端避免漂移（已知问题 01a-M5）。
export const CREATE_LOCAL_MESSAGES = `
  CREATE TABLE IF NOT EXISTS local_messages (
    id            TEXT PRIMARY KEY,
    session_id    TEXT,
    direction     TEXT NOT NULL CHECK (direction IN ('host_to_client','client_to_host')),
    content       TEXT NOT NULL,
    type          TEXT NOT NULL DEFAULT 'text',
    sender_id     TEXT,
    sender_label  TEXT,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch())
  );
`;

export const CREATE_ACCESS_LOGS = `
  CREATE TABLE IF NOT EXISTS access_logs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id     TEXT NOT NULL,
    action        TEXT NOT NULL,
    path          TEXT,
    status        TEXT NOT NULL,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch())
  );
`;

// transfers：传输 Journal。只记录可跨进程/断电续传的恢复点，
// 每个 chunk 不落库，按检查点间隔更新 durable_offset（见 transfer/journal.ts）。
export const CREATE_TRANSFERS = `
  CREATE TABLE IF NOT EXISTS transfers (
    transfer_id        TEXT PRIMARY KEY,
    session_id         TEXT NOT NULL,
    owner_device_id    TEXT NOT NULL,
    direction          TEXT NOT NULL,
    file_name          TEXT NOT NULL,
    mime_type          TEXT NOT NULL,
    total_size         INTEGER NOT NULL,
    expected_sha256    TEXT,
    source_fingerprint TEXT NOT NULL,
    temp_path          TEXT,
    final_path         TEXT,
    state              TEXT NOT NULL,
    received_offset    INTEGER NOT NULL DEFAULT 0,
    durable_offset     INTEGER NOT NULL DEFAULT 0,
    next_expected_seq  INTEGER NOT NULL DEFAULT 0,
    last_attempt_id    TEXT,
    expires_at         INTEGER NOT NULL,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    error_code         TEXT
  );
`;

export const CREATE_TRANSFERS_INDEXES = `
  CREATE INDEX IF NOT EXISTS transfers_owner_state_idx ON transfers(owner_device_id, state);
  CREATE INDEX IF NOT EXISTS transfers_expiry_idx ON transfers(expires_at);
`;

export const ALL_TABLES = [
  CREATE_ALLOWED_DIRECTORIES,
  CREATE_CONNECTED_CLIENTS,
  CREATE_DOWNLOAD_TOKENS,
  CREATE_LOCAL_MESSAGES,
  CREATE_ACCESS_LOGS,
  CREATE_TRANSFERS,
  CREATE_TRANSFERS_INDEXES,
].join('\n');
