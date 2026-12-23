#!/usr/bin/env bash
# update-server.sh — clubhouse self-update (Erin 2026-12-23).
# git pull --ff-only, syntax-check, restart the user service, health-check.
# Runs OUTSIDE the server (systemd-run transient unit) so restarting
# agent-server cannot kill the updater halfway. Any failure before the
# restart leaves the old server running; verdict is always the last line.
set -u
DIR="${AGENT_SERVER_DIR:-$(cd "$(dirname "$0")" && pwd)}"
SERVICE="${AGENT_SERVER_SERVICE:-agent-server}"
PORT="${AGENT_SERVER_PORT:-8766}"
LOG="$DIR/.server-update.log"
STATUS="$DIR/.server-update.json"
LOCK="$DIR/.server-update.lock"
cd "$DIR" || { echo "COMPLETELY FAILED!!! cannot cd $DIR"; exit 1; }
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "COMPLETELY FAILED!!! an update is already running"
  exit 1
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT
status() { # state detail
  printf '{"state":"%s","detail":"%s","at":"%s","head":"%s"}\n' \
    "$1" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "$(git rev-parse --short HEAD 2>/dev/null || echo unknown)" > "$STATUS.tmp" \
    && mv "$STATUS.tmp" "$STATUS"
}
exec >>"$LOG" 2>&1
echo "=== server update $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
status running "pulling"
fail() { status failed "$1"; echo "COMPLETELY FAILED!!! $1"; exit 1; }
echo "+ git pull --ff-only"
git pull --ff-only || fail "git pull refused (dirty/diverged?) — old server still running"
echo "+ node --check server.js ui.js"
node --check server.js && node --check ui.js || fail "syntax check failed — old server still running"
chmod +x update-server.sh erin-menu/erin.sh 2>/dev/null || true
if [ "${AGENT_SERVER_UPDATE_SKIP_RESTART:-}" = "1" ]; then
  status done "pulled, restart skipped (test)"
  echo "COMPLETED SUCCESS!!! pulled (restart skipped)"
  exit 0
fi
status running "restarting"
echo "+ systemctl --user restart $SERVICE"
systemctl --user restart "$SERVICE" || fail "restart failed"
for i in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    status done "updated and healthy"
    echo "COMPLETED SUCCESS!!! updated, restarted, health ok"
    exit 0
  fi
  sleep 1
done
fail "restarted but health check did not answer on port $PORT"
