#!/usr/bin/env sh
# Build and install the Termux notification helpers, and make sure the plugin
# is visible to OpenCode.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
HOME_DIR=${HOME:-/data/data/com.termux/files/home}
CONFIG_DIR=${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME_DIR/.config}/opencode}
PLUGIN_DIR=${OPENCODE_PLUGIN_DIR:-$CONFIG_DIR/plugins/termux-notify}
DATA_DIR=${OPENCODE_TERMUX_NOTIFY_DATA:-$HOME_DIR/.local/share/opencode}

OUT_DIR="$DATA_DIR/bin" "$ROOT/helpers/build.sh"

if [ "$(readlink -f "$ROOT")" != "$(readlink -f "$PLUGIN_DIR" 2>/dev/null || true)" ]; then
    if [ -e "$PLUGIN_DIR" ]; then
        echo "Plugin directory already exists: $PLUGIN_DIR" >&2
        echo "Move it aside, or clone this repository there and re-run install.sh." >&2
        exit 1
    fi
    mkdir -p "$(dirname "$PLUGIN_DIR")"
    ln -s "$ROOT" "$PLUGIN_DIR"
    echo "linked $PLUGIN_DIR -> $ROOT"
fi

mkdir -p "$DATA_DIR"
echo
echo "Helpers installed in $DATA_DIR/bin"
echo "Add this to $CONFIG_DIR/cli.json under \"plugins\":"
echo
echo '  "-opencode.notifications",'
echo '  "./plugins/termux-notify"'
echo
echo "Then restart the OpenCode TUI."
