#!/usr/bin/env bash
# Re-bind PM2 to /srv/attivro/current after manual recovery or env-only changes (no new artifact).
set -euo pipefail

RELEASE_ROOT="${ATTIVRO_ROOT:-/srv/attivro}"
CURRENT_LINK="$RELEASE_ROOT/current"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=pm2-lifecycle.sh
source "$SCRIPT_DIR/pm2-lifecycle.sh"

log() { echo "[sync-pm2-current] $*"; }
die() { echo "[sync-pm2-current] ERROR: $*" >&2; exit 1; }

[[ -e "$CURRENT_LINK" ]] || die "missing $CURRENT_LINK"
REL_DIR="$(cd "$CURRENT_LINK" && pwd -P)"
[[ -d "$REL_DIR" ]] || die "current release directory missing"
[[ -f "$REL_DIR/REVISION" ]] || die "REVISION missing in $REL_DIR"
SHA="$(tr -d '[:space:]' < "$REL_DIR/REVISION")"
[[ "$SHA" =~ ^[0-9a-f]{7,40}$ ]] || die "invalid REVISION in $REL_DIR/REVISION"

log "syncing PM2 to $SHA ($REL_DIR)"
pm2_apply_release "$SHA" "$REL_DIR"
pm2 save
verify_pm2_dump_no_secrets || die "PM2 dump contains forbidden secrets"
log "done — pm2 resurrect / reboot should use this release tree"