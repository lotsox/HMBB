#!/usr/bin/env bash
# Single-command launcher for both the local XP2P relay (127.0.0.1:19001) and the web gateway (127.0.0.1:19000).
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
RELAY_HOST="${RELAY_HOST:-127.0.0.1}"
RELAY_PORT="${RELAY_PORT:-19001}"
PORT="${PORT:-19000}"
RELAY_CONTAINER_NAME="${RELAY_CONTAINER_NAME:-hmbb-xp2p-relay}"

RELAY_PID=""
STARTED_RELAY=0

cleanup() {
  if (( STARTED_RELAY == 1 )); then
    docker rm -f "$RELAY_CONTAINER_NAME" >/dev/null 2>&1 || true
    if [[ -n "$RELAY_PID" ]] && kill -0 "$RELAY_PID" 2>/dev/null; then
      kill "$RELAY_PID" >/dev/null 2>&1 || true
      wait "$RELAY_PID" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT INT TERM

relay_healthy() {
  curl -fsS --max-time 1 "http://${RELAY_HOST}:${RELAY_PORT}/health" >/dev/null 2>&1
}

if relay_healthy; then
  echo "start.sh: XP2P relay already running on http://${RELAY_HOST}:${RELAY_PORT}"
else
  # Remove any stale stopped container with the same name before starting.
  docker rm -f "$RELAY_CONTAINER_NAME" >/dev/null 2>&1 || true
  echo "start.sh: starting XP2P relay on http://${RELAY_HOST}:${RELAY_PORT}..."
  RELAY_CONTAINER_NAME="$RELAY_CONTAINER_NAME" \
    RELAY_HOST="$RELAY_HOST" \
    RELAY_PORT="$RELAY_PORT" \
    "$REPO_ROOT/relay-xp2p/start-relay.sh" &
  RELAY_PID=$!
  STARTED_RELAY=1

  for _ in $(seq 1 40); do
    if relay_healthy; then
      break
    fi
    if ! kill -0 "$RELAY_PID" 2>/dev/null; then
      echo "start.sh: XP2P relay exited unexpectedly" >&2
      exit 1
    fi
    sleep 0.5
  done

  if ! relay_healthy; then
    echo "start.sh: timed out waiting for XP2P relay health check" >&2
    exit 1
  fi
  echo "start.sh: XP2P relay ready"
fi

if [[ ! -f "$REPO_ROOT/web/dist/index.html" ]]; then
  echo "start.sh: web/dist missing, building frontend..."
  (cd "$REPO_ROOT/web" && npm run build)
fi

echo "start.sh: starting gateway on http://127.0.0.1:${PORT}..."
cd "$REPO_ROOT/gateway"
PORT="$PORT" RELAY_ORIGIN="http://${RELAY_HOST}:${RELAY_PORT}" npm run dev
