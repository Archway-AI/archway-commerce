#!/usr/bin/env bash
# Dev and e2e harness for the INV lane (this Mac): engine on 4784 under `node --watch`, Next dev on 4884, database commerce_inv_e2e only.
#   inv-dev.sh start    start whatever is not running (engine, then Next); safe to repeat
#   inv-dev.sh stop     stop both
#   inv-dev.sh status   what is listening, the engine's health and the log files
#   inv-dev.sh reset    stop the engine, rebuild commerce_inv_e2e from db/*.sql, drop the fixture, start the engine again (Next keeps running)
# The engine seeds itself when the fixture file (/tmp/commerce-inv-fixture.json) is missing, so a restart by `node --watch` keeps the same shop and keys.
# Never prints the fixture file: it holds the owner and staff keys.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ADMIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$ADMIN_DIR/../.." && pwd)"

export PATH="/opt/homebrew/opt/libpq/bin:$PATH"
export DATABASE_URL="postgres://postgres:dev@127.0.0.1:54418/commerce_inv_e2e"
export ENGINE_PORT=4784
export ADMIN_PORT=4884
export COMMERCE_ENGINE_URL="http://127.0.0.1:4784"
export ADMIN_BASE_URL="http://127.0.0.1:4884"
export E2E_FIXTURE_FILE="/tmp/commerce-inv-fixture.json"
export NEXT_TELEMETRY_DISABLED=1

ENGINE_LOG=/tmp/commerce-inv-engine.log
NEXT_LOG=/tmp/commerce-inv-next.log

listening() { lsof -ti "tcp:$1" -sTCP:LISTEN 2>/dev/null || true; }

# `node --watch` and `next dev` each run a parent that would outlive the process on the port. Stop exactly the process that owns the port and its
# parent when the parent is that watcher or launcher (checked by its command line); no pkill, so no other session's process is ever matched.
stop_port() {
  local pids parents pid ppid cmd
  pids="$(listening "$1")"
  [ -z "$pids" ] && return 0
  parents=""
  for pid in $pids; do
    ppid="$(ps -o ppid= -p "$pid" | tr -d ' ')"
    cmd="$(ps -o command= -p "$ppid" 2>/dev/null || true)"
    case "$cmd" in
      *"--watch"*"inv-engine.mjs"*|*"next dev --port $ADMIN_PORT"*) parents="$parents $ppid" ;;
    esac
  done
  # Parent first so the watcher cannot restart its child.
  # shellcheck disable=SC2086
  [ -n "$parents" ] && kill $parents 2>/dev/null || true
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null || true
  for _ in $(seq 1 20); do [ -z "$(listening "$1")" ] && return 0; sleep 0.25; done
  # shellcheck disable=SC2086
  kill -9 $pids 2>/dev/null || true
}

start_engine() {
  if [ -n "$(listening "$ENGINE_PORT")" ]; then echo "[inv] engine already listening on $ENGINE_PORT"; return 0; fi
  echo "[inv] starting engine on $ENGINE_PORT (node --watch)"
  cd "$REPO_DIR"
  nohup node --watch "$ADMIN_DIR/scripts/inv-engine.mjs" >"$ENGINE_LOG" 2>&1 </dev/null &
  disown
  for _ in $(seq 1 120); do
    if curl -sf "$COMMERCE_ENGINE_URL/health" >/dev/null 2>&1 && [ -f "$E2E_FIXTURE_FILE" ]; then echo "[inv] engine ready"; return 0; fi
    sleep 0.5
  done
  echo "[inv] engine did not become ready; log tail:" >&2
  tail -n 40 "$ENGINE_LOG" >&2
  return 1
}

start_next() {
  if [ -n "$(listening "$ADMIN_PORT")" ]; then echo "[inv] admin already listening on $ADMIN_PORT"; return 0; fi
  echo "[inv] starting Next dev on $ADMIN_PORT"
  for attempt in 1 2; do
    cd "$ADMIN_DIR"
    nohup pnpm exec next dev --port "$ADMIN_PORT" >"$NEXT_LOG" 2>&1 </dev/null &
    disown
    for _ in $(seq 1 120); do
      if curl -sf "$ADMIN_BASE_URL/sign-in" >/dev/null 2>&1; then echo "[inv] admin ready"; return 0; fi
      sleep 0.5
    done
    # Next prints a one-time advisory on its very first run and exits; run it again once.
    if [ "$attempt" -eq 1 ] && grep -q "Retry the same command" "$NEXT_LOG" 2>/dev/null; then echo "[inv] retrying Next after its one-time advisory"; continue; fi
    break
  done
  echo "[inv] admin did not become ready; log tail:" >&2
  tail -n 40 "$NEXT_LOG" >&2
  return 1
}

case "${1:-}" in
  start)
    start_engine
    start_next
    ;;
  stop)
    stop_port "$ADMIN_PORT"
    stop_port "$ENGINE_PORT"
    echo "[inv] stopped"
    ;;
  status)
    for p in "$ENGINE_PORT" "$ADMIN_PORT"; do
      if [ -n "$(listening "$p")" ]; then echo "port $p: listening (pid $(listening "$p" | tr '\n' ' '))"; else echo "port $p: down"; fi
    done
    curl -sf "$COMMERCE_ENGINE_URL/health" >/dev/null 2>&1 && echo "engine health: ok" || echo "engine health: no answer"
    [ -f "$E2E_FIXTURE_FILE" ] && echo "fixture: present (org $(jq -r .orgId "$E2E_FIXTURE_FILE"))" || echo "fixture: missing"
    echo "logs: $ENGINE_LOG $NEXT_LOG"
    ;;
  reset)
    stop_port "$ENGINE_PORT"
    rm -f "$E2E_FIXTURE_FILE"
    echo "[inv] rebuilding commerce_inv_e2e"
    (cd "$REPO_DIR" && PG_DIRECT=1 sh scripts/db-reset.sh)
    start_engine
    ;;
  *)
    echo "usage: $0 start|stop|status|reset" >&2
    exit 2
    ;;
esac
