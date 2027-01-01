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
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=pm2-lifecycle.sh
source "$SCRIPT_DIR/pm2-lifecycle.sh"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:4000/health/ready}"
READY_ATTEMPTS="${READY_ATTEMPTS:-30}"
READY_SLEEP_SEC="${READY_SLEEP_SEC:-2}"
usage() {
  echo "Usage: $0 <git-sha> <artifact.tar.gz> <artifact.sha256>" >&2
  exit 2
}

log() { echo "[activate-release] $*"; }
die() { echo "[activate-release] ERROR: $*" >&2; exit 1; }

cd_release_root() {
  cd "$RELEASE_ROOT" 2>/dev/null || cd / 2>/dev/null || true
}

release_dir_path() {
  local name="$1"
  echo "${RELEASES_DIR%/}/$(basename "$name")"
}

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
if [[ -e "$CURRENT_LINK" ]]; then
  PREVIOUS_SHA="$(basename "$(cd "$CURRENT_LINK" && pwd -P)")"
fi

STATE_FILE="$DEPLOY_DIR/.last-successful-sha"
PRIOR_STATE_FILE="$DEPLOY_DIR/.prior-successful-sha"
record_success() {
  local last=""
  if [[ -f "$STATE_FILE" ]]; then
    read -r last < "$STATE_FILE" || true
  fi
  if [[ -n "$last" && "$last" != "$NEW_SHA" ]]; then
    printf '%s\n' "$last" > "$PRIOR_STATE_FILE"
  fi
  printf '%s\n' "$NEW_SHA" > "$STATE_FILE"
}

prune_releases() {
  # Never delete while cwd is inside a release tree (pm2_apply_release cds into the release).
  cd_release_root

  local current_sha=""
  local current_dir=""
  if [[ -e "$CURRENT_LINK" ]]; then
    current_dir="$(cd "$CURRENT_LINK" && pwd -P)"
    current_sha="$(basename "$current_dir")"
  fi
  if [[ -z "$current_sha" ]]; then
    log "skip prune — current release symlink not resolved"
    return 0
  fi
  if [[ -n "$current_dir" && -d "$current_dir" ]]; then
    if pm2 describe "$PM2_APP_NAME" >/dev/null 2>&1; then
      verify_pm2_matches_release "$current_dir" "$current_sha" || die "PM2 metadata stale — refusing to prune releases"
    fi
  fi

  local rollback_sha=""
  if [[ -n "$PREVIOUS_SHA" && "$PREVIOUS_SHA" != "$current_sha" && -d "$(release_dir_path "$PREVIOUS_SHA")" ]]; then
    rollback_sha="$PREVIOUS_SHA"
  elif [[ -f "$PRIOR_STATE_FILE" ]]; then
    read -r rollback_sha < "$PRIOR_STATE_FILE" || rollback_sha=""
    if [[ "$rollback_sha" == "$current_sha" || ! -d "$(release_dir_path "$rollback_sha")" ]]; then
      rollback_sha=""
    fi
  fi

  declare -A keep=()
  _mark_keep() {
    local name="$1"
    [[ -z "$name" ]] && return
    local path
    path="$(release_dir_path "$name")"
    [[ -d "$path" ]] || return
    keep["$path"]=1
  }
  _mark_keep "$current_sha"
  _mark_keep "$rollback_sha"

  shopt -s nullglob
  for d in "$RELEASES_DIR"/*; do
    [[ -d "$d" ]] || continue
    [[ ${keep["$d"]+yes} ]] && continue
    log "pruning old release $(basename "$d")"
    cd_release_root
    rm -rf "$d"
  done
  shopt -u nullglob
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

rollback_to() {
  local sha="$1"
  local rel="$RELEASES_DIR/$sha"
  [[ -n "$sha" && -d "$rel" ]] || return 1
  log "rolling back to $sha"
  if [[ -e "$CURRENT_LINK" && ! -L "$CURRENT_LINK" ]]; then
    log "rollback aborted — $CURRENT_LINK is not a symlink"
    return 1
  fi
  ln -sfn "$rel" "$CURRENT_LINK"
  local current_resolved new_resolved
  current_resolved="$(cd "$CURRENT_LINK" && pwd -P)"
  new_resolved="$(cd "$rel" && pwd -P)"
  [[ "$current_resolved" == "$new_resolved" ]] || {
    log "rollback symlink failed (expected $new_resolved, got $current_resolved)"
    return 1
  }
  pm2_apply_release "$sha" "$rel" || return 1
  wait_ready "$sha" || return 1
  verify_pm2_matches_release "$rel" "$sha" || return 1
  pm2 save || return 1
  verify_pm2_dump_no_secrets || return 1
}

NEW_DIR="$RELEASES_DIR/$NEW_SHA"
if [[ -d "$NEW_DIR" && -f "$NEW_DIR/dist/index.js" ]]; then
  log "release directory already present for $NEW_SHA — reusing tree"
else
  cd_release_root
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

if [[ -e "$CURRENT_LINK" && ! -L "$CURRENT_LINK" ]]; then
  die "$CURRENT_LINK exists and is not a symlink — fix manually (rm -rf only if safe)"
fi
ln -sfn "$NEW_DIR" "$CURRENT_LINK"
current_resolved="$(cd "$CURRENT_LINK" && pwd -P)"
new_resolved="$(cd "$NEW_DIR" && pwd -P)"
[[ "$current_resolved" == "$new_resolved" ]] || die "failed to update $CURRENT_LINK (expected $new_resolved, got $current_resolved)"

if ! pm2_apply_release "$NEW_SHA" "$NEW_DIR"; then
  log "pm2 apply failed for $NEW_SHA"
  if [[ -n "$PREVIOUS_SHA" && "$PREVIOUS_SHA" != "$NEW_SHA" ]]; then
    if rollback_to "$PREVIOUS_SHA"; then
      pm2 save
      die "activation failed; rolled back to $PREVIOUS_SHA and verified readiness"
    fi
  fi
  cd_release_root
  rm -rf "$NEW_DIR"
  [[ -z "$PREVIOUS_SHA" ]] && rm -f "$CURRENT_LINK"
  die "activation failed; no verified rollback target"
fi

if ! wait_ready "$NEW_SHA"; then
  log "readiness failed for $NEW_SHA"
  if [[ -n "$PREVIOUS_SHA" && "$PREVIOUS_SHA" != "$NEW_SHA" ]]; then
    if rollback_to "$PREVIOUS_SHA"; then
      cd_release_root
      rm -rf "$NEW_DIR"
      prune_releases
      pm2 save
      die "readiness failed; rolled back to $PREVIOUS_SHA"
    fi
  fi
  cd_release_root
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
verify_pm2_dump_no_secrets || die "PM2 dump contains forbidden secrets"
log "successfully activated $NEW_SHA"