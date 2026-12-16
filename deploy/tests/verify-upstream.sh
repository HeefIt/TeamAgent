#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/../.."
export MSYS_NO_PATHCONV=1 COMPOSE_DISABLE_ENV_FILE=1
export COMPOSE_PROJECT_NAME="teamhub-proxy-test-$(openssl rand -hex 6)"
export TEAMHUB_WEB_MODE=upstream TEAMHUB_DOMAIN=localhost
export PROXY_SUBNET=172.30.24.0/28 CADDY_PROXY_IP=172.30.24.2 API_PROXY_IP=172.30.24.3
export TEAMHUB_SOCKET_DIR="${TMPDIR:-/tmp}/${COMPOSE_PROJECT_NAME}-missing"
if command -v cygpath >/dev/null; then TEAMHUB_SOCKET_DIR="$(cygpath -m "$TEAMHUB_SOCKET_DIR")"; fi
[[ ! -e "$TEAMHUB_SOCKET_DIR" ]]
export TEAMHUB_NGINX_GID="$(docker run --rm --network none --entrypoint id nginx:alpine -g nginx)"
export TEAMHUB_OWNER_PASSWORD="$(openssl rand -hex 24)"
export TEAMHUB_APP_PASSWORD="$(openssl rand -hex 24)"
export TEAMHUB_AGENT_PASSWORD="$(openssl rand -hex 24)"
export AI_EXTERNAL_ENABLED=false AI_REAL_DATA_ALLOWED=false
unset AI_BASE_URL AI_MODEL AI_API_KEY
base=(docker compose -p "$COMPOSE_PROJECT_NAME" -f deploy/compose.yml)
compose=("${base[@]}" -f deploy/tests/compose.proxy-test.yml)
export TEAMHUB_SHARED_SOCKET_VOLUME="${COMPOSE_PROJECT_NAME}_socket"
restore_web=(docker compose -p "${COMPOSE_PROJECT_NAME}-restore" -f deploy/tests/compose.restore-web.yml)
"${base[@]}" config --format json | node -e '
const assert = require("node:assert/strict");
const { services } = JSON.parse(require("node:fs").readFileSync(0));
assert.deepEqual(services.web.ports ?? [], [], "upstream must publish no TCP ports");
const dir = services.web.volumes.find(v => v.target === "/run/teamhub");
assert.equal(dir.type, "bind");
assert.ok(!dir.bind?.create_host_path);
assert.equal(services.api.environment.TRUSTED_PROXY_CIDRS, "172.30.24.2/32");
assert.equal(services.api.environment.COOKIE_SECURE, "true");
'

# 仅清理本次随机项目。镜像由调用方构建，可以复用于默认模式演练。
docker image inspect "${TEAMHUB_API_IMAGE:-teamhub-api:local}" \
  "${TEAMHUB_WEB_IMAGE:-teamhub-web:local}" >/dev/null
cleanup() {
  result=$?
  "${restore_web[@]}" down || result=1
  "${compose[@]}" down -v || result=1
  # 部分 Docker Desktop 文件共享后端会为缺失的绑定源创建空目录。
  if [[ -d "$TEAMHUB_SOCKET_DIR" ]]; then rmdir -- "$TEAMHUB_SOCKET_DIR" || result=1; fi
  exit "$result"
}
trap cleanup EXIT
if message="$(timeout 20 "${base[@]}" run --rm -T --no-deps web 2>&1)"; then
  echo 'missing host socket directory accepted' >&2; exit 1
fi
case "$message" in
  *'does not exist'*|*'with mode 0750'*) ;;
  *) echo "expected missing socket directory startup error: $message" >&2; exit 1 ;;
esac
if message="$(timeout 20 docker run --rm --network none --user "0:$TEAMHUB_NGINX_GID" \
  "${TEAMHUB_WEB_IMAGE:-teamhub-web:local}" sh /etc/caddy/start-upstream.sh 2>&1)"; then
  echo 'unmounted socket directory accepted' >&2; exit 1
fi
[[ "$message" == *'socket directory must be mounted'* ]] || { echo "$message" >&2; exit 1; }
if message="$(timeout 20 "${compose[@]}" run --rm -T --no-deps web 2>&1)"; then
  echo 'socket directory with default volume permissions accepted' >&2; exit 1
fi
[[ "$message" == *'with mode 0750'* ]] || { echo "$message" >&2; exit 1; }
echo 'missing bind source, missing mount and unprepared directory rejected'
"${compose[@]}" run --rm -T --no-deps --entrypoint sh web -ec \
  'chown "0:$(id -g)" /run/teamhub && chmod 0750 /run/teamhub'
