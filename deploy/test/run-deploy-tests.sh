#!/usr/bin/env bash
# Deployment orchestration tests (runs on Linux / GitHub Actions; use Git Bash on Windows).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ACTIVATE="$ROOT/deploy/activate-release.sh"
FAKE_BIN="$ROOT/deploy/test/fake-bin"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

export PM2_APP_NAME=attivro-backend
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
[[ -L "$ATTIVRO_ROOT/current" ]] || { echo "FAIL missing current"; exit 1; }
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
[[ "$(readlink -f "$ATTIVRO_ROOT/current")" == "$ATTIVRO_ROOT/releases/$SHA_PREV" ]] || { echo "FAIL rollback symlink"; exit 1; }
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
[[ "$(readlink -f "$ATTIVRO_ROOT/current")" == "$ATTIVRO_ROOT/releases/$SHA_E" ]] || { echo "FAIL current symlink"; exit 1; }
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

echo "ALL DEPLOY TESTS PASSED"