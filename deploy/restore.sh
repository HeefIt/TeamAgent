#!/usr/bin/env bash
set -Eeuo pipefail
# 需要输入的命令各自重定向 SQL 或归档文件。
exec </dev/null
umask 077
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1
export COMPOSE_DISABLE_ENV_FILE=1
: "${COMPOSE_PROJECT_NAME:?set an explicit compose project name}"
backup="${1:?usage: bash deploy/restore.sh /path/to/teamhub-TIMESTAMP.tar.gpg}"
passphrase="${BACKUP_PASSPHRASE:-}"
if [[ -n "${BACKUP_PASSPHRASE_FILE:-}" ]]; then
  passphrase="$(cat "$BACKUP_PASSPHRASE_FILE")"
fi
[[ -n "$passphrase" ]] || { echo "backup passphrase required" >&2; exit 1; }
compose=(docker compose -f deploy/compose.yml -p "$COMPOSE_PROJECT_NAME")
temp_root="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
work="$(mktemp -d "$temp_root/teamhub-restore.XXXXXXXX")"
trap '[[ "$work" == "$temp_root"/teamhub-restore.* ]] && rm -rf -- "$work"' EXIT
# 先验证完整密文，再读取归档；错误口令或被篡改的文件不能开始恢复。
gpg --batch --yes --pinentry-mode loopback --passphrase-fd 3 \
  --output "$work/backup.tar" --decrypt "$backup" 3<<<"$passphrase"
tar -xOf "$work/backup.tar" database.dump > "$work/database.dump"
tar -xOf "$work/backup.tar" attachments.tar > "$work/attachments.tar"
if [[ -n "$("${compose[@]}" ps --status running -q api worker)" ]]; then
  echo "stop api and worker before restore" >&2
  exit 1
fi
"${compose[@]}" up -d --wait db
count="$("${compose[@]}" exec -T db psql -U teamhub_owner -d teamhub -Atc \
  "select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')")"
[[ "$count" == 0 ]] || { echo "restore requires an empty database; existing data was not changed" >&2; exit 1; }
"${compose[@]}" run --rm --no-deps -T --entrypoint sh api -c \
  'test -z "$(ls -A /app/data/attachments)"' ||
  { echo "restore requires an empty attachments volume" >&2; exit 1; }
"${compose[@]}" exec -T db psql -v ON_ERROR_STOP=1 -U teamhub_owner -d teamhub <<'SQL'
SELECT 'CREATE ROLE teamhub_app LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'teamhub_app') \gexec
SELECT 'CREATE ROLE teamhub_agent LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'teamhub_agent') \gexec
SQL
"${compose[@]}" exec -T db pg_restore --exit-on-error --no-owner -U teamhub_owner -d teamhub < "$work/database.dump"
"${compose[@]}" run --rm --no-deps -T --entrypoint tar api -C /app/data/attachments -xf - < "$work/attachments.tar"
# pg_dump 不含集群角色密码；用当前环境设置两个运行角色的密码并补齐迁移。
"${compose[@]}" run --rm -T migrate
echo "backup restored; start api, worker and web after verification"
