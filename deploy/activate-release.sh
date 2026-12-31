#!/usr/bin/env bash
# Atomic Attivro backend release activation (Oracle VM).
# Called over SSH from GitHub Actions with: SHA, artifact paths, checksum.
set -euo pipefail

RELEASE_ROOT="${ATTIVRO_ROOT:-/srv/attivro}"
RELEASES_DIR="$RELEASE_ROOT/releases"
CURRENT_LINK="$RELEASE_ROOT/current"
DEPLOY_DIR="$RELEASE_ROOT/deploy"
LOCK_FILE="$DEPLOY_DIR/deploy.lock"
SHARED_DIR="$RELEASE_ROOT/shared"
PM2_APP_NAME="${PM2_APP_NAME:-attivro-backend}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:4000/health/ready}"
READY_ATTEMPTS="${READY_ATTEMPTS:-30}"
READY_SLEEP_SEC="${READY_SLEEP_SEC:-2}"
KEEP_RELEASES="${KEEP_RELEASES:-2}"

usage() {
  echo "Usage: $0 <git-sha> <artifact.tar.gz> <artifact.sha256>" >&2
  exit 2
}

log() { echo "[activate-release] $*"; }
die() { echo "[activate-release] ERROR: $*" >&2; exit 1; }

[[ $# -eq 3 ]] || usage
NEW_SHA="$1"
ARTIFACT="$2"
CHECKSUM_FILE="$3"

[[ "$NEW_SHA" =~ ^[0-9a-f]{7,40}$ ]] || die "invalid git sha: $NEW_SHA"
[[ -f "$ARTIFACT" ]] || die "artifact not found: $ARTIFACT"
[[ -f "$CHECKSUM_FILE" ]] || die "checksum file not found: $CHECKSUM_FILE"

mkdir -p "$RELEASES_DIR" "$DEPLOY_DIR" "$SHARED_DIR"

if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    die "another deployment is in progress (lock: $LOCK_FILE)"
  fi
else
  LOCK_DIR="${LOCK_FILE}.dir"
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    die "another deployment is in progress (lock: $LOCK_DIR)"
  fi
  trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT
fi

EXPECTED_HASH="$(awk '{print $1}' "$CHECKSUM_FILE" | head -n1)"
ACTUAL_HASH="$(sha256sum "$ARTIFACT" | awk '{print $1}')"
[[ "$EXPECTED_HASH" == "$ACTUAL_HASH" ]] || die "SHA-256 mismatch (expected $EXPECTED_HASH, got $ACTUAL_HASH)"

PREVIOUS_SHA=""
if [[ -L "$CURRENT_LINK" ]]; then
  PREVIOUS_SHA="$(basename "$(readlink -f "$CURRENT_LINK")")"
fi

STATE_FILE="$DEPLOY_DIR/.last-successful-sha"
record_success() {
  printf '%s\n' "$NEW_SHA" > "$STATE_FILE"
}

prune_releases() {
  local current=""
  [[ -L "$CURRENT_LINK" ]] && current="$(basename "$(readlink -f "$CURRENT_LINK")")"
  mapfile -t dirs < <(ls -1dt "$RELEASES_DIR"/*/ 2>/dev/null || true)
  declare -A keep=()
  local count=0
  for d in "${dirs[@]}"; do
    keep["$d"]=1
    count=$((count + 1))
    [[ $count -ge $KEEP_RELEASES ]] && break
  done
  if [[ -n "$current" && -d "$RELEASES_DIR/$current" ]]; then
    keep["$RELEASES_DIR/$current/"]=1
  fi
  for d in "${dirs[@]}"; do
    [[ ${keep[$d]+yes} ]] && continue
    log "pruning old release $(basename "$d")"
    rm -rf "$d"
  done
}

wait_ready() {
  local sha="$1"
  local attempt
  for ((attempt = 1; attempt <= READY_ATTEMPTS; attempt++)); do
    if curl -sf --max-time 5 "${HEALTH_URL}?revision=${sha}" >/dev/null; then
      log "readiness ok (attempt $attempt)"
      return 0
    fi
    log "readiness pending (attempt $attempt/$READY_ATTEMPTS)"
    sleep "$READY_SLEEP_SEC"
  done
  return 1
}

pm2_reload() {
  local sha="$1"
  local rel_dir="$2"
  export DEPLOY_REVISION="$sha"
  cd "$rel_dir"
  if pm2 describe "$PM2_APP_NAME" >/dev/null 2>&1; then
    pm2 reload ecosystem.config.cjs --only "$PM2_APP_NAME"
  else
    pm2 start ecosystem.config.cjs --only "$PM2_APP_NAME"
  fi
}

rollback_to() {
  local sha="$1"
  [[ -n "$sha" && -d "$RELEASES_DIR/$sha" ]] || return 1
  log "rolling back to $sha"
  ln -sfn "$RELEASES_DIR/$sha" "$CURRENT_LINK"
  pm2_reload "$sha" "$RELEASES_DIR/$sha"
  wait_ready "$sha"
}

NEW_DIR="$RELEASES_DIR/$NEW_SHA"
if [[ -d "$NEW_DIR" && -f "$NEW_DIR/dist/index.js" ]]; then
  log "release directory already present for $NEW_SHA — reusing tree"
else
  rm -rf "$NEW_DIR"
  mkdir -p "$NEW_DIR"
  tar -xzf "$ARTIFACT" -C "$NEW_DIR"
fi

[[ -f "$NEW_DIR/dist/index.js" ]] || die "dist/index.js missing in release"
[[ -f "$NEW_DIR/ecosystem.config.cjs" ]] || die "ecosystem.config.cjs missing in release"
printf '%s\n' "$NEW_SHA" > "$NEW_DIR/REVISION"

if [[ "$PREVIOUS_SHA" == "$NEW_SHA" ]]; then
  log "re-deploying same SHA ($NEW_SHA)"
fi

ln -sfn "$NEW_DIR" "$CURRENT_LINK"

if ! pm2_reload "$NEW_SHA" "$NEW_DIR"; then
  log "pm2 reload failed for $NEW_SHA"
  if [[ -n "$PREVIOUS_SHA" && "$PREVIOUS_SHA" != "$NEW_SHA" ]]; then
    if rollback_to "$PREVIOUS_SHA"; then
      pm2 save
      die "activation failed; rolled back to $PREVIOUS_SHA and verified readiness"
    fi
  fi
  rm -rf "$NEW_DIR"
  [[ -z "$PREVIOUS_SHA" ]] && rm -f "$CURRENT_LINK"
  die "activation failed; no verified rollback target"
fi

if ! wait_ready "$NEW_SHA"; then
  log "readiness failed for $NEW_SHA"
  if [[ -n "$PREVIOUS_SHA" && "$PREVIOUS_SHA" != "$NEW_SHA" ]]; then
    if rollback_to "$PREVIOUS_SHA"; then
      rm -rf "$NEW_DIR"
      prune_releases
      pm2 save
      die "readiness failed; rolled back to $PREVIOUS_SHA"
    fi
  fi
  rm -rf "$NEW_DIR"
  [[ -z "$PREVIOUS_SHA" ]] && rm -f "$CURRENT_LINK"
  if pm2 describe "$PM2_APP_NAME" >/dev/null 2>&1; then
    pm2 delete "$PM2_APP_NAME" || true
  fi
  die "first deployment failed readiness; cleaned up"
fi

record_success
prune_releases
pm2 save
log "successfully activated $NEW_SHA"