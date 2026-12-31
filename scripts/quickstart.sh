#!/usr/bin/env bash
set -euo pipefail
umask 077

DEMO_ORG_ID="00000000-0000-4000-8000-000000000001"
COMPOSE_FILE="docker-compose.yml"
PREBUILT=0

usage() {
  cat <<'EOF'
Usage: ./scripts/quickstart.sh [--prebuilt] [-h|--help]

Boot Archway Commerce locally with Docker Compose, PostgreSQL 18 forced tenant
RLS, seeded mock.shop catalog data, tenant-isolation proof, and a demo owner key.

Options:
  --prebuilt  Use prebuilt GHCR images (docker-compose.prebuilt.yml) instead of building locally.
  -h, --help  Show this help text and exit.
EOF
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

read_env_value() {
  local key="$1"
  local default_value="$2"
  local value=""
  if [ -f .env ]; then
    value="$(awk -v k="$key" -v sq="'" '
      /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
      {
        eq = index($0, "=")
        if (eq == 0) next
        lhs = substr($0, 1, eq - 1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", lhs)
        sub(/^export[[:space:]]+/, "", lhs)
        if (lhs != k) next
        v = substr($0, eq + 1)
        sub(/\r$/, "", v)
        sub(/^[[:space:]]+/, "", v)
        first = substr(v, 1, 1)
        if (first == sq) {
          rest = substr(v, 2)
          close_idx = index(rest, sq)
          if (close_idx > 0) {
            after = substr(rest, close_idx + 1)
            if (after ~ /^[[:space:]]*(#.*)?$/) {
              v = substr(rest, 1, close_idx - 1)
            }
          }
        } else if (first == "\"") {
          escaped = 0
          close_idx = 0
          out = ""
          for (i = 2; i <= length(v); i++) {
            ch = substr(v, i, 1)
            if (escaped) {
              if (ch == "\"" || ch == "\\") out = out ch
              else out = out "\\" ch
              escaped = 0
            } else if (ch == "\\") {
              escaped = 1
            } else if (ch == "\"") {
              close_idx = i
              break
            } else {
              out = out ch
            }
          }
          if (close_idx > 0) {
            after = substr(v, close_idx + 1)
            if (after ~ /^[[:space:]]*(#.*)?$/) {
              v = out
            }
          }
        } else {
          sub(/(^|[[:space:]]+)#.*$/, "", v)
          sub(/[[:space:]]+$/, "", v)
        }
        found = v
      }
      END { print found }
    ' .env)"
  fi
  if [ -n "$value" ]; then
    printf '%s' "$value"
  else
    printf '%s' "$default_value"
  fi
}

ensure_env_file() {
  if [ -e .env ]; then
    echo "Using existing .env (not overwritten)."
    return 0
  fi

  require_cmd openssl

  local pg_pass pg_app_pass admin_token cron_secret session_secret secrets_key webhook_key customer_secret
  pg_pass="$(openssl rand -hex 32)"
  pg_app_pass="$(openssl rand -hex 32)"
  admin_token="$(openssl rand -hex 32)"
  cron_secret="$(openssl rand -hex 32)"
  session_secret="$(openssl rand -hex 32)"
  secrets_key="$(openssl rand -base64 32)"
  webhook_key="$(openssl rand -hex 32)"
  customer_secret="$(openssl rand -hex 32)"

  (
    umask 077
    set -C
    printf '%s\n' \
      "POSTGRES_PASSWORD=${pg_pass}" \
      "POSTGRES_APP_PASSWORD=${pg_app_pass}" \
      "ARCHWAY_ADMIN_TOKEN=${admin_token}" \
      "CRON_SECRET=${cron_secret}" \
      "ADMIN_SESSION_SECRET=${session_secret}" \
      "ARCHWAY_SECRETS_KEY=${secrets_key}" \
      "ARCHWAY_WEBHOOK_KEY=${webhook_key}" \
      "ARCHWAY_CUSTOMER_SECRET=${customer_secret}" \
      "ARCHWAY_ADMIN_TOKEN_ORG=${DEMO_ORG_ID}" \
      > .env
  )
  echo "Created .env with random local secrets (mode 600)."
}

main() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --prebuilt)
        COMPOSE_FILE="docker-compose.prebuilt.yml"
        PREBUILT=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "Unknown option: $1" >&2
        usage >&2
        exit 2
        ;;
    esac
  done

  REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
  cd "$REPO_ROOT"

  require_cmd docker
  if ! docker compose version >/dev/null 2>&1; then
    echo "Docker Compose v2 is required (docker compose)." >&2
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    echo "Docker daemon is not running. Start Docker and rerun ./scripts/quickstart.sh." >&2
    exit 1
  fi

  ensure_env_file

  commerce_port="${COMMERCE_PORT:-$(read_env_value COMMERCE_PORT 4318)}"
  admin_port="${ADMIN_PORT:-$(read_env_value ADMIN_PORT 3713)}"
  app_user="${POSTGRES_APP_USER:-$(read_env_value POSTGRES_APP_USER commerce_app)}"

  compose_cmd=(docker compose -f "$COMPOSE_FILE")

  if [ "$PREBUILT" -eq 1 ]; then
    echo "Pulling prebuilt images (${COMPOSE_FILE})..."
    "${compose_cmd[@]}" pull
  else
    echo "Building engine and admin images (${COMPOSE_FILE})..."
    "${compose_cmd[@]}" build app admin
  fi

  echo "Starting services and bootstrapping PostgreSQL 18 with forced tenant RLS..."
  "${compose_cmd[@]}" up -d --wait

  echo "Seeding the demo shop from mock.shop..."
  "${compose_cmd[@]}" exec -T app node scripts/seed-mockshop.ts

  echo "Verifying least-privilege runtime role and tenant isolation..."
  "${compose_cmd[@]}" exec -T -e "ARCHWAY_DB_APP_USER=${app_user}" app node scripts/runtime-proof.ts

  echo "Minting demo owner key..."
  key_output="$("${compose_cmd[@]}" exec -T app node scripts/gov-keys.ts create \
    --org "$DEMO_ORG_ID" \
    --kind person \
    --role owner \
    --display "Demo Owner")"
  owner_key="$(printf '%s\n' "$key_output" | awk '$1 == "key" { print $2 }')"
  if [ -z "$owner_key" ]; then
    echo "Failed to read demo owner key from scripts/gov-keys.ts." >&2
    exit 1
  fi

  if command -v curl >/dev/null 2>&1; then
    curl -fsS "http://127.0.0.1:${commerce_port}/health" >/dev/null
  fi

  stop_cmd="docker compose down"
  if [ "$PREBUILT" -eq 1 ]; then
    stop_cmd="docker compose -f docker-compose.prebuilt.yml down"
  fi

  cat <<EOF

Archway Commerce is running.

  Engine health:      http://127.0.0.1:${commerce_port}/health
  Storefront GraphQL: http://127.0.0.1:${commerce_port}/api/2026-10/graphql.json
  Merchant admin:     http://127.0.0.1:${admin_port}/sign-in
  Demo org ID:        ${DEMO_ORG_ID}
  Demo owner key:     ${owner_key}

Sign in at http://127.0.0.1:${admin_port}/sign-in with the demo owner key above.
The key is printed once and stored only as a SHA-256 hash.

Stop the stack: ${stop_cmd}
EOF
}

if [ "${BASH_SOURCE[0]:-}" = "$0" ]; then
  main "$@"
fi
