#!/usr/bin/env bash
set -euo pipefail

# Customer screenshot run: resets the database commerce_cus_e2e (Postgres 18 on 54418), boots the local engine on 4789 and `next dev` on 4889,
# runs only tests/e2e/cus.spec.ts (screenshots at 1440 and 390 px), then stops both servers by the PIDs it started. Needs CHROMIUM_PATH.
# Usage: CHROMIUM_PATH=/path/to/chromium E2E_SHOTS_DIR=/path/to/shots apps/admin/scripts/run-e2e-cus.sh

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ADMIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$ADMIN_DIR/../.." && pwd)"

export DATABASE_URL="${DATABASE_URL:-postgres://postgres:dev@127.0.0.1:54418/commerce_cus_e2e}"
case "$DATABASE_URL" in */commerce_cus_e2e) ;; *) echo "refusing: DATABASE_URL must name commerce_cus_e2e" >&2; exit 2;; esac
export ENGINE_PORT="${ENGINE_PORT:-4789}"
export ADMIN_PORT="${ADMIN_PORT:-4889}"
export COMMERCE_ENGINE_URL="http://127.0.0.1:${ENGINE_PORT}"
export ADMIN_BASE_URL="http://127.0.0.1:${ADMIN_PORT}"
export E2E_FIXTURE_FILE="${E2E_FIXTURE_FILE:-/tmp/commerce-cus-e2e-fixture.json}"
export E2E_SHOTS_DIR="${E2E_SHOTS_DIR:?set E2E_SHOTS_DIR}"
export CHROMIUM_PATH="${CHROMIUM_PATH:?set CHROMIUM_PATH}"

ENGINE_PID=""
NEXT_PID=""
cleanup() {
  local code=$?
  if [ -n "$NEXT_PID" ]; then kill "$NEXT_PID" 2>/dev/null || true; fi
  if [ -n "$ENGINE_PID" ]; then kill "$ENGINE_PID" 2>/dev/null || true; fi
  wait 2>/dev/null || true
  rm -f "$E2E_FIXTURE_FILE"
  exit "$code"
}
trap cleanup EXIT INT TERM

echo "[e2e-cus] database reset"
export PGPASSWORD="${PGPASSWORD:-dev}"
psql -h 127.0.0.1 -p 54418 -U postgres -d postgres -qc "DROP DATABASE IF EXISTS commerce_cus_e2e" -c "CREATE DATABASE commerce_cus_e2e"
(cd "$REPO_DIR" && PG_DIRECT=1 DATABASE_URL="$DATABASE_URL" sh scripts/db-reset.sh) >/tmp/commerce-cus-e2e-reset.log 2>&1

echo "[e2e-cus] engine on ${ENGINE_PORT}"
(cd "$REPO_DIR" && node "$ADMIN_DIR/scripts/e2e-engine.mjs") > /tmp/commerce-cus-e2e-engine.log 2>&1 &
ENGINE_PID=$!
echo "[e2e-cus] engine pid ${ENGINE_PID}"
for _ in $(seq 1 60); do
  if curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null 2>&1 && [ -f "$E2E_FIXTURE_FILE" ]; then break; fi
  sleep 0.5
done
curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null || { echo "engine failed"; cat /tmp/commerce-cus-e2e-engine.log; exit 1; }

echo "[e2e-cus] next dev on ${ADMIN_PORT}"
(cd "$ADMIN_DIR" && NEXT_TELEMETRY_DISABLED=1 COMMERCE_ENGINE_URL="$COMMERCE_ENGINE_URL" npx next dev --port "$ADMIN_PORT") > /tmp/commerce-cus-e2e-next.log 2>&1 &
NEXT_PID=$!
echo "[e2e-cus] next pid ${NEXT_PID}"
for _ in $(seq 1 120); do
  if curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1; then break; fi
  kill -0 "$NEXT_PID" 2>/dev/null || { echo "next died"; cat /tmp/commerce-cus-e2e-next.log; exit 1; }
  sleep 0.5
done

echo "[e2e-cus] playwright"
(cd "$ADMIN_DIR" && npx playwright test tests/e2e/cus.spec.ts)
