#!/usr/bin/env bash
# Shared PM2 release wiring for Oracle (sourced by activate-release.sh and sync-pm2-current.sh).
set -euo pipefail

_PM2_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${RELEASE_ROOT:=${ATTIVRO_ROOT:-/srv/attivro}}"
: "${PM2_APP_NAME:=attivro-backend}"
# Verified Oracle production interpreter (override via ATTIVRO_NODE_BIN).
: "${ATTIVRO_NODE_BIN_DEFAULT:=/opt/node-v24.16.0-linux-x64/bin/node}"

pm2_log() { echo "[pm2-lifecycle] $*"; }
pm2_die() { echo "[pm2-lifecycle] ERROR: $*" >&2; exit 1; }

pm2_resolve_path() {
  local target="$1"
  if [[ -d "$target" ]]; then
    (cd "$target" && pwd -P)
    return 0
  fi
  if [[ -f "$target" ]]; then
    local parent base
    parent="$(dirname "$target")"
    base="$(basename "$target")"
    printf '%s/%s\n' "$(cd "$parent" && pwd -P)" "$base"
    return 0
  fi
  printf '%s\n' "$target"
}

pm2_cd_release_root() {
  cd "$RELEASE_ROOT" 2>/dev/null || cd / 2>/dev/null || true
}

resolve_node_bin() {
  if [[ -n "${ATTIVRO_NODE_BIN:-}" && -x "$ATTIVRO_NODE_BIN" ]]; then
    export ATTIVRO_NODE_BIN
    return 0
  fi
  if [[ -x "$ATTIVRO_NODE_BIN_DEFAULT" ]]; then
    export ATTIVRO_NODE_BIN="$ATTIVRO_NODE_BIN_DEFAULT"
    return 0
  fi
  local candidate=""
  candidate="$(command -v node 2>/dev/null || true)"
  [[ -n "$candidate" && -x "$candidate" ]] || {
    pm2_log "node interpreter not found (set ATTIVRO_NODE_BIN or install $ATTIVRO_NODE_BIN_DEFAULT)"
    return 1
  }
  export ATTIVRO_NODE_BIN="$candidate"
  return 0
}

read_release_revision_file() {
  local rel_dir="$1"
  [[ -f "$rel_dir/REVISION" ]] || return 1
  tr -d '[:space:]' < "$rel_dir/REVISION"
}

verify_pm2_dump_no_secrets() {
  local checker="$_PM2_LIB_DIR/verify-pm2-dump-secrets.mjs"
  [[ -f "$checker" ]] || return 0
  resolve_node_bin || return 1
  PM2_DUMP="${PM2_DUMP:-${HOME}/.pm2/dump.pm2}" "$ATTIVRO_NODE_BIN" "$checker"
}

# PM2 reload does not update pm_cwd / pm_exec_path; delete+start from the release tree instead.
pm2_apply_release() {
  local sha="$1"
  local rel_dir="$2"
  local abs_dir
  abs_dir="$(pm2_resolve_path "$rel_dir")"
  [[ -f "$abs_dir/dist/index.js" ]] || { pm2_log "missing $abs_dir/dist/index.js"; return 1; }
  [[ -f "$abs_dir/ecosystem.config.cjs" ]] || { pm2_log "missing $abs_dir/ecosystem.config.cjs"; return 1; }

  resolve_node_bin || return 1
  local file_rev
  file_rev="$(read_release_revision_file "$abs_dir")" || {
    pm2_log "missing REVISION in $abs_dir"
    return 1
  }
  [[ "$file_rev" == "$sha" ]] || {
    pm2_log "REVISION file ($file_rev) does not match release sha ($sha)"
    return 1
  }
  export DEPLOY_REVISION="$file_rev"

  cd "$abs_dir"
  export PM2_FAKE_CWD="$abs_dir"
  if pm2 describe "$PM2_APP_NAME" >/dev/null 2>&1; then
    pm2 delete "$PM2_APP_NAME" || { pm2_log "pm2 delete failed"; return 1; }
  fi
  pm2 start ecosystem.config.cjs --only "$PM2_APP_NAME" || { pm2_log "pm2 start failed"; return 1; }
  unset PM2_FAKE_CWD
  pm2_cd_release_root
  verify_pm2_matches_release "$abs_dir" "$sha" || return 1
  return 0
}

verify_pm2_matches_release() {
  local expected_dir="$1"
  local expected_sha="$2"
  resolve_node_bin || return 1

  if ! pm2 describe "$PM2_APP_NAME" >/dev/null 2>&1; then
    pm2_log "PM2 app $PM2_APP_NAME is not running"
    return 1
  fi

  local jlist actual_cwd actual_exec actual_rev
  jlist="$(pm2 jlist 2>/dev/null || echo '[]')"
  local parser="$_PM2_LIB_DIR/parse-pm2-jlist.mjs"
  [[ -f "$parser" ]] || parser="$_PM2_LIB_DIR/test/parse-pm2-jlist.mjs"
  [[ -f "$parser" ]] || { pm2_log "missing parse-pm2-jlist.mjs"; return 1; }
  local parsed
  parsed="$(printf '%s' "$jlist" | PM2_APP_NAME="$PM2_APP_NAME" "$ATTIVRO_NODE_BIN" "$parser" 2>/dev/null)" || {
    pm2_log "could not parse PM2 process list"
    return 1
  }
  [[ -n "$parsed" ]] || { pm2_log "empty PM2 process list parse"; return 1; }
  IFS=$'\t' read -r actual_cwd actual_exec actual_rev <<< "$parsed"

  local expected_exec="${expected_dir%/}/dist/index.js"
  local norm_cwd norm_expected_cwd norm_exec norm_expected_exec
  norm_cwd="$(pm2_resolve_path "$actual_cwd")"
  norm_expected_cwd="$(pm2_resolve_path "$expected_dir")"
  norm_exec="$(pm2_resolve_path "$actual_exec")"
  norm_expected_exec="$(pm2_resolve_path "$expected_exec")"
  [[ "$norm_cwd" == "$norm_expected_cwd" ]] || {
    pm2_log "PM2 cwd mismatch (pm2=$norm_cwd expected=$norm_expected_cwd)"
    return 1
  }
  [[ "$norm_exec" == "$norm_expected_exec" ]] || {
    pm2_log "PM2 script mismatch (pm2=$norm_exec expected=$norm_expected_exec)"
    return 1
  }
  local file_rev=""
  file_rev="$(read_release_revision_file "$expected_dir")" || {
    pm2_log "REVISION file missing under $expected_dir"
    return 1
  }
  [[ -n "$expected_sha" && "$file_rev" == "$expected_sha" ]] || {
    pm2_log "REVISION file ($file_rev) does not match expected sha ($expected_sha)"
    return 1
  }
  [[ -n "$actual_rev" ]] || {
    pm2_log "DEPLOY_REVISION missing in PM2 metadata (expected $file_rev)"
    return 1
  }
  [[ "$actual_rev" == "$file_rev" ]] || {
    pm2_log "PM2 DEPLOY_REVISION ($actual_rev) does not match REVISION file ($file_rev)"
    return 1
  }
  pm2_log "verified PM2 cwd=$actual_cwd revision=$actual_rev"
  return 0
}