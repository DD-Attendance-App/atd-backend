#!/usr/bin/env bash
# Deployment orchestration tests (runs on Linux / GitHub Actions; use Git Bash on Windows).
set -euo pipefail

# Git Bash defaults copy on ln -s; production and these tests require real symlinks.
case "${OSTYPE:-}" in
  msys* | cygwin*) export MSYS="${MSYS:-winsymlinks:nativestrict}" ;;
esac

canon_path() {
  if [[ -d "$1" ]]; then
    (cd "$1" && pwd -P)
  else
    printf '%s\n' "$1"
  fi
}

current_points_to() {
  local root="$1" sha="$2"
  [[ "$(canon_path "$root/current" 2>/dev/null || true)" == "$(canon_path "$root/releases/$sha")" ]]
}

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ACTIVATE="$ROOT/deploy/activate-release.sh"
FAKE_BIN="$ROOT/deploy/test/fake-bin"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

export PM2_APP_NAME=attivro-backend
export ATTIVRO_NODE_BIN="${ATTIVRO_NODE_BIN:-$(command -v node)}"
[[ -n "$ATTIVRO_NODE_BIN" ]] || { echo "node not found"; exit 1; }
export HEALTH_URL='http://127.0.0.1:4000/health/ready'
export READY_ATTEMPTS=3
export READY_SLEEP_SEC=0
chmod +x "$FAKE_BIN"/* 2>/dev/null || true
export PATH="$FAKE_BIN:$PATH"

make_artifact() {
  local sha="$1"
  local dir="$WORK/pkg-$sha"
  rm -rf "$dir"
  mkdir -p "$dir/dist"
  echo "// stub" > "$dir/dist/index.js"
  cp "$ROOT/ecosystem.config.cjs" "$dir/"
  echo '{"name":"atd-backend"}' > "$dir/package.json"
  printf '%s\n' "$sha" > "$dir/REVISION"
  tar -czf "$WORK/artifact-$sha.tar.gz" -C "$dir" .
  (cd "$WORK" && sha256sum "artifact-$sha.tar.gz" > "artifact-$sha.tar.gz.sha256")
}

run_activate() {
  local sha="$1"
  [[ -n "${ATTIVRO_ROOT:-}" ]] || {
    export ATTIVRO_ROOT="$WORK/root-$RANDOM"
    mkdir -p "$ATTIVRO_ROOT/deploy"
    export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
    touch "$PM2_FAKE_STATE"
  }
  bash "$ACTIVATE" "$sha" "$WORK/artifact-$sha.tar.gz" "$WORK/artifact-$sha.tar.gz.sha256"
}

pass() { echo "PASS $1"; }

echo "== deploy orchestration tests =="

SHA_OK="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
export ATTIVRO_ROOT="$WORK/root-success"
mkdir -p "$ATTIVRO_ROOT/deploy"
export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
touch "$PM2_FAKE_STATE"
export MOCK_READY_SHA="$SHA_OK"
export MOCK_READY_FAIL_FOR=""
make_artifact "$SHA_OK"
run_activate "$SHA_OK"
current_points_to "$ATTIVRO_ROOT" "$SHA_OK" || { echo "FAIL missing current"; exit 1; }
grep -q '^save$' "$PM2_FAKE_STATE" || { echo "FAIL pm2 save"; exit 1; }
pass "successful activation"

run_activate "$SHA_OK"
pass "duplicate sha redeploy"

SHA_BAD="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
SHA_PREV="$SHA_OK"
export ATTIVRO_ROOT="$WORK/root-rollback"
mkdir -p "$ATTIVRO_ROOT/deploy" "$ATTIVRO_ROOT/releases/$SHA_PREV/dist"
echo ok > "$ATTIVRO_ROOT/releases/$SHA_PREV/dist/index.js"
cp "$ROOT/ecosystem.config.cjs" "$ATTIVRO_ROOT/releases/$SHA_PREV/"
printf '%s\n' "$SHA_PREV" > "$ATTIVRO_ROOT/releases/$SHA_PREV/REVISION"
ln -sfn "$ATTIVRO_ROOT/releases/$SHA_PREV" "$ATTIVRO_ROOT/current"
export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
echo "running:attivro-backend" > "$PM2_FAKE_STATE"
make_artifact "$SHA_BAD"
export MOCK_READY_SHA="$SHA_PREV"
export MOCK_READY_FAIL_FOR="$SHA_BAD"
set +e
bash "$ACTIVATE" "$SHA_BAD" "$WORK/artifact-$SHA_BAD.tar.gz" "$WORK/artifact-$SHA_BAD.tar.gz.sha256"
code=$?
set -e
[[ $code -ne 0 ]] || { echo "FAIL expected non-zero exit"; exit 1; }
current_points_to "$ATTIVRO_ROOT" "$SHA_PREV" || { echo "FAIL rollback symlink"; exit 1; }
grep -q "^cwd:$ATTIVRO_ROOT/releases/$SHA_PREV$" "$PM2_FAKE_STATE" || { echo "FAIL rollback pm2 cwd"; exit 1; }
grep -q '^save$' "$PM2_FAKE_STATE" || { echo "FAIL pm2 save after rollback"; exit 1; }
pass "rollback after failed readiness"

SHA_FIRST="cccccccccccccccccccccccccccccccccccccccc"
export ATTIVRO_ROOT="$WORK/root-first-fail"
mkdir -p "$ATTIVRO_ROOT/deploy"
export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
touch "$PM2_FAKE_STATE"
make_artifact "$SHA_FIRST"
export MOCK_READY_SHA="$SHA_FIRST"
export MOCK_READY_FAIL_FOR="$SHA_FIRST"
set +e
bash "$ACTIVATE" "$SHA_FIRST" "$WORK/artifact-$SHA_FIRST.tar.gz" "$WORK/artifact-$SHA_FIRST.tar.gz.sha256"
code=$?
set -e
[[ $code -ne 0 ]] || { echo "FAIL expected first-fail exit"; exit 1; }
[[ ! -e "$ATTIVRO_ROOT/current" ]] || { echo "FAIL current should be absent"; exit 1; }
! grep -q '^save$' "$PM2_FAKE_STATE" || { echo "FAIL pm2 save must not run on first-fail"; exit 1; }
pass "first deployment failure cleanup"

SHA_D="dddddddddddddddddddddddddddddddddddddddd"
SHA_E="eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
export ATTIVRO_ROOT="$WORK/root-retain"
mkdir -p "$ATTIVRO_ROOT/deploy"
export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
touch "$PM2_FAKE_STATE"
for s in "$SHA_OK" "$SHA_D" "$SHA_E"; do
  export MOCK_READY_SHA="$s"
  export MOCK_READY_FAIL_FOR=""
  make_artifact "$s"
  bash "$ACTIVATE" "$s" "$WORK/artifact-$s.tar.gz" "$WORK/artifact-$s.tar.gz.sha256"
done
count="$(find "$ATTIVRO_ROOT/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
[[ "$count" -eq 2 ]] || { echo "FAIL retention expected exactly 2 got $count"; exit 1; }
[[ -d "$ATTIVRO_ROOT/releases/$SHA_E" ]] || { echo "FAIL active release missing"; exit 1; }
[[ -d "$ATTIVRO_ROOT/releases/$SHA_D" ]] || { echo "FAIL rollback release missing"; exit 1; }
[[ ! -d "$ATTIVRO_ROOT/releases/$SHA_OK" ]] || { echo "FAIL oldest release should be pruned"; exit 1; }
current_points_to "$ATTIVRO_ROOT" "$SHA_E" || { echo "FAIL current symlink"; exit 1; }
pass "release retention current and previous"

# Identical timestamps: prune must not rely on ls sort order
find "$ATTIVRO_ROOT/releases" -mindepth 1 -maxdepth 1 -type d -exec touch -m -t 202001010000 {} +
export MOCK_READY_SHA="$SHA_E"
make_artifact "$SHA_E"
bash "$ACTIVATE" "$SHA_E" "$WORK/artifact-$SHA_E.tar.gz" "$WORK/artifact-$SHA_E.tar.gz.sha256"
count="$(find "$ATTIVRO_ROOT/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
[[ "$count" -eq 2 ]] || { echo "FAIL retention with identical mtime expected 2 got $count"; exit 1; }
pass "release retention identical timestamps"

# Regression: prune while cwd is inside active release (pm2_reload pattern)
(
  cd "$ATTIVRO_ROOT/releases/$SHA_E"
  export MOCK_READY_SHA="$SHA_E"
  bash "$ACTIVATE" "$SHA_E" "$WORK/artifact-$SHA_E.tar.gz" "$WORK/artifact-$SHA_E.tar.gz.sha256" 2> "$WORK/getcwd-err.txt"
) || { echo "FAIL redeploy from inside release dir"; exit 1; }
if grep -qi 'getcwd' "$WORK/getcwd-err.txt" 2>/dev/null; then
  echo "FAIL getcwd error while pruning from release cwd"
  cat "$WORK/getcwd-err.txt"
  exit 1
fi
pass "prune safe cwd when activating from release directory"

if command -v flock >/dev/null 2>&1; then
  SHA_LOCK="ffffffffffffffffffffffffffffffffffffffff"
  export ATTIVRO_ROOT="$WORK/root-stale-lock"
  mkdir -p "$ATTIVRO_ROOT/deploy"
  export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
  touch "$PM2_FAKE_STATE"
  make_artifact "$SHA_LOCK"
  (
    exec 9>"$ATTIVRO_ROOT/deploy/deploy.lock"
    flock -n 9
    sleep 15
  ) &
  lock_pid=$!
  sleep 0.3
  export MOCK_READY_SHA="$SHA_LOCK"
  export MOCK_READY_FAIL_FOR=""
  set +e
  bash "$ACTIVATE" "$SHA_LOCK" "$WORK/artifact-$SHA_LOCK.tar.gz" "$WORK/artifact-$SHA_LOCK.tar.gz.sha256"
  lock_code=$?
  set -e
  kill "$lock_pid" 2>/dev/null || true
  wait "$lock_pid" 2>/dev/null || true
  [[ $lock_code -ne 0 ]] || { echo "FAIL stale deployment should be rejected"; exit 1; }
  pass "stale deployment lock"
else
  echo "SKIP stale deployment lock (flock unavailable)"
fi

# Three consecutive deployments must refresh PM2 cwd/metadata each time
SHA_1="1111111111111111111111111111111111111111"
SHA_2="2222222222222222222222222222222222222222"
SHA_3="3333333333333333333333333333333333333333"
export ATTIVRO_ROOT="$WORK/root-three-deploy"
mkdir -p "$ATTIVRO_ROOT/deploy"
ATTIVRO_ROOT="$(canon_path "$ATTIVRO_ROOT")"
export ATTIVRO_ROOT
export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
touch "$PM2_FAKE_STATE"
for s in "$SHA_1" "$SHA_2" "$SHA_3"; do
  export MOCK_READY_SHA="$s"
  export MOCK_READY_FAIL_FOR=""
  make_artifact "$s"
  bash "$ACTIVATE" "$s" "$WORK/artifact-$s.tar.gz" "$WORK/artifact-$s.tar.gz.sha256"
  grep -q "^cwd:$ATTIVRO_ROOT/releases/$s$" "$PM2_FAKE_STATE" || { echo "FAIL pm2 cwd for $s"; exit 1; }
  grep -q "^exec:$ATTIVRO_ROOT/releases/$s/dist/index.js$" "$PM2_FAKE_STATE" || { echo "FAIL pm2 exec for $s"; exit 1; }
done
count="$(find "$ATTIVRO_ROOT/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
[[ "$count" -eq 2 ]] || { echo "FAIL three-deploy retention expected 2 got $count"; exit 1; }
[[ ! -d "$ATTIVRO_ROOT/releases/$SHA_1" ]] || { echo "FAIL SHA_1 should be pruned"; exit 1; }
pass "three consecutive deployments update PM2 paths and prune oldest"

# Stale PM2 metadata (old cwd) is replaced on next activate, not reload-in-place
export ATTIVRO_ROOT="$WORK/root-stale-pm2"
mkdir -p "$ATTIVRO_ROOT/deploy" "$ATTIVRO_ROOT/releases/$SHA_1/dist"
echo ok > "$ATTIVRO_ROOT/releases/$SHA_1/dist/index.js"
cp "$ROOT/ecosystem.config.cjs" "$ATTIVRO_ROOT/releases/$SHA_1/"
printf '%s\n' "$SHA_1" > "$ATTIVRO_ROOT/releases/$SHA_1/REVISION"
ln -sfn "$ATTIVRO_ROOT/releases/$SHA_1" "$ATTIVRO_ROOT/current"
export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
printf 'running:attivro-backend\ncwd:%s/releases/stale00000000000000000000000000000000\n' "$ATTIVRO_ROOT" > "$PM2_FAKE_STATE"
printf 'cwd=%s/releases/stale00000000000000000000000000000000\nexec=%s/releases/stale/dist/index.js\nrev=stale\ninterp=/usr/bin/node\n' \
  "$ATTIVRO_ROOT" "$ATTIVRO_ROOT" > "${PM2_FAKE_STATE}.meta"
export MOCK_READY_SHA="$SHA_2"
make_artifact "$SHA_2"
bash "$ACTIVATE" "$SHA_2" "$WORK/artifact-$SHA_2.tar.gz" "$WORK/artifact-$SHA_2.tar.gz.sha256"
grep -q "^cwd:$ATTIVRO_ROOT/releases/$SHA_2$" "$PM2_FAKE_STATE" || { echo "FAIL stale metadata not replaced"; exit 1; }
pass "stale PM2 metadata corrected on deploy"

# Manual sync + restart after pruning old release tree
export ATTIVRO_ROOT="$WORK/root-manual-sync"
mkdir -p "$ATTIVRO_ROOT/deploy"
export PM2_FAKE_STATE="$ATTIVRO_ROOT/deploy/pm2.state"
touch "$PM2_FAKE_STATE"
export MOCK_READY_SHA="$SHA_2"
make_artifact "$SHA_2"
bash "$ACTIVATE" "$SHA_2" "$WORK/artifact-$SHA_2.tar.gz" "$WORK/artifact-$SHA_2.tar.gz.sha256"
make_artifact "$SHA_3"
export MOCK_READY_SHA="$SHA_3"
bash "$ACTIVATE" "$SHA_3" "$WORK/artifact-$SHA_3.tar.gz" "$WORK/artifact-$SHA_3.tar.gz.sha256"
rm -rf "$ATTIVRO_ROOT/releases/$SHA_2"
bash "$ROOT/deploy/sync-pm2-current.sh"
grep -q "^cwd:$ATTIVRO_ROOT/releases/$SHA_3$" "$PM2_FAKE_STATE" || { echo "FAIL sync-pm2-current cwd"; exit 1; }
pm2 restart "$PM2_APP_NAME"
grep -q '^restart:attivro-backend$' "$PM2_FAKE_STATE" || { echo "FAIL pm2 restart after prune"; exit 1; }
pass "manual sync and restart after old release pruned"

node "$ROOT/deploy/test/ecosystem.config.test.mjs"

DUMP_SAMPLE="$WORK/sample-dump.pm2"
printf '%s\n' '[{"name":"attivro-backend","pm2_env":{"env":{"NODE_ENV":"production","DEPLOY_REVISION":"abc","HOST":"127.0.0.1"}}}]' > "$DUMP_SAMPLE"
PM2_DUMP="$DUMP_SAMPLE" node "$ROOT/deploy/verify-pm2-dump-secrets.mjs"
LEAK_DUMP="$WORK/leak-dump.pm2"
printf '%s\n' '[{"name":"attivro-backend","pm2_env":{"env":{"SUPABASE_SERVICE_ROLE_KEY":"leaked"}}}]' > "$LEAK_DUMP"
if PM2_DUMP="$LEAK_DUMP" node "$ROOT/deploy/verify-pm2-dump-secrets.mjs" 2>/dev/null; then
  echo "FAIL verify-pm2-dump-secrets should reject leaks"
  exit 1
fi
pass "pm2 dump secret guard"

echo "ALL DEPLOY TESTS PASSED"