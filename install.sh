#!/usr/bin/env sh
# Install the Termux notification helpers, and make sure the plugin is visible
# to OpenCode.
#
# By default the helper jars are downloaded from the GitHub Release matching
# this checkout's version and verified against its SHA256SUMS file. Pass
# --local-build, or set OPENCODE_TERMUX_NOTIFY_LOCAL_BUILD=1, to compile them
# from source instead.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
HOME_DIR=${HOME:-/data/data/com.termux/files/home}
CONFIG_DIR=${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME_DIR/.config}/opencode}
PLUGIN_DIR=${OPENCODE_PLUGIN_DIR:-$CONFIG_DIR/plugins/termux-notify}
DATA_DIR=${OPENCODE_TERMUX_NOTIFY_DATA:-$HOME_DIR/.local/share/opencode}
OUT_DIR="$DATA_DIR/bin"
LOCAL_BUILD=${OPENCODE_TERMUX_NOTIFY_LOCAL_BUILD:-0}
RELEASE_REPO="AmjadHD/opencode-termux-notify"

usage() {
    cat <<'EOF'
Usage: ./install.sh [--local-build]

Downloads the verified helper jars for this version from GitHub Releases.
Pass --local-build (or set OPENCODE_TERMUX_NOTIFY_LOCAL_BUILD=1) to build
them locally with javac, d8, and python3 instead.
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --local-build)
            LOCAL_BUILD=1
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "install.sh: unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
    shift
done

if [ ! -f "$ROOT/package.json" ]; then
    echo "install.sh: package.json not found in $ROOT" >&2
    exit 1
fi

VERSION=$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -n 1)
VERSION=${VERSION#v}
if [ -z "$VERSION" ]; then
    echo "install.sh: could not read the version from $ROOT/package.json" >&2
    exit 1
fi
TAG="v$VERSION"

TMP_DIR=$(mktemp -d)
JAR_TMP=
cleanup() {
    if [ -n "$JAR_TMP" ]; then
        rm -f "$JAR_TMP"
    fi
    rm -rf "$TMP_DIR"
}
trap cleanup EXIT HUP INT TERM

install_jar() {
    jar_src=$1
    jar_dest=$2
    JAR_TMP="$jar_dest.tmp.$$"
    cp "$jar_src" "$JAR_TMP"
    chmod 0444 "$JAR_TMP"
    mv -f "$JAR_TMP" "$jar_dest"
    JAR_TMP=
}

download_release() {
    if ! command -v curl >/dev/null 2>&1; then
        echo "curl not found; cannot download the release helper jars." >&2
        return 1
    fi
    if ! command -v sha256sum >/dev/null 2>&1; then
        echo "sha256sum not found; cannot verify the release helper jars." >&2
        return 1
    fi

    release_dir="$TMP_DIR/release"
    release_url="https://github.com/$RELEASE_REPO/releases/download/$TAG"
    mkdir -p "$release_dir"
    echo "Downloading helper jars for $TAG from GitHub Releases..."
    for file in termux-notify.jar focus-state.jar SHA256SUMS; do
        if ! curl --proto '=https' --proto-redir '=https' --tlsv1.2 \
            -fsSL --retry 3 --connect-timeout 15 \
            -o "$release_dir/$file" "$release_url/$file"; then
            echo "Could not download $release_url/$file" >&2
            return 1
        fi
    done

    if ! (
        cd "$release_dir" || exit 1
        if ! awk '
            $2 == "focus-state.jar" { focus = 1 }
            $2 == "termux-notify.jar" { notify = 1 }
            END { exit(focus && notify ? 0 : 1) }
        ' SHA256SUMS; then
            echo "SHA256SUMS does not list both helper jars." >&2
            exit 1
        fi
        sha256sum -c SHA256SUMS
    ); then
        echo "Release checksum verification failed for $TAG." >&2
        return 1
    fi

    mkdir -p "$OUT_DIR"
    install_jar "$release_dir/focus-state.jar" "$OUT_DIR/focus-state.jar"
    install_jar "$release_dir/termux-notify.jar" "$OUT_DIR/termux-notify.jar"
    echo "Installed verified release helper jars for $TAG in $OUT_DIR"
}

build_local() {
    echo "Building helper jars locally..."
    OUT_DIR="$OUT_DIR" "$ROOT/helpers/build.sh"
}

if [ "$LOCAL_BUILD" = 1 ]; then
    build_local
elif ! download_release; then
    echo "Falling back to a local build (requires javac, d8, and python3)." >&2
    build_local
fi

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
echo "Helpers installed in $OUT_DIR"
echo "Add this to $CONFIG_DIR/cli.json under \"plugins\":"
echo
echo '  "-opencode.notifications",'
echo '  "./plugins/termux-notify"'
echo
echo "Then restart the OpenCode TUI."
