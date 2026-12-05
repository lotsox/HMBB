#!/usr/bin/env bash
# One-command launcher for the phone-free XP2P loopback relay.
#
# The relay runs inside the already-built arm64 bionic Python image, with the
# APK's libiot_video_demo.so mounted read-only.  Nothing is copied into the
# repository: the .so is either referenced from /tmp or extracted from the APK
# into /tmp/hmbb_xp2p_lib at runtime.
#
# The container uses host networking and the Python process is bound strictly to
# 127.0.0.1:19001.  All proxy variables are removed inside the container so XP2P
# talks to the P2P network/loopback directly.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

RELAY_HOST="${RELAY_HOST:-127.0.0.1}"
RELAY_PORT="${RELAY_PORT:-19001}"
RELAY_MODE="${RELAY_MODE:-native}"
RELAY_IMAGE="${RELAY_IMAGE:-hmbb-bionic-python:arm64}"
RELAY_IDLE_TIMEOUT="${RELAY_IDLE_TIMEOUT:-300}"
RELAY_START_TIMEOUT="${RELAY_START_TIMEOUT:-15}"
RELAY_COMMAND_TIMEOUT_US="${RELAY_COMMAND_TIMEOUT_US:-5000000}"
RELAY_LOG_LEVEL="${RELAY_LOG_LEVEL:-INFO}"
XP2P_NATIVE_LOGS="${XP2P_NATIVE_LOGS:-0}"

# ---------------------------------------------------------------------------
# 1. Hard loopback-only guard.
# ---------------------------------------------------------------------------
if [[ "$RELAY_HOST" != "127.0.0.1" ]]; then
    echo "start-relay: RELAY_HOST must be 127.0.0.1 (got: $RELAY_HOST)" >&2
    echo "start-relay: refusing to expose the XP2P ticket/command bridge off-host" >&2
    exit 2
fi
if [[ ! "$RELAY_PORT" =~ ^[0-9]+$ ]] || (( RELAY_PORT < 1 || RELAY_PORT > 65535 )); then
    echo "start-relay: invalid RELAY_PORT: $RELAY_PORT" >&2
    exit 2
fi
if [[ "$RELAY_MODE" != "native" && "$RELAY_MODE" != "mock" ]]; then
    echo "start-relay: RELAY_MODE must be native or mock" >&2
    exit 2
fi

command -v docker >/dev/null 2>&1 || {
    echo "start-relay: docker is required" >&2
    exit 3
}
docker image inspect "$RELAY_IMAGE" >/dev/null 2>&1 || {
    echo "start-relay: docker image '$RELAY_IMAGE' not found" >&2
    echo "start-relay: build it first or set RELAY_IMAGE" >&2
    exit 3
}

# ---------------------------------------------------------------------------
# 2. Locate or extract libiot_video_demo.so.
# ---------------------------------------------------------------------------
SO_PATH="${XP2P_SO_PATH:-}"
EXTRACT_DIR="${XP2P_EXTRACT_DIR:-/tmp/hmbb_xp2p_lib}"
CACHED_SO="$EXTRACT_DIR/libiot_video_demo.so"

apk_candidates=(
    "${APK_PATH:-}"
    "$REPO_ROOT/海马爸比.apk"
    "$REPO_ROOT/../海马爸比.apk"
    "$REPO_ROOT/../../海马爸比.apk"
    "/home/kali/code/hmbb/海马爸比.apk"
)

if [[ -n "$SO_PATH" ]]; then
    [[ -f "$SO_PATH" ]] || { echo "start-relay: XP2P_SO_PATH not found: $SO_PATH" >&2; exit 4; }
elif [[ -f "/tmp/hmbb_analysis/apk/lib/arm64-v8a/libiot_video_demo.so" ]]; then
    SO_PATH="/tmp/hmbb_analysis/apk/lib/arm64-v8a/libiot_video_demo.so"
elif [[ -f "$CACHED_SO" ]]; then
    SO_PATH="$CACHED_SO"
