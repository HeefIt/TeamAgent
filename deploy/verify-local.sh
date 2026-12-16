#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1
export COMPOSE_DISABLE_ENV_FILE=1
# 固定独立项目；不接受调用者的开发项目名，也不加载任何 .env。
export COMPOSE_PROJECT_NAME=teamhub-verify
export COMPOSE_PARALLEL_LIMIT=1
export TEAMHUB_API_IMAGE=teamhub-verify-api:local
export TEAMHUB_WEB_IMAGE=teamhub-verify-web:local
export TEAMHUB_DOMAIN=localhost
export TEAMHUB_WEB_MODE=direct
export WEB_BIND=127.0.0.1
export WEB_HTTP_PORT="${VERIFY_HTTP_PORT:-18080}"
export WEB_HTTPS_PORT="${VERIFY_HTTPS_PORT:-18443}"
export PROXY_SUBNET="${VERIFY_PROXY_SUBNET:-172.30.23.0/28}"
export CADDY_PROXY_IP="${VERIFY_CADDY_PROXY_IP:-172.30.23.2}"
export API_PROXY_IP="${VERIFY_API_PROXY_IP:-172.30.23.3}"
export TEAMHUB_OWNER_PASSWORD="$(openssl rand -hex 24)"
export TEAMHUB_APP_PASSWORD="$(openssl rand -hex 24)"
export TEAMHUB_AGENT_PASSWORD="$(openssl rand -hex 24)"
export AI_EXTERNAL_ENABLED=false
export AI_REAL_DATA_ALLOWED=false
unset AI_BASE_URL AI_MODEL AI_API_KEY
export BACKUP_PASSPHRASE="$(openssl rand -hex 32)"
unset BACKUP_PASSPHRASE_FILE
temp_root="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
work="$(mktemp -d "$temp_root/teamhub-verify.XXXXXXXX")"
export BACKUP_DIR="$work/backups"
export GNUPGHOME="$work/gnupg"
mkdir -m 700 "$GNUPGHOME"
compose=(docker compose -f deploy/compose.yml -p teamhub-verify)
owns_project=0
owns_builder=0
cleanup() {
  result=$?
  trap - EXIT
  if (( owns_project )); then
    "${compose[@]}" down -v --remove-orphans || result=1
    for image in "$TEAMHUB_API_IMAGE" "$TEAMHUB_WEB_IMAGE"; do
      if docker image inspect "$image" > /dev/null 2>&1; then
        docker image rm "$image" || result=1
      fi
    done
  fi
  if (( owns_builder )); then
    # 专用构建器的删除同时移除其容器、卷和中间构建缓存。
    docker buildx rm teamhub-verify-builder || result=1
  fi
  [[ "$work" == "$temp_root"/teamhub-verify.* ]] && rm -rf -- "$work"
  if (( result == 0 )); then echo "restore verified"; fi
  exit "$result"
}
trap cleanup EXIT
# 避免覆盖上次失败后仍保留的验证数据，先检查项目是否为空。
existing_containers="$("${compose[@]}" ps -aq)"
existing_volumes="$(docker volume ls -q --filter label=com.docker.compose.project=teamhub-verify)"
existing_networks="$(docker network ls -q --filter label=com.docker.compose.project=teamhub-verify)"
if [[ -n "$existing_containers$existing_volumes$existing_networks" ]] ||
   docker image inspect "$TEAMHUB_API_IMAGE" > /dev/null 2>&1 ||
   docker image inspect "$TEAMHUB_WEB_IMAGE" > /dev/null 2>&1 ||
   docker buildx inspect teamhub-verify-builder > /dev/null 2>&1; then
  trap - EXIT
  [[ "$work" == "$temp_root"/teamhub-verify.* ]] && rm -rf -- "$work"
  echo "teamhub-verify already exists; inspect it before rerunning" >&2
  exit 1
fi
owns_project=1
cat > "$work/buildkitd.toml" <<'TOML'
[worker.oci]
  max-parallelism = 1
