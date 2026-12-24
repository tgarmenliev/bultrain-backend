#!/usr/bin/env bash
#
# gtfs-refresh.sh — one full GTFS static refresh.
#
# Downloads the latest NAP feed, loads the raw tables, rebuilds the crosswalk,
# fixes station coordinates, and materialises the date-based serving tables.
# Every step writes inside a transaction, so the live server (readonly, WAL)
# keeps serving the previous data until each step commits — no downtime.
#
# Used both for the initial population and by the daily systemd timer.
#
# However it ends, the result is recorded (services/gtfs/refreshStatus.js); the
# server's self-check reads it and emails when a refresh has failed.
#
# Usage:  scripts/gtfs-refresh.sh
#
set -euo pipefail
cd "$(dirname "$0")/.."

DB="${BULTRAIN_DB:-$PWD/bultrain.sqlite}"
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

STEP="start"
ERR="$(mktemp)"

finish() {
    local code=$?
    # Recording must never change how the refresh itself ended.
    if [ "$code" -eq 0 ]; then
        node services/gtfs/refreshStatus.js ok || true
    else
        log "GTFS refresh FAILED at: $STEP"
        node services/gtfs/refreshStatus.js failed "$STEP" "$ERR" || true
    fi
    rm -f "$ERR"
    exit "$code"
}
trap finish EXIT
exec 3>&1

# step <name> <command…> — runs it, keeping its stderr for the failure email
# (and still printing it, so the journal has everything).
step() {
    STEP="$1"; shift
    log "$STEP" >&3      # some steps have their own stdout silenced
    local code=0
    "$@" 2>"$ERR" || code=$?
    cat "$ERR" >&2
    return "$code"
}

log "GTFS refresh starting (db=$DB)"

step "1/5 migrate"                node database/migrate.js "$DB"
step "2/5 download + import feed" node services/gtfs/import-raw.js "$DB"
step "3/5 crosswalk"              node services/gtfs/build-crosswalk.js "$DB" >/dev/null
step "3/5 reconcile coordinates"  node services/gtfs/reconcile-coords.js "$DB" --apply >/dev/null
step "4/5 crosswalk (rebuild)"    node services/gtfs/build-crosswalk.js "$DB" >/dev/null
step "5/5 materialize"            node services/gtfs/materialize.js "$DB"

log "GTFS refresh done"
