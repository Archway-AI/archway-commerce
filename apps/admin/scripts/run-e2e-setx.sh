#!/usr/bin/env bash
set -euo pipefail

# Settings end-to-end run: resets the database, boots the engine on 4856 and `next dev` on 4956, runs tests/e2e/setx.spec.ts
# (screenshots at 1440 and 390 px for the Settings index and every Archway Commerce page), then stops both servers by the process ids it recorded.
# E2E_NEXT_MODE=start runs the PRODUCTION build instead (`next build`, then `next start`): a page's timing differs from `next dev` (a refresh lands
# sooner), and a check that only passes on `next dev` has not proved the page. E2E_SKIP_BUILD=1 reuses a build that is already in .next.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ADMIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$ADMIN_DIR/../.." && pwd)"

# A dedicated variable: a DATABASE_URL left in the shell must never be the database this script drops and recreates.
# No default: the URL carries the password, which this script must not hold.
export DATABASE_URL="${SETX_E2E_DATABASE_URL:?set SETX_E2E_DATABASE_URL to a commerce_t_<lane>_<purpose> database}"
# The one rule (scripts/e2e-database-guard.mjs): a loopback host and a commerce_t_<lane-or-reviewer>_<purpose> database, or an older lane name.
# It prints the name it accepted, and the reset below is given that name: it drops that database, or nothing.
E2E_DB_NAME="$(node "$SCRIPT_DIR/e2e-database-guard.mjs")" || exit 1
export ENGINE_PORT="${ENGINE_PORT:-4856}"
export NEXT_PORT="${NEXT_PORT:-4956}"
export COMMERCE_ENGINE_URL="http://127.0.0.1:${ENGINE_PORT}"
export ADMIN_BASE_URL="http://127.0.0.1:${NEXT_PORT}"
export E2E_FIXTURE_FILE="${E2E_FIXTURE_FILE:-/tmp/commerce-setx-e2e-fixture.json}"
export E2E_SHOTS_DIR="${E2E_SHOTS_DIR:-$ADMIN_DIR/shots}"
NEXT_MODE="${E2E_NEXT_MODE:-dev}"
case "$NEXT_MODE" in dev|start) ;; *) echo "[e2e] E2E_NEXT_MODE is dev or start" >&2; exit 1 ;; esac
if [ "$NEXT_MODE" = start ]; then
  # `next start` runs with NODE_ENV=production, which needs a session secret of its own, and a cookie that works over http on loopback.
  export ADMIN_SESSION_SECRET="${ADMIN_SESSION_SECRET:-$(openssl rand -base64 48)}"
  export ADMIN_COOKIE_INSECURE=1
fi
LOG_DIR="${E2E_LOG_DIR:-$(mktemp -d)}"

# `exec` in each background subshell: the recorded pid is the server's own, so the cleanup below stops the server and not just the subshell around it.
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
(cd "$REPO_DIR" && exec node "$ADMIN_DIR/scripts/e2e-setx-engine.mjs") > "$LOG_DIR/engine.log" 2>&1 &
ENGINE_PID=$!
echo "[e2e] engine pid $ENGINE_PID"
for _ in $(seq 1 60); do
  if curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null 2>&1 && [ -f "$E2E_FIXTURE_FILE" ]; then break; fi
  sleep 0.5
done
curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null || { echo "[e2e] engine did not start"; cat "$LOG_DIR/engine.log"; exit 1; }

if [ "$NEXT_MODE" = start ] && [ -z "${E2E_SKIP_BUILD:-}" ]; then
  echo "[e2e] next build"
  (cd "$ADMIN_DIR" && NEXT_TELEMETRY_DISABLED=1 node node_modules/next/dist/bin/next build) > "$LOG_DIR/build.log" 2>&1 || { echo "[e2e] next build failed"; tail -n 40 "$LOG_DIR/build.log"; exit 1; }
fi
(cd "$ADMIN_DIR" && NEXT_TELEMETRY_DISABLED=1 exec node node_modules/next/dist/bin/next "$NEXT_MODE" --port "$NEXT_PORT") > "$LOG_DIR/next.log" 2>&1 &
NEXT_PID=$!
echo "[e2e] next pid $NEXT_PID"
for _ in $(seq 1 120); do
  if curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1; then break; fi
  kill -0 "$NEXT_PID" 2>/dev/null || { echo "[e2e] next stopped"; cat "$LOG_DIR/next.log"; exit 1; }
  sleep 0.5
done
curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null || { echo "[e2e] next did not start"; cat "$LOG_DIR/next.log"; exit 1; }

# E2E_SPEC may name several specs, separated by spaces. E2E_PW_ARGS adds playwright options, for example --repeat-each=3.
# shellcheck disable=SC2086
pnpm -C "$ADMIN_DIR" exec playwright test ${E2E_SPEC:-setx.spec.ts} ${E2E_PW_ARGS:-}