TOML
node_image=node:24-bookworm-slim
caddy_image=caddy:2-alpine
node_context=()
caddy_context=()
if [[ -n "${VERIFY_BASE_IMAGES_DIR:-}" ]]; then
  for image in node caddy; do
    [[ -f "$VERIFY_BASE_IMAGES_DIR/$image/index.json" ]] ||
      { echo "cached $image OCI layout is missing" >&2; exit 1; }
  done
  base_dir="$(cd "$VERIFY_BASE_IMAGES_DIR" && pwd -P)"
  if command -v cygpath > /dev/null 2>&1; then
    base_dir="$(cygpath -m "$base_dir")"
  fi
  node_image=verify-node-base
  caddy_image=verify-caddy-base
  node_context=(--build-context "verify-node-base=oci-layout://$base_dir/node")
  caddy_context=(--build-context "verify-caddy-base=oci-layout://$base_dir/caddy")
fi
buildkit_config="$work/buildkitd.toml"
if command -v cygpath > /dev/null 2>&1; then
  buildkit_config="$(cygpath -m "$buildkit_config")"
fi
# docker-container 构建器不自动继承 Desktop 的当前代理；只传给临时构建器。
builder_proxy=()
http_proxy="$(docker info --format '{{.HTTPProxy}}')"
https_proxy="$(docker info --format '{{.HTTPSProxy}}')"
no_proxy="$(docker info --format '{{.NoProxy}}')"
if [[ -n "${NO_PROXY:-}" ]]; then
  no_proxy="${no_proxy:+$no_proxy,}$NO_PROXY"
