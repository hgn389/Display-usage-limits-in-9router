#!/bin/bash
# Re-apply the Codex addon UI patch to the installed 9router package.
# Installed by deploy/install.sh, which fills in __ADDON_DIR__ and __ROUTER_APP_DIR__.
set -euo pipefail

ADDON_DIR="__ADDON_DIR__"
ROUTER_APP_DIR="__ROUTER_APP_DIR__"
WORK_DIR="$ADDON_DIR/.native-ui"
MARKER=";/* 9router-codex-quota-only:v1 */"

# Serialize concurrent runs (path unit, timer and update-9router can overlap).
exec 9>/run/lock/9router-codex-patch.lock
flock -x 9

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

find_target() {
    local dir="$ROUTER_APP_DIR/.next-cli-build/static/chunks/app/(dashboard)/dashboard/providers/[id]"
    if [[ ! -d "$dir" ]]; then
        log "ERROR: 9router build directory not found: $dir"
        return 1
    fi
    local file
    file=$(ls "$dir"/page-*.js 2>/dev/null | head -1)
    if [[ -z "$file" ]]; then
        log "ERROR: No page-*.js found in $dir"
        return 1
    fi
    echo "$file"
}

main() {
    log "Checking Codex addon patch status..."

    local target
    target=$(find_target) || exit 1

    if grep -Fq "$MARKER" "$target" 2>/dev/null; then
        log "Patch marker found. Checking if update needed..."
        cd "$ADDON_DIR"
        if node native-ui.mjs update "$ROUTER_APP_DIR" 2>&1 | grep -q "updated"; then
            log "Patch updated successfully"
        else
            log "Patch already current"
        fi
    else
        log "Patch marker NOT found. Re-applying patch..."
        cd "$ADDON_DIR"
        # The installed package was replaced (upgrade): drop the stale backup
        # and prepare a fresh one against the new package.
        if [[ -d "$WORK_DIR" ]]; then
            log "Removing stale .native-ui backup..."
            rm -rf "$WORK_DIR"
        fi
        if node native-ui.mjs prepare "$ROUTER_APP_DIR" 2>&1; then
            log "Prepare successful"
        else
            log "Prepare failed - the new 9router version may have changed the page structure. Update the addon (Check Update in the dashboard) before retrying."
            exit 1
        fi
        if node native-ui.mjs apply "$ROUTER_APP_DIR" 2>&1 | grep -q "updated"; then
            log "Patch applied successfully"
        else
            log "Apply completed"
        fi
    fi
}

main "$@"
