#!/usr/bin/env bash
# 从 backups/ 中的 .db 或 .db.enc 恢复 Relay 数据库。
# 必须显式确认：RESTORE_CONFIRM=1 ./scripts/restore-db.sh backups/xxx.db[.enc]
# 加密备份需要设置 BACKUP_ENCRYPTION_KEY 环境变量
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

FILE="${1:-}"
if [[ -z "$FILE" || ! -f "$FILE" ]]; then
  echo "用法: RESTORE_CONFIRM=1 $0 backups/remotebridge-YYYYmmdd-HHMMSS.db[.enc]" >&2
  exit 1
fi
if [[ "${RESTORE_CONFIRM:-}" != "1" ]]; then
  echo "恢复会覆盖当前数据库；请设置 RESTORE_CONFIRM=1 后再执行" >&2
  exit 1
fi

VOLUME="${RB_VOLUME:-}"
if [[ -z "$VOLUME" ]]; then
  VOLUME="$(docker volume ls --format '{{.Name}}' | grep -E '_server-data$' | head -n 1 || true)"
fi
if [[ -z "$VOLUME" ]]; then
  echo "找不到 server-data volume；请设置 RB_VOLUME" >&2
  exit 1
fi

TMPDIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMPDIR"
}
trap cleanup EXIT

if [[ "$FILE" == *.enc ]]; then
  if [[ -z "${BACKUP_ENCRYPTION_KEY:-}" ]]; then
    echo "加密备份需要 BACKUP_ENCRYPTION_KEY" >&2
    exit 1
  fi
  openssl enc -d -aes-256-cbc -pbkdf2 \
    -in "$FILE" -out "$TMPDIR/remotebridge.db" -pass env:BACKUP_ENCRYPTION_KEY
else
  cp "$FILE" "$TMPDIR/remotebridge.db"
fi

echo "停止 server..."
docker compose stop server
restart_server() {
  echo "重启 server..."
  docker compose start server >/dev/null
}
trap 'cleanup; restart_server' EXIT

docker run --rm \
  -v "$VOLUME:/data" \
  -v "$TMPDIR:/restore:ro" \
  alpine sh -c "rm -f /data/remotebridge.db-wal /data/remotebridge.db-shm; cp /restore/remotebridge.db /data/remotebridge.db"

echo "恢复完成；请检查 /health/ready 与会话状态。"