fi
if [[ -n "$http_proxy" ]]; then
  [[ "$http_proxy" == *://* ]] || http_proxy="http://$http_proxy"
  builder_proxy+=(--driver-opt "env.HTTP_PROXY=$http_proxy")
fi
if [[ -n "$https_proxy" ]]; then
  [[ "$https_proxy" == *://* ]] || https_proxy="http://$https_proxy"
  builder_proxy+=(--driver-opt "env.HTTPS_PROXY=$https_proxy")
fi
if [[ -n "$no_proxy" ]]; then
  builder_proxy+=(--driver-opt "\"env.NO_PROXY=$no_proxy\"")
fi
docker buildx create --name teamhub-verify-builder --driver docker-container \
  --driver-opt memory=1536m --driver-opt memory-swap=1536m \
  --driver-opt cpu-period=100000 --driver-opt cpu-quota=200000 \
  "${builder_proxy[@]}" \
  --buildkitd-config "$buildkit_config"
owns_builder=1
docker buildx build --builder teamhub-verify-builder --load \
  --build-arg "NODE_IMAGE=$node_image" \
  --build-arg GOMEMLIMIT=768MiB --build-arg GOMAXPROCS=2 \
  "${node_context[@]}" \
  -f deploy/Dockerfile.api -t "$TEAMHUB_API_IMAGE" .
docker buildx build --builder teamhub-verify-builder --load \
  --build-arg "NODE_IMAGE=$node_image" --build-arg "CADDY_IMAGE=$caddy_image" \
  "${node_context[@]}" "${caddy_context[@]}" \
  -f deploy/Dockerfile.web -t "$TEAMHUB_WEB_IMAGE" .
"${compose[@]}" up -d --wait db
"${compose[@]}" run --rm -T migrate
"${compose[@]}" up -d --wait api worker web
# 运行解析后的配置，核对真实发布端口；db/api/worker 不允许有宿主机端口。
"${compose[@]}" config --format json > "$work/compose.json"
node -e '
const fs = require("node:fs");
const assert = require("node:assert/strict");
const config = JSON.parse(fs.readFileSync(0, "utf8"));
for (const [name, service] of Object.entries(config.services))
  if (name !== "web") assert.equal(service.ports?.length ?? 0, 0);
assert.deepEqual(config.services.web.ports.map(p => p.target).sort((a, b) => a - b), [80, 443]);
const api = config.services.api.environment;
const worker = config.services.worker.environment;
for (const key of ["DATABASE_URL_AGENT", "AI_BASE_URL", "AI_MODEL", "AI_API_KEY"])
  assert.equal(Object.hasOwn(api, key), false);
assert.equal(new URL(worker.DATABASE_URL_AGENT).username, "teamhub_agent");
for (const key of ["AI_EXTERNAL_ENABLED", "AI_REAL_DATA_ALLOWED"]) {
  assert.equal(api[key], "false");
  assert.equal(worker[key], "false");
}
' < "$work/compose.json"
verify_agent_role() {
  "${compose[@]}" exec -T worker node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { agentDb } from './src/core/agent/db.js';
const db = agentDb();
try {
  const { rows } = await db.$client.query(`select current_user as role,
    has_table_privilege(current_user, 'agent_runs', 'INSERT') as can_record,
    has_table_privilege(current_user, 'work_items', 'UPDATE') as can_update_items`);
  assert.deepEqual(rows, [{ role: 'teamhub_agent', can_record: true, can_update_items: false }]);
} finally { await db.$client.end(); }
JS
}
verify_agent_role
# 检查 Caddy 的 HTTPS、API 路径改写及静态站点，localhost 使用本地 CA。
for attempt in {1..30}; do
  if curl --silent --fail --insecure "https://localhost:$WEB_HTTPS_PORT/api/health" > "$work/health.json"; then break; fi
  sleep 1
done
curl --silent --fail --insecure "https://localhost:$WEB_HTTPS_PORT/" > "$work/index.html"
node -e 'require("node:assert/strict").deepEqual(JSON.parse(require("node:fs").readFileSync(0, "utf8")), { status: "ok" })' < "$work/health.json"
grep -q '<html' "$work/index.html"
# 使用真实命令链创建管理员和记录，生成附件；密码和二步验证密钥不输出。
"${compose[@]}" exec -T api node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { generate } from 'otplib';
import { createDb } from './src/core/db.js';
import { createFirstAdmin } from './src/modules/auth/service.js';
const db = createDb(process.env.DATABASE_URL);
try {
  const admin = await createFirstAdmin(db, { loginName: 'fictional-verify-admin', displayName: '虚构恢复管理员' });
  let cookie;
  async function command(path, data) {
    const response = await fetch(`http://127.0.0.1:3000/trpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-teamhub-csrf': '1', 'idempotency-key': randomUUID(), ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(data),
    });
    assert.equal(response.status, 200, path);
    const header = response.headers.get('set-cookie');
    if (header) {
      assert.match(header, /; Secure/);
      cookie = header.split(';')[0];
    }
    return (await response.json()).result.data;
  }
  await command('auth.login', { loginName: 'fictional-verify-admin', password: admin.password });
  await command('auth.changePassword', { currentPassword: admin.password, newPassword: randomUUID() });
  const binding = await command('auth.totpBegin', {});
  await command('auth.totpEnable', { secret: binding.secret, code: await generate({ secret: binding.secret }) });
  await command('record.create', { workDate: '2026-11-16', doneText: '虚构备份恢复记录' });
  await writeFile('/app/data/attachments/fictional-verify.txt', 'fictional attachment\n', { mode: 0o600 });
  console.log('administrator and record created');
} finally { await db.$client.end(); }
JS
bash deploy/backup.sh
backup=("$BACKUP_DIR"/teamhub-*.tar.gpg)
[[ ${#backup[@]} == 1 && -s "${backup[0]}" ]]
# 错误口令必须在任何数据库/卷写入前失败。
if BACKUP_PASSPHRASE=fictional-wrong-passphrase bash deploy/restore.sh "${backup[0]}" > "$work/wrong-key.log" 2>&1; then
  echo "wrong backup passphrase was accepted" >&2; exit 1
fi
db_volume="$("${compose[@]}" ps -q db | xargs docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}')"
[[ "$db_volume" == teamhub-verify_db ]]
echo "deleting verification volumes: $db_volume and teamhub-verify_attachments"
"${compose[@]}" down -v
if docker volume inspect "$db_volume" > /dev/null 2>&1; then
  echo "verification database volume was not deleted" >&2; exit 1
fi
bash deploy/restore.sh "${backup[0]}"
"${compose[@]}" up -d --wait api worker web
verify_agent_role
record="$("${compose[@]}" exec -T db psql -U teamhub_owner -d teamhub -Atc \
  "select count(*) from work_records where done_text = '虚构备份恢复记录'")"
[[ "$record" == 1 ]]
"${compose[@]}" exec -T api node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
assert.equal(await readFile('/app/data/attachments/fictional-verify.txt', 'utf8'), 'fictional attachment\n');
JS
# 非空目标必须拒绝二次恢复，且原记录保持不变。
"${compose[@]}" stop api worker
if bash deploy/restore.sh "${backup[0]}" > "$work/nonempty.log" 2>&1; then
  echo "nonempty restore target was accepted" >&2; exit 1
fi
[[ "$("${compose[@]}" exec -T db psql -U teamhub_owner -d teamhub -Atc 'select count(*) from work_records')" == 1 ]]
echo "database record and attachment restored"
bash deploy/tests/verify-upstream.sh
