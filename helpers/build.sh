#!/usr/bin/env sh
# Build the Android helpers used by the termux-notify TUI plugin.
#
# Android 14+ refuses to load writable dex files, so the jars are installed
# read-only. Override OUT_DIR to build somewhere other than the default.
set -eu

SRC_DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
HOME_DIR=${HOME:-/data/data/com.termux/files/home}
OUT_DIR=${OUT_DIR:-$HOME_DIR/.local/share/opencode/bin}

command -v javac >/dev/null 2>&1 || {
    echo "build.sh: javac not found; install a JDK in Termux first" >&2
    exit 1
}
command -v d8 >/dev/null 2>&1 || {
    echo "build.sh: d8 not found; install Android build tools first" >&2
    exit 1
}

mkdir -p "$OUT_DIR"
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT
mkdir -p "$TMP_DIR/classes"

javac -source 8 -target 8 -Xlint:-options -d "$TMP_DIR/classes" \
    "$SRC_DIR/FocusState.java" \
    "$SRC_DIR/TermuxNotify.java"

build_jar() {
    class="$1"
    out="$2"
    mkdir -p "$TMP_DIR/dex-$class"
    set -- "$TMP_DIR/classes/$class.class"
    for f in "$TMP_DIR/classes/$class"\$*.class; do
        [ -e "$f" ] && set -- "$@" "$f"
    done
    d8 --min-api 21 --output "$TMP_DIR/dex-$class" "$@"
    rm -f "$out"
    python3 - "$TMP_DIR/dex-$class/classes.dex" "$out" <<'PY'
import sys
import zipfile

with zipfile.ZipFile(sys.argv[2], "w", zipfile.ZIP_DEFLATED) as archive:
    archive.write(sys.argv[1], "classes.dex")
PY
    chmod 444 "$out"
}

build_jar FocusState "$OUT_DIR/focus-state.jar"
build_jar TermuxNotify "$OUT_DIR/termux-notify.jar"
echo "built $OUT_DIR/focus-state.jar and $OUT_DIR/termux-notify.jar"
