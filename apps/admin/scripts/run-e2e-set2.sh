#!/usr/bin/env bash
set -euo pipefail

# Settings end-to-end run: resets commerce_set2_e2e, boots the engine on 4792 and `next dev` on 4882, runs tests/e2e/set2.spec.ts
# (screenshots at 1440 and 390 px for every new screen), then stops both servers by the process ids it recorded.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ADMIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$ADMIN_DIR/../.." && pwd)"

# A dedicated variable: a DATABASE_URL left in the shell must never be the database this script drops and recreates.
export DATABASE_URL="${SET2_E2E_DATABASE_URL:-postgres://postgres:dev@127.0.0.1:54418/commerce_set2_e2e}"
# The one rule (scripts/e2e-database-guard.mjs): a loopback host and a commerce_t_<lane-or-reviewer>_<purpose> database, or an older lane name.
# It prints the name it accepted, and the reset below is given that name: it drops that database, or nothing.
E2E_DB_NAME="$(node "$SCRIPT_DIR/e2e-database-guard.mjs")" || exit 1
export ENGINE_PORT="${ENGINE_PORT:-4792}"
export NEXT_PORT="${NEXT_PORT:-4882}"
export COMMERCE_ENGINE_URL="http://127.0.0.1:${ENGINE_PORT}"
export ADMIN_BASE_URL="http://127.0.0.1:${NEXT_PORT}"
export E2E_FIXTURE_FILE="${E2E_FIXTURE_FILE:-/tmp/commerce-set2-e2e-fixture.json}"
export E2E_SHOTS_DIR="${E2E_SHOTS_DIR:-$ADMIN_DIR/shots}"
LOG_DIR="${E2E_LOG_DIR:-$(mktemp -d)}"

ENGINE_PID=""
NEXT_PID=""
cleanup() {
  local code=$?
  if [ -n "$NEXT_PID" ]; then kill "$NEXT_PID" 2>/dev/null || true; fi
  if [ -n "$ENGINE_PID" ]; then kill "$ENGINE_PID" 2>/dev/null || true; fi
  rm -f "$E2E_FIXTURE_FILE"
  exit "$code"
}
trap cleanup EXIT INT TERM

(cd "$REPO_DIR" && PG_DIRECT=1 DATABASE_URL="$DATABASE_URL" sh scripts/db-reset.sh "$E2E_DB_NAME")
(cd "$REPO_DIR" && node "$ADMIN_DIR/scripts/e2e-set2-engine.mjs") > "$LOG_DIR/engine.log" 2>&1 &
ENGINE_PID=$!
echo "[e2e] engine pid $ENGINE_PID"
for _ in $(seq 1 60); do
  if curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null 2>&1 && [ -f "$E2E_FIXTURE_FILE" ]; then break; fi
  sleep 0.5
done
curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null || { echo "[e2e] engine did not start"; cat "$LOG_DIR/engine.log"; exit 1; }

(cd "$ADMIN_DIR" && NEXT_TELEMETRY_DISABLED=1 node node_modules/next/dist/bin/next dev --port "$NEXT_PORT") > "$LOG_DIR/next.log" 2>&1 &
NEXT_PID=$!
echo "[e2e] next pid $NEXT_PID"
for _ in $(seq 1 120); do
  if curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1; then break; fi
  kill -0 "$NEXT_PID" 2>/dev/null || { echo "[e2e] next stopped"; cat "$LOG_DIR/next.log"; exit 1; }
  sleep 0.5
done
curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null || { echo "[e2e] next did not start"; cat "$LOG_DIR/next.log"; exit 1; }

pnpm -C "$ADMIN_DIR" exec playwright test "${E2E_SPEC:-set2.spec.ts}"
