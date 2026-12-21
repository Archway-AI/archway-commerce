#!/usr/bin/env bash
set -euo pipefail

# Playwright against the real engine for Settings > Notifications > Webhooks.
# Resets commerce_whk_e2e, starts the engine (4779) and `next dev` (4879), runs the spec, then stops exactly the two processes it started (by PID).
# The test's receiver listens on 4789. Needs psql on PATH and Postgres at 127.0.0.1:54418 (override with DATABASE_URL).

HERE="$(cd "$(dirname "$0")" && pwd)"
ADMIN_DIR="$(cd "$HERE/../.." && pwd)"
REPO_DIR="$(cd "$ADMIN_DIR/../.." && pwd)"

export DATABASE_URL="${DATABASE_URL:-postgres://postgres:dev@127.0.0.1:54418/commerce_whk_e2e}"
export PG_DIRECT=1
export ENGINE_PORT="${ENGINE_PORT:-4779}"
export ADMIN_PORT="${ADMIN_PORT:-4879}"
export RECEIVER_PORT="${RECEIVER_PORT:-4789}"
export COMMERCE_ENGINE_URL="http://127.0.0.1:${ENGINE_PORT}"
export ADMIN_BASE_URL="http://127.0.0.1:${ADMIN_PORT}"
export E2E_WHK_FIXTURE="${E2E_WHK_FIXTURE:-${TMPDIR:-/tmp}/commerce-whk-e2e-fixture.json}"
export E2E_SHOTS_DIR="${E2E_SHOTS_DIR:-$ADMIN_DIR/shots}"
LOG_DIR="${E2E_LOG_DIR:-${TMPDIR:-/tmp}}"

ENGINE_PID=""
NEXT_PID=""
cleanup() {
  local code=$?
  if [ -n "$NEXT_PID" ]; then kill "$NEXT_PID" 2>/dev/null || true; fi
  if [ -n "$ENGINE_PID" ]; then kill "$ENGINE_PID" 2>/dev/null || true; fi
  wait 2>/dev/null || true
  rm -f "$E2E_WHK_FIXTURE" "$ADMIN_DIR/AGENTS.md"
  exit "$code"
}
trap cleanup EXIT INT TERM

echo "[whk-e2e] resetting the database"
(cd "$REPO_DIR" && sh scripts/db-reset.sh)

echo "[whk-e2e] starting the engine on ${ENGINE_PORT}"
(cd "$REPO_DIR" && exec node apps/admin/tests/e2e-webhooks/engine.mjs) > "$LOG_DIR/commerce-whk-e2e-engine.log" 2>&1 &
ENGINE_PID=$!
for _ in $(seq 1 60); do
  if curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null 2>&1 && [ -f "$E2E_WHK_FIXTURE" ]; then break; fi
  kill -0 "$ENGINE_PID" 2>/dev/null || break
  sleep 0.5
done
if ! curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null 2>&1; then
  echo "[whk-e2e] the engine did not start:"; cat "$LOG_DIR/commerce-whk-e2e-engine.log"; exit 1
fi

echo "[whk-e2e] starting the admin on ${ADMIN_PORT}"
(cd "$ADMIN_DIR" && NEXT_TELEMETRY_DISABLED=1 exec ./node_modules/.bin/next dev --port "$ADMIN_PORT") > "$LOG_DIR/commerce-whk-e2e-next.log" 2>&1 &
NEXT_PID=$!
for _ in $(seq 1 120); do
  if curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1; then break; fi
  kill -0 "$NEXT_PID" 2>/dev/null || break
  sleep 0.5
done
if ! curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1; then
  echo "[whk-e2e] the admin did not start:"; cat "$LOG_DIR/commerce-whk-e2e-next.log"; exit 1
fi

echo "[whk-e2e] running Playwright"
(cd "$ADMIN_DIR" && ./node_modules/.bin/playwright test -c tests/e2e-webhooks/playwright.config.ts "$@")
