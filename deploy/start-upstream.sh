#!/bin/sh
set -eu
dir=/run/teamhub
if ! mountpoint -q "$dir" || [ ! -d "$dir" ]; then
  echo "socket directory must be mounted at $dir" >&2
  exit 1
fi
gid=$(id -g)
if [ "$gid" = 0 ] || [ "$(stat -c '%u:%g:%a' "$dir")" != "0:$gid:750" ]; then
  echo "socket directory must be owned by root:<nginx worker group> with mode 0750" >&2
  exit 1
fi

# 锁目录 inode，避免两次并发启动同时看到空路径。Caddy 继承 fd 9，退出时自动释放。
exec 9<"$dir"
if ! flock -n 9; then
  echo "socket already in use: $dir is locked" >&2
  exit 1
fi
socket=$dir/caddy.sock
if [ -L "$socket" ] || { [ -e "$socket" ] && [ ! -S "$socket" ]; }; then
  echo "unexpected file at $socket; refusing to replace it" >&2
  exit 1
fi
if [ -S "$socket" ]; then
  # 旧版实例不持锁。任何 HTTP 状态都是连通；超时或其他不确定结果也保留原路径。
  rc=0
  trace=$(LC_ALL=C curl -q --noproxy '*' --unix-socket "$socket" --max-time 2 \
    --head --verbose --silent --output /dev/null http://localhost/ 2>&1) || rc=$?
  case "$rc:$trace" in
    0:*) echo "socket already in use: $socket accepts connections" >&2; exit 1 ;;
    7:*': Connection refused'*) rm -- "$socket" ;;
    *) echo "cannot confirm $socket is stale (curl exit $rc); refusing to replace it" >&2; exit 1 ;;
  esac
fi
exec caddy run --config /etc/caddy/Caddyfile.upstream --adapter caddyfile
