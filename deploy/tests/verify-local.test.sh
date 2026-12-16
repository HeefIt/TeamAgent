#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/../.."
temp_root="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
work="$(mktemp -d "$temp_root/teamhub-script-test.XXXXXXXX")"
trap '[[ "$work" == "$temp_root"/teamhub-script-test.* ]] && rm -rf -- "$work"' EXIT
export FAKE_DOCKER_STATE="$work/state"
mkdir -p "$work/bin" "$FAKE_DOCKER_STATE"
export VERIFY_BASE_IMAGES_DIR="$work/bases"
mkdir -p "$VERIFY_BASE_IMAGES_DIR/node" "$VERIFY_BASE_IMAGES_DIR/caddy"
printf '{"schemaVersion":2,"manifests":[]}\n' > "$VERIFY_BASE_IMAGES_DIR/node/index.json"
cp "$VERIFY_BASE_IMAGES_DIR/node/index.json" "$VERIFY_BASE_IMAGES_DIR/caddy/index.json"
touch "$FAKE_DOCKER_STATE/protected-image" "$FAKE_DOCKER_STATE/protected-cache"
cat > "$work/bin/docker" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
state="$FAKE_DOCKER_STATE"
case "$*" in
  "info --format {{.HTTPProxy}}"|"info --format {{.HTTPSProxy}}")
    echo "http://fictional-proxy.invalid:3128" ;;
  "info --format {{.NoProxy}}") echo "localhost,127.0.0.1" ;;
  "compose "*" ps -aq"|"volume ls "*|"network ls "*) exit 0 ;;
  "image inspect teamhub-verify-"*)
    test -f "$state/${*: -1}" ;;
  "buildx inspect teamhub-verify-builder") test -f "$state/builder" ;;
  "buildx create "*)
    [[ "$*" == *"env.HTTP_PROXY=http://fictional-proxy.invalid:3128"* &&
       "$*" == *"env.HTTPS_PROXY=http://fictional-proxy.invalid:3128"* ]] ||
      { echo "builder did not inherit the daemon proxy" >&2; exit 97; }
    touch "$state/builder" "$state/build-cache" ;;
  "buildx build "*)
    # 只有一个构建目标可运行，第二个构建故意失败。
    [[ "$*" == *"--builder teamhub-verify-builder"* ]]
    [[ "$*" == *"--build-arg NODE_IMAGE=verify-node-base"* &&
       "$*" == *"--build-context verify-node-base=oci-layout://"* ]] ||
      { echo "cached base context was not used" >&2; exit 96; }
    [[ ! -e "$state/build-in-progress" ]]
    touch "$state/build-in-progress"
    if [[ "$*" == *"Dockerfile.api"* ]]; then
      [[ " $* " == *" --build-arg GOMEMLIMIT=768MiB "* &&
         " $* " == *" --build-arg GOMAXPROCS=2 "* ]] ||
        { echo "API verification build is missing its compiler limits" >&2; exit 95; }
      touch "$state/teamhub-verify-api:local"
      rm "$state/build-in-progress"
    elif [[ "$*" == *"Dockerfile.web"* ]]; then
      [[ "$*" != *GOMEMLIMIT* && "$*" != *GOMAXPROCS* ]] ||
        { echo "API compiler limits leaked into the web build" >&2; exit 95; }
      test -f "$state/teamhub-verify-api:local"
      rm "$state/build-in-progress"
      echo "fictional web build failure" >&2
      exit 42
    else exit 99; fi ;;
  "compose "*" build "*)
    echo "unisolated compose build" >&2
    exit 43 ;;
  "compose "*" down -v --remove-orphans") touch "$state/project-cleaned" ;;
  "image rm teamhub-verify-"*)
    for image in "${@:3}"; do rm "$state/$image"; done ;;
  "buildx rm teamhub-verify-builder")
    rm "$state/builder" "$state/build-cache" ;;
  *) echo "unexpected docker operation: $*" >&2; exit 98 ;;
esac
SH
chmod +x "$work/bin/docker"
if PATH="$work/bin:$PATH" bash deploy/verify-local.sh > "$work/output.log" 2>&1; then
  echo "verification must fail when the web build fails" >&2; exit 1
fi
grep -q 'fictional web build failure' "$work/output.log" ||
  { cat "$work/output.log"; exit 1; }
test -f "$FAKE_DOCKER_STATE/project-cleaned"
test ! -e "$FAKE_DOCKER_STATE/teamhub-verify-api:local"
test ! -e "$FAKE_DOCKER_STATE/builder"
test ! -e "$FAKE_DOCKER_STATE/build-cache"
test -f "$FAKE_DOCKER_STATE/protected-image"
test -f "$FAKE_DOCKER_STATE/protected-cache"
if grep -q '^restore verified$' "$work/output.log"; then
  echo "failed verification printed a success marker" >&2; exit 1
fi
echo "serial builds and isolated failure cleanup verified"