else
    APK_FOUND=""
    for candidate in "${apk_candidates[@]}"; do
        if [[ -n "$candidate" && -f "$candidate" ]]; then
            APK_FOUND="$candidate"
            break
        fi
    done
    [[ -n "$APK_FOUND" ]] || {
        echo "start-relay: libiot_video_demo.so not found and no APK to extract it from" >&2
        echo "start-relay: set XP2P_SO_PATH, APK_PATH, or place the .so in /tmp/hmbb_analysis/..." >&2
        exit 4
    }

    mkdir -p "$EXTRACT_DIR"
    tmp_so="$EXTRACT_DIR/.libiot_video_demo.so.$$"
    trap 'rm -f "$tmp_so"' EXIT
    echo "start-relay: extracting lib/arm64-v8a/libiot_video_demo.so from $APK_FOUND" >&2
    if command -v unzip >/dev/null 2>&1; then
        unzip -p "$APK_FOUND" "lib/arm64-v8a/libiot_video_demo.so" >"$tmp_so"
    else
        python3 - "$APK_FOUND" "$tmp_so" <<'PY'
import sys
import zipfile

apk, output = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk) as archive:
    data = archive.read("lib/arm64-v8a/libiot_video_demo.so")
with open(output, "wb") as handle:
    handle.write(data)
PY
    fi
    if [[ ! -s "$tmp_so" ]]; then
        echo "start-relay: extraction produced an empty file" >&2
        exit 4
    fi
    mv -f "$tmp_so" "$CACHED_SO"
    trap - EXIT
    SO_PATH="$CACHED_SO"
fi
SO_PATH="$(cd -- "$(dirname -- "$SO_PATH")" && pwd -P)/$(basename -- "$SO_PATH")"
[[ -r "$SO_PATH" ]] || { echo "start-relay: .so is not readable: $SO_PATH" >&2; exit 4; }

# ---------------------------------------------------------------------------
# 3. Launch the arm64 bionic container.
# ---------------------------------------------------------------------------
echo "start-relay: image=$RELAY_IMAGE mode=$RELAY_MODE" >&2
echo "start-relay: so=$SO_PATH" >&2
echo "start-relay: listening on http://127.0.0.1:$RELAY_PORT" >&2

name_args=()
if [[ -n "${RELAY_CONTAINER_NAME:-}" ]]; then
    name_args=(--name "$RELAY_CONTAINER_NAME")
fi

exec docker run --rm -i \
    "${name_args[@]}" \
    --platform linux/arm64 \
    --user 1000:1000 \
    --network host \
    --workdir /work \
    --tmpfs /work:rw,exec,mode=1777 \
    -e HOME=/work \
    -e TMPDIR=/work \
    -e RELAY_HOST="$RELAY_HOST" \
    -e RELAY_PORT="$RELAY_PORT" \
    -e RELAY_MODE="$RELAY_MODE" \
    -e RELAY_IDLE_TIMEOUT="$RELAY_IDLE_TIMEOUT" \
    -e RELAY_START_TIMEOUT="$RELAY_START_TIMEOUT" \
    -e RELAY_COMMAND_TIMEOUT_US="$RELAY_COMMAND_TIMEOUT_US" \
    -e RELAY_LOG_LEVEL="$RELAY_LOG_LEVEL" \
    -e RELAY_STUN_PATH="/work/stun.txt" \
    -e RELAY_STUN_PORT="20002" \
    -e XP2P_SO_PATH="/opt/xp2p/libiot_video_demo.so" \
    -e XP2P_NATIVE_LOGS="$XP2P_NATIVE_LOGS" \
    -v "$SCRIPT_DIR:/relay:ro" \
    -v "$SO_PATH:/opt/xp2p/libiot_video_demo.so:ro" \
    --entrypoint /data/data/com.termux/files/usr/bin/env \
    "$RELAY_IMAGE" \
    -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
    -u http_proxy -u https_proxy -u all_proxy \
    -u NO_PROXY -u no_proxy \
    /data/data/com.termux/files/usr/bin/python3 -B /relay/relay.py
