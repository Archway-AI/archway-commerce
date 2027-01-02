#!/usr/bin/env bash
# Only the disposable Postgres service in backend-checks. Keep each suite's
# mutable state in its own database, including the two shops in commerce_ci.
set -euo pipefail

if [[ ${CI:-} != true || ! ${DATABASE_URL:-} =~ ^postgres://postgres(:dev)?@127\.0\.0\.1:[0-9]+/commerce_ci$ ]]; then
  echo "Expected the loopback CI service and commerce_ci" >&2
  exit 1
fi
cluster=${DATABASE_URL%/*}

# Start each worker independently, never as a condition (which disables errexit
# inside a shell function). Reap every worker even if an earlier one failed.
wait_all() {
  local status=0 pid
  for pid in "$@"; do
    wait "$pid" || status=1
  done
  return "$status"
}

start_server() {
  local name=$1 port=$2
  shift 2
  PORT="$port" "$@" > "$RUNNER_TEMP/$name.log" 2>&1 &
  server=$!
  trap 'kill "$server" 2>/dev/null || true; wait "$server" || true' EXIT
  # The cart server only handles POSTs. A 404 on / still proves it is listening.
  local probe="http://127.0.0.1:$port"
  if [[ $name == cart ]]; then
    curl -s --retry-connrefused --retry 30 --retry-delay 1 "$probe/" >/dev/null
  else
    curl -sf --retry-connrefused --retry 30 --retry-delay 1 "$probe/health" >/dev/null
  fi
  kill -0 "$server"
}

api() {
  node scripts/seed-mockshop.ts
  node scripts/seed-mockshop.ts --second-shop
  export CONFORMANCE_URL="http://127.0.0.1:$API_PORT"
  ARCHWAY_PUBLIC_URL="$CONFORMANCE_URL" start_server api "$API_PORT" node src/server.ts
  for STOREFRONT_TOKEN in prototype-not-a-secret second-conformance-shop; do
    export STOREFRONT_TOKEN
    pnpm conformance
    pnpm conformance:discovery
  done
  pnpm invariants
}

events() {
  export DATABASE_URL="$cluster/commerce_events"
  export CONFORMANCE_URL="http://127.0.0.1:$EVENTS_PORT"
  ARCHWAY_PUBLIC_URL="$CONFORMANCE_URL" start_server events "$EVENTS_PORT" node src/server.ts
  ENGINE_URL="$CONFORMANCE_URL" node scripts/shopify-events/seed-engine.ts >/dev/null
  pnpm conformance:events
}

cart() {
  export DATABASE_URL="$cluster/commerce_cart"
  node scripts/seed-mockshop.ts
  start_server cart "$CART_PORT" node conformance/cart/server.ts
  PORT="$CART_PORT" node conformance/cart/flow.ts
}

rls_money() {
  DATABASE_URL="$cluster/commerce_rls_money" pnpm check:rls-money
}

conformance() {
  # db:reset applies all migrations and activates tenant RLS before any clone.
  DATABASE_URL="$cluster/commerce_ci_template" PG_DIRECT=1 pnpm db:reset commerce_ci_template
  psql "$cluster/postgres" -X -v ON_ERROR_STOP=1 \
    -c 'CREATE DATABASE commerce_ci TEMPLATE commerce_ci_template' \
    -c 'CREATE DATABASE commerce_events TEMPLATE commerce_ci_template' \
    -c 'CREATE DATABASE commerce_cart TEMPLATE commerce_ci_template'

  api & api_pid=$!
  events & events_pid=$!
  cart & cart_pid=$!
  rls_money & rls_pid=$!
  wait_all "$api_pid" "$events_pid" "$cart_pid" "$rls_pid"
}

mcp() {
  pnpm --filter @archway-ai/mcp run typecheck
  pnpm --filter @archway-ai/mcp run lint
  pnpm --filter @archway-ai/mcp test
  pnpm --filter @archway/commerce-cli test
}

release_gates() {
  node scripts/generate-compatibility-matrix.ts --check
  node conformance/reference/run.ts
  DATABASE_URL="$cluster/commerce_matrix" node scripts/verify/stripe-sandbox-harness.ts --simulate
  node --test \
    scripts/compatibility-matrix.test.ts \
    scripts/release-smoke.test.ts \
    scripts/tour.test.ts \
    examples/shopify-app-webhook-loop/index.test.ts \
    examples/storefront-graphql/discounts-and-gift-cards.test.ts \
    examples/storefront-to-refund/index.test.ts \
    examples/shopify-import-rehearsal/index.test.ts
}

conformance & suites=$!
pnpm check:guardrails & guards=$!
pnpm exec tsc -p tsconfig.ci.json & types=$!
mcp & operator=$!
node --test .github/scripts/preview-cron.test.ts .github/scripts/ci-scope.test.ts & workflow=$!
release_gates & gates=$!
wait_all "$suites" "$guards" "$types" "$operator" "$workflow" "$gates"
