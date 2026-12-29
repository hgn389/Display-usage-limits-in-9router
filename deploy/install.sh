#!/bin/bash
# Install the automatic re-patch guard for the Codex addon of 9router.
#
#   sudo deploy/install.sh
#   sudo ROUTER_APP_DIR=/other/path/9router/app deploy/install.sh
#
# What it installs:
#   /usr/local/bin/9router-codex-patch.sh   re-applies the dashboard patch
#   /usr/local/bin/update-9router           one command: upgrade + patch + restart
#   9router-codex-patch.path                fires the patch check seconds after
#                                           the 9router npm package is replaced
#   9router-codex-patch.timer               30-minute fallback patch check
#
# The addon itself (dashboard patch + quota service on port 9092) must already be
# installed per INSTALL.txt / Readme.md. This only adds the self-healing layer.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "Run with sudo." >&2
    exit 1
fi

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
ADDON_DIR="$(cd "$SRC_DIR/.." && pwd)"
ROUTER_APP_DIR="${ROUTER_APP_DIR:-/usr/lib/node_modules/9router/app}"
PACKAGE_JSON="$(dirname "$ROUTER_APP_DIR")/package.json"

# Paths are substituted into both shell and systemd templates.
for dir in "$ADDON_DIR" "$ROUTER_APP_DIR"; do
    if [[ ! "$dir" =~ ^/[a-zA-Z0-9_./-]+$ ]]; then
        echo 'Use absolute installation paths without spaces or shell metacharacters.' >&2
        exit 1
    fi
done

if [ ! -d "$ADDON_DIR/.git" ] || [ ! -f "$ADDON_DIR/native-ui.mjs" ]; then
    echo "This script must run from the deploy/ folder of the addon repository clone." >&2
    exit 1
fi

fill() { # src dest mode
    sed -e "s|__ADDON_DIR__|$ADDON_DIR|g" \
        -e "s|__ROUTER_APP_DIR__|$ROUTER_APP_DIR|g" \
        -e "s|__PACKAGE_JSON__|$PACKAGE_JSON|g" \
        "$1" > "$2"
    chmod "$3" "$2"
}

fill "$SRC_DIR/9router-codex-patch.sh"   /usr/local/bin/9router-codex-patch.sh        755
fill "$SRC_DIR/update-9router"           /usr/local/bin/update-9router                755
fill "$SRC_DIR/9router-codex-patch.service" /etc/systemd/system/9router-codex-patch.service 644
fill "$SRC_DIR/9router-codex-patch.timer"   /etc/systemd/system/9router-codex-patch.timer   644
fill "$SRC_DIR/9router-codex-patch.path"    /etc/systemd/system/9router-codex-patch.path    644

systemctl daemon-reload
systemctl enable --now 9router-codex-patch.timer 9router-codex-patch.path

echo "Installed from: $ADDON_DIR"
echo "9router app:    $ROUTER_APP_DIR"
echo
echo "Units:  systemctl status 9router-codex-patch.timer 9router-codex-patch.path"
echo "Logs:   journalctl -u 9router-codex-patch.service"
echo
echo "Uninstall:"
echo "  sudo systemctl disable --now 9router-codex-patch.timer 9router-codex-patch.path"
echo "  sudo rm /etc/systemd/system/9router-codex-patch.{service,timer,path}"
echo "  sudo rm /usr/local/bin/9router-codex-patch.sh /usr/local/bin/update-9router"
echo "  sudo systemctl daemon-reload"
