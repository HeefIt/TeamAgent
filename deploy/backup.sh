#!/usr/bin/env bash
set -Eeuo pipefail
# Docker Compose 的非交互命令不应读取调用者的输入。
exec </dev/null
umask 077
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1
export COMPOSE_DISABLE_ENV_FILE=1
: "${COMPOSE_PROJECT_NAME:?set an explicit compose project name}"
: "${BACKUP_DIR:?set BACKUP_DIR outside the repository}"
passphrase="${BACKUP_PASSPHRASE:-}"
if [[ -n "${BACKUP_PASSPHRASE_FILE:-}" ]]; then
  passphrase="$(cat "$BACKUP_PASSPHRASE_FILE")"
fi
[[ -n "$passphrase" ]] || { echo "backup passphrase required" >&2; exit 1; }
compose=(docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME")
mkdir -p "$BACKUP_DIR"
temp_root="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
work="$(mktemp -d "$temp_root/teamhub-backup.XXXXXXXX")"
output="$BACKUP_DIR/teamhub-$(date -u +%Y%m%dT%H%M%S)-$RANDOM.tar.gpg"
stopped=0
cleanup() {
  result=$?
  trap - EXIT
  [[ "$work" == "$temp_root"/teamhub-backup.* ]] && rm -rf -- "$work"
  if (( stopped )); then
    "${compose[@]}" start api worker || result=1
  fi
  rm -f -- "$output.partial"
  exit "$result"
}
trap cleanup EXIT
# 同一维护窗口内静止写入，数据库和附件才属于同一个备份点。
for service in api worker; do
  [[ -n "$("${compose[@]}" ps --status running -q "$service")" ]] ||
    { echo "$service must be running before backup" >&2; exit 1; }
done
stopped=1
"${compose[@]}" stop api worker
"${compose[@]}" exec -T db pg_dump -U teamhub_owner -d teamhub -Fc > "$work/database.dump"
"${compose[@]}" run --rm --no-deps -T --entrypoint tar api -C /app/data/attachments -cf - . > "$work/attachments.tar"
tar -C "$work" -cf - database.dump attachments.tar |
  gpg --batch --yes --pinentry-mode loopback --passphrase-fd 3 \
    --symmetric --cipher-algo AES256 --output "$output.partial" 3<<<"$passphrase"
mv -- "$output.partial" "$output"
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'teamhub-*.tar.gpg' -mmin +43200 -delete
echo "backup created: $output"
