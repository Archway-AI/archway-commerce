#!/usr/bin/env bash
set -euo pipefail

# Deterministic E2E runner: resets commerce_aux2_e2e, boots the local engine on 4751 and `next dev` on 3751,
# runs the Chromium Playwright suite (including 1440px and 390px proof screenshots), and tears both servers down.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ADMIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$ADMIN_DIR/../.." && pwd)"

export DATABASE_URL="${DATABASE_URL:-postgres://postgres:dev@127.0.0.1:5432/commerce_aux2_e2e}"
export ENGINE_PORT="${ENGINE_PORT:-4751}"
export COMMERCE_ENGINE_URL="http://127.0.0.1:${ENGINE_PORT}"
export ADMIN_BASE_URL="${ADMIN_BASE_URL:-http://127.0.0.1:${ADMIN_PORT:-3751}}"
# Logs go to a folder of this run: a fixed /tmp name can belong to another user on a shared machine.
LOG_DIR="${E2E_LOG_DIR:-$(mktemp -d)}"
export E2E_FIXTURE_FILE="${E2E_FIXTURE_FILE:-/tmp/commerce-aux2-e2e-fixture.json}"
# Where the engine and Next logs go; a lane sets its own prefix so it never overwrites another lane's logs.
E2E_LOG_PREFIX="${E2E_LOG_PREFIX:-/tmp/commerce-aux2-e2e}"
export E2E_SHOTS_DIR="${E2E_SHOTS_DIR:-$ADMIN_DIR/test-results/shots}"

ENGINE_PID=""
NEXT_PID=""

cleanup() {
  local code=$?
  if [ -n "$NEXT_PID" ]; then kill "$NEXT_PID" 2>/dev/null || true; fi
  if [ -n "$ENGINE_PID" ]; then kill "$ENGINE_PID" 2>/dev/null || true; fi
  wait 2>/dev/null || true
  rm -f "$E2E_FIXTURE_FILE" "$ADMIN_DIR/AGENTS.md"
  exit "$code"
}
trap cleanup EXIT INT TERM

echo "[e2e] Resetting database ${DATABASE_URL##*/}..."
(cd "$REPO_DIR" && PG_DIRECT=1 DATABASE_URL="$DATABASE_URL" sh scripts/db-reset.sh)

echo "[e2e] Starting local Commerce engine on port ${ENGINE_PORT}..."
(cd "$REPO_DIR" && node "$ADMIN_DIR/scripts/e2e-engine.mjs") > "$LOG_DIR/engine.log" 2>&1 &
ENGINE_PID=$!

for _ in $(seq 1 40); do
  if curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null 2>&1 && [ -f "$E2E_FIXTURE_FILE" ]; then
    break
  fi
  sleep 0.5
done

if ! curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null 2>&1; then
  echo "[e2e] Engine failed to start. Log:"
  cat "$LOG_DIR/engine.log"
  exit 1
fi

start_next() {
  (cd "$ADMIN_DIR" && NEXT_TELEMETRY_DISABLED=1 COMMERCE_ENGINE_URL="$COMMERCE_ENGINE_URL" pnpm exec next dev --port "${ADMIN_PORT:-3751}") > "$LOG_DIR/next.log" 2>&1 &
  NEXT_PID=$!
}

echo "[e2e] Starting Next.js dev server on ${ADMIN_PORT:-3751}..."
start_next

for attempt in 1 2; do
  ready=0
  for _ in $(seq 1 60); do
    if ! kill -0 "$NEXT_PID" 2>/dev/null; then
      break
    fi
    if curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1; then
      sleep 1
      if kill -0 "$NEXT_PID" 2>/dev/null && curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1; then
        ready=1
        break
      fi
    fi
    sleep 0.5
  done
  if [ "$ready" -eq 1 ]; then
    break
  fi
  if [ "$attempt" -eq 1 ] && grep -q "Retry the same command" "$LOG_DIR/next.log" 2>/dev/null; then
    echo "[e2e] Retrying next dev after Next.js one-time advisory prompt..."
    start_next
  fi
done

if ! kill -0 "$NEXT_PID" 2>/dev/null || ! curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1; then
  echo "[e2e] Next.js dev server failed to start. Log:"
  cat "$LOG_DIR/next.log"
  exit 1
fi

echo "[e2e] Running Playwright suite..."
pnpm -C "$ADMIN_DIR" test:e2e "$@"
