#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${1:?Usage: doctor.sh <base-url> <storefront-token>}"
TOKEN="${2:?Usage: doctor.sh <base-url> <storefront-token>}"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "FAIL: DATABASE_URL is not set" >&2
  exit 1
fi

echo "1. Checking GET ${BASE_URL}/health ..."
HEALTH="$(curl -sf "${BASE_URL}/health")"
echo "   health: ${HEALTH}"

echo "2. Checking Storefront GraphQL shop query ..."
GQL="$(curl -sf -X POST "${BASE_URL}/api/2026-10/graphql.json" \
  -H "content-type: application/json" \
  -H "X-Shopify-Storefront-Access-Token: ${TOKEN}" \
  -d '{"query":"{ shop { name paymentSettings { currencyCode } } }"}')"
echo "   graphql: ${GQL}"
echo "${GQL}" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); if (d.errors || !d.data?.shop?.name) process.exit(1);'

echo "3. Checking DB money and stock invariants ..."
node scripts/check-invariants.ts

echo "DOCTOR OK"
