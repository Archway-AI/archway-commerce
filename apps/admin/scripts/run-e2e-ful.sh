#!/usr/bin/env bash
set -euo pipefail
# E2E for the fulfilment screens: resets commerce_ful_e2e, boots the engine on 4783 and `next dev` on 4883, runs the Playwright spec
# (with 1440 and 390 px screenshots), and stops both. Needs a Chromium: CHROMIUM_PATH, or the one Playwright installed.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ADMIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$ADMIN_DIR/../.." && pwd)"
export DATABASE_URL="${DATABASE_URL:-postgres://postgres:dev@127.0.0.1:54418/commerce_ful_e2e}"
export ENGINE_PORT="${ENGINE_PORT:-4783}"
export ADMIN_PORT="${ADMIN_PORT:-4883}"
export COMMERCE_ENGINE_URL="http://127.0.0.1:${ENGINE_PORT}"
export ADMIN_BASE_URL="http://127.0.0.1:${ADMIN_PORT}"
export E2E_FIXTURE_FILE="${E2E_FIXTURE_FILE:-/tmp/commerce-ful-e2e-fixture.json}"
export E2E_SHOTS_DIR="${E2E_SHOTS_DIR:-$ADMIN_DIR/shots}"
case "$DATABASE_URL" in */commerce_ful_e2e) ;; *) echo "refusing: this script resets commerce_ful_e2e only" >&2; exit 1 ;; esac
ENGINE_PID=""; NEXT_PID=""
cleanup() { code=$?; [ -n "$NEXT_PID" ] && kill "$NEXT_PID" 2>/dev/null || true; [ -n "$ENGINE_PID" ] && kill "$ENGINE_PID" 2>/dev/null || true; wait 2>/dev/null || true; rm -f "$E2E_FIXTURE_FILE"; exit "$code"; }
trap cleanup EXIT INT TERM
(cd "$REPO_DIR" && PG_DIRECT=1 sh scripts/db-reset.sh)
(cd "$REPO_DIR" && node "$ADMIN_DIR/scripts/e2e-ful-engine.mjs") > /tmp/commerce-ful-e2e-engine.log 2>&1 &
ENGINE_PID=$!
for _ in $(seq 1 80); do curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null 2>&1 && [ -f "$E2E_FIXTURE_FILE" ] && break; sleep 0.5; done
curl -sf "${COMMERCE_ENGINE_URL}/health" >/dev/null || { cat /tmp/commerce-ful-e2e-engine.log; exit 1; }
(cd "$ADMIN_DIR" && NEXT_TELEMETRY_DISABLED=1 npx next dev --port "$ADMIN_PORT") > /tmp/commerce-ful-e2e-next.log 2>&1 &
NEXT_PID=$!
for _ in $(seq 1 120); do curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "${ADMIN_BASE_URL}/sign-in" >/dev/null || { cat /tmp/commerce-ful-e2e-next.log; exit 1; }
cd "$ADMIN_DIR" && npx playwright test tests/e2e/fulfillment.spec.ts
