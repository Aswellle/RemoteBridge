#!/usr/bin/env bash
# 备份 Relay SQLite 数据库。
# 默认停止 server 以触发 WAL checkpoint，复制后自动重启。
# 可选加密：BACKUP_ENCRYPTION_KEY=<passphrase> ./scripts/backup-db.sh
# 可选指定 volume：RB_VOLUME=<project>_server-data
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
VOLUME="${RB_VOLUME:-}"

if [[ -z "$VOLUME" ]]; then
  VOLUME="$(docker volume ls --format '{{.Name}}' | grep -E '_server-data$' | head -n 1 || true)"
fi
if [[ -z "$VOLUME" ]]; then
  echo "找不到 server-data volume；请设置 RB_VOLUME" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
OUT="$BACKUP_DIR/remotebridge-$STAMP.db"

echo "停止 server 以 checkpoint WAL..."
docker compose stop server
restart_server() {
  echo "重启 server..."
  docker compose start server >/dev/null
}
trap restart_server EXIT

docker run --rm \
  -v "$VOLUME:/data:ro" \
  -v "$BACKUP_DIR:/backup" \
  alpine sh -c "cp /data/remotebridge.db /backup/remotebridge-$STAMP.db"

if [[ -n "${BACKUP_ENCRYPTION_KEY:-}" ]]; then
  openssl enc -aes-256-cbc -pbkdf2 -salt \
    -in "$OUT" -out "$OUT.enc" -pass env:BACKUP_ENCRYPTION_KEY
  rm -f "$OUT"
  OUT="$OUT.enc"
fi

echo "备份完成: $OUT"