# 模拟升级前未持锁的 Caddy。先证明它受到保护，再模拟异常退出，留下真实的陈旧套接字。
"${compose[@]}" run --rm -T --no-deps --entrypoint sh web -ec '
  socket=/run/teamhub/caddy.sock
  caddy run --config /etc/caddy/Caddyfile.upstream --adapter caddyfile >/tmp/old-caddy.log 2>&1 &
  old_pid=$!
  for attempt in $(seq 1 50); do [ -S "$socket" ] && break; sleep 0.1; done
  curl -q --noproxy "*" -fsS --unix-socket "$socket" http://localhost/ -o /dev/null
  rc=0
  timeout 8 sh /etc/caddy/start-upstream.sh >/tmp/guard.log 2>&1 || rc=$?
  test "$rc" = 1 && grep -F "socket already in use" /tmp/guard.log || exit 1
  curl -q --noproxy "*" -fsS --unix-socket "$socket" http://localhost/ -o /dev/null
  kill -KILL "$old_pid"
  wait "$old_pid" 2>/dev/null || :
  test -S "$socket"
  echo "live listener without lock preserved; stale socket left for restart"
'
"${compose[@]}" up -d --wait db
"${compose[@]}" run --rm -T migrate
"${compose[@]}" up -d --wait api web fixture

socket_id() { "${compose[@]}" exec -T web stat -c '%d:%i' /run/teamhub/caddy.sock; }
original_socket="$(socket_id)"
"${restore_web[@]}" up -d web
second_web="$("${restore_web[@]}" ps -aq web)"
if ! second_status="$(timeout 10 docker wait "$second_web")"; then
  echo 'second project stayed running with the live socket directory' >&2; exit 1
fi
[[ "$second_status" == 1 ]] && docker logs "$second_web" 2>&1 | grep -F 'socket already in use: /run/teamhub is locked' ||
  { echo "expected a socket conflict, got exit $second_status" >&2; exit 1; }
[[ "$(socket_id)" == "$original_socket" ]]
"${compose[@]}" exec -T fixture curl --noproxy '*' -fsS http://localhost/a/api/health |
  node -e 'require("node:assert/strict").deepEqual(JSON.parse(require("node:fs").readFileSync(0)), {status:"ok"})'
echo 'second project refused; original socket unchanged and first API healthy'

[[ -z "$(docker port "$("${compose[@]}" ps -q web)")" ]]
"${compose[@]}" exec -T web sh -ec '
  test -S /run/teamhub/caddy.sock
  test "$(stat -c "%u:%g:%a" /run/teamhub)" = "0:$(id -g):750"
  test "$(stat -c "%u:%g:%a" /run/teamhub/caddy.sock)" = "0:$(id -g):660"
'
docker run --rm --network none --user 65534:65534 \
  --mount "type=volume,src=${COMPOSE_PROJECT_NAME}_socket,dst=/run/teamhub,readonly" \
  "${TEAMHUB_API_IMAGE:-teamhub-api:local}" node --input-type=module -e '
import assert from "node:assert/strict";
import net from "node:net";
assert.notEqual(process.getgid(), Number(process.argv[1]));
const socket = net.connect("/run/teamhub/caddy.sock");
await assert.rejects(new Promise((resolve, reject) => {
  socket.once("connect", resolve).once("error", reject);
}), { code: "EACCES" });
console.log("unauthorized socket connection: EACCES");
' "$TEAMHUB_NGINX_GID"
"${compose[@]}" exec -T api node --input-type=module <<'JS'
import assert from 'node:assert/strict';
for (const port of [80, 443]) {
  await assert.rejects(fetch(`http://web:${port}`), e => e.cause?.code === 'ECONNREFUSED');
}
const proxy = 'http://fixture';
const health = await fetch(`${proxy}/a/api/health`);
assert.equal(health.status, 200);
assert.deepEqual(await health.json(), { status: 'ok' });
const index = await fetch(`${proxy}/a/`);
assert.equal(index.status, 200);
const script = (await index.text()).match(/src="(\/assets\/[^"]+\.js)"/);
assert.ok(script, 'frontend script missing');
const asset = await fetch(`${proxy}/a${script[1]}`);
assert.equal(asset.status, 200);
assert.match(asset.headers.get('content-type'), /javascript/);
assert.ok((await asset.arrayBuffer()).byteLength > 0);
console.log('no published ports; nginx over Unix socket: health, index and JavaScript OK');
const login = client => fetch(`${proxy}/${client}/api/trpc/auth.login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-teamhub-csrf': '1' },
  body: JSON.stringify({ loginName: 'fictional-missing-user', password: 'fictional-invalid' }),
});
for (const client of ['a', 'b']) {
  assert.equal((await fetch(`${proxy}/${client}/api/probe-${client}`)).status, 404);
}
for (let i = 0; i < 30; i++) assert.equal((await login('a')).status, 401);
const limited = await login('a');
assert.equal(limited.status, 429);
assert.ok(Number(limited.headers.get('retry-after')) > 0);
assert.equal((await login('b')).status, 401);
console.log('A: 30 x 401, then 429 with Retry-After; B: 401');
JS
"${compose[@]}" logs --no-log-prefix api | node -e '
const assert = require("node:assert/strict");
const probes = {};
for (const line of require("node:fs").readFileSync(0, "utf8").split("\n")) {
  if (!line.startsWith("{")) continue;
  const { req } = JSON.parse(line);
  if (req?.url.startsWith("/probe-")) probes[req.url] = req.remoteAddress;
}
assert.equal(probes["/probe-a"], "192.0.2.10");
assert.equal(probes["/probe-b"], "198.51.100.20");
console.log("API remoteAddress", probes);
'
