#!/usr/bin/env bash
set -euo pipefail
umask 077

DEMO_ORG_ID="00000000-0000-4000-8000-000000000001"
COMPOSE_FILE="docker-compose.yml"
STOREFRONT_COMPOSE_FILE="examples/demo-storefront/docker-compose.storefront.yml"
PREBUILT=0
WITH_TOUR=0
WITH_MCP=0
WITH_STOREFRONT=0
ALLOW_LEGACY_IMAGE=0
API_VERSION="2026-10"
DEMO_STOREFRONT_TOKEN="prototype-not-a-secret"
REQUIRED_COMPOSE_VARS=(POSTGRES_PASSWORD POSTGRES_APP_PASSWORD ADMIN_SESSION_SECRET)

usage() {
  cat <<'EOF'
Usage: ./scripts/quickstart.sh [--prebuilt] [--tour] [--mcp] [--storefront] [--allow-legacy-image] [-h|--help]

Boot Archway Commerce locally with Docker Compose, PostgreSQL 18 forced tenant
RLS, seeded mock.shop catalog data, tenant-isolation proof, and a demo owner key.

Options:
  --prebuilt            Use prebuilt GHCR images (docker-compose.prebuilt.yml) instead of building locally.
  --tour                Run the strict checkout-to-refund tour right after boot using the minted
                        demo owner key in memory (never written to disk or process arguments).
  --mcp                 Also mint a 30-day agent key and print ready-to-paste MCP configs
                        (claude mcp add, Cursor and Claude Desktop) with --toolsets core.
  --storefront          Also start the zero-dependency Demo Storefront with live GraphQL Wire
                        inspector on http://127.0.0.1:4321 (uses STOREFRONT_PORT if set).
  --allow-legacy-image  Permit HTTP 404 from /ready when running an older image tag that predates /ready.
  -h, --help            Show this help text and exit.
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

compose_var_value() {
  local name="$1"
  local value="${!name:-}"
  if [ -z "$value" ]; then
    value="$(read_env_value "$name" "")"
  fi
  printf '%s' "$value"
}

missing_compose_vars() {
  local name
  for name in "${REQUIRED_COMPOSE_VARS[@]}"; do
    if [ -z "$(compose_var_value "$name")" ]; then
      printf '%s\n' "$name"
    fi
  done
}

validate_compose_env() {
  local missing session_secret retry_cmd
  retry_cmd="./scripts/quickstart.sh"
  if [ "${PREBUILT:-0}" -eq 1 ]; then
    retry_cmd="./scripts/quickstart.sh --prebuilt"
  fi
  if [ "${WITH_TOUR:-0}" -eq 1 ]; then
    retry_cmd="${retry_cmd} --tour"
  fi
  if [ "${WITH_MCP:-0}" -eq 1 ]; then
    retry_cmd="${retry_cmd} --mcp"
  fi
  if [ "${WITH_STOREFRONT:-0}" -eq 1 ]; then
    retry_cmd="${retry_cmd} --storefront"
  fi
  missing="$(missing_compose_vars)"
  if [ -n "$missing" ]; then
    {
      echo "The existing .env has no value for:"
      printf '  %s\n' $missing
      echo
      echo "Docker Compose needs these to start PostgreSQL and Merchant Admin. A .env copied from .env.example leaves them empty."
      echo "Fix it one of two ways:"
      echo "  1. Move it aside and let the quickstart generate a complete one:"
      echo "       mv .env .env.bak && ${retry_cmd}"
      echo "  2. Fill each empty value with its own random hex string:"
      for name in $missing; do
        echo "       ${name}=\$(openssl rand -hex 32)"
      done
    } >&2
    return 1
  fi
  session_secret="$(compose_var_value ADMIN_SESSION_SECRET | awk '{ gsub(/^[[:space:]]+|[[:space:]]+$/, ""); printf "%s", $0 }')"
  if [ "${#session_secret}" -lt 32 ]; then
    {
      echo "ADMIN_SESSION_SECRET must be at least 32 characters for Merchant Admin in Docker Compose."
      echo "Generate one with:"
      echo "  ADMIN_SESSION_SECRET=\$(openssl rand -hex 32)"
    } >&2
    return 1
  fi
  return 0
}

key_field() {
  awk -v f="$1" '$1 == f { print $2; exit }'
}

resolve_storefront_engine_image() {
  local explicit tag
  if [ "${PREBUILT:-0}" -eq 1 ]; then
    explicit="$(compose_var_value ARCHWAY_ENGINE_IMAGE)"
    if [ -n "$explicit" ]; then
      printf '%s' "$explicit"
      return 0
    fi
    tag="$(compose_var_value ARCHWAY_IMAGE_TAG)"
    if [ -z "$tag" ]; then
      tag="$(compose_var_value COMMERCE_IMAGE_TAG)"
    fi
    if [ -z "$tag" ] && [ -f docker-compose.prebuilt.yml ]; then
      tag="$(awk '
        /ghcr\.io\/archway-ai\/archway-commerce:/ {
          if (match($0, /COMMERCE_IMAGE_TAG:-[^}]+/)) {
            s = substr($0, RSTART, RLENGTH)
            sub(/^COMMERCE_IMAGE_TAG:-/, "", s)
            print s
            exit
          }
        }
      ' docker-compose.prebuilt.yml)"
    fi
    printf 'ghcr.io/archway-ai/archway-commerce:%s' "${tag:-0.1.0-beta.20}"
  else
    printf '%s' "archway-commerce:local"
  fi
}

json_string() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\t'/\\t}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\n'/\\n}"
  printf '"%s"' "$value"
}

shell_single_quote() {
  local rest="$1" out=""
  while [[ "$rest" == *"'"* ]]; do
    out+="${rest%%\'*}'\\''"
    rest="${rest#*\'}"
  done
  printf "'%s%s'" "$out" "$rest"
}

node_tour_mode() {
  local raw="$1" major minor rest
  raw="${raw#v}"
  raw="${raw%%$'\r'*}"
  raw="${raw%%$'\n'*}"
  if [[ "$raw" != *.* ]]; then
    printf 'unsupported:%s' "${raw:-unknown}"
    return 0
  fi
  major="${raw%%.*}"
  rest="${raw#*.}"
  minor="${rest%%.*}"
  if ! [[ "$major" =~ ^[0-9]+$ ]] || ! [[ "$minor" =~ ^[0-9]+$ ]]; then
    printf 'unsupported:%s' "${raw:-unknown}"
    return 0
  fi
  if [ "$major" -ge 24 ]; then
    printf 'native'
  elif [ "$major" -eq 23 ]; then
    if [ "$minor" -ge 6 ]; then
      printf 'native'
    else
      printf 'strip-types-flag'
    fi
  elif [ "$major" -eq 22 ]; then
    if [ "$minor" -ge 18 ]; then
      printf 'native'
    elif [ "$minor" -ge 6 ]; then
      printf 'strip-types-flag'
    else
      printf 'unsupported:v%s' "$raw"
    fi
  else
    printf 'unsupported:v%s' "$raw"
  fi
}

run_quickstart_tour() {
  local api_url="$1" admin_url="$2" owner_key="$3" repo_root="$4" commerce_port="$5"
  shift 5
  local compose_cmd=("$@")
  local tour_script="${repo_root}/examples/tour.ts"
  if [ ! -f "$tour_script" ]; then
    echo "Tour script not found at ${tour_script}." >&2
    return 1
  fi

  local host_node_ver="" node_mode="missing"
  if command -v node >/dev/null 2>&1; then
    host_node_ver="$(node --version 2>/dev/null || true)"
    host_node_ver="${host_node_ver%%$'\r'*}"
    host_node_ver="${host_node_ver%%$'\n'*}"
    node_mode="$(node_tour_mode "$host_node_ver")"
  fi

  case "$node_mode" in
    native)
      echo "Running the strict checkout-to-refund tour with host Node.js (${host_node_ver})..."
      ARCHWAY_OWNER_KEY="$owner_key" \
      ARCHWAY_API_URL="$api_url" \
      ADMIN_BASE_URL="$admin_url" \
      ARCHWAY_STOREFRONT_TOKEN="$DEMO_STOREFRONT_TOKEN" \
      node "$tour_script" --strict --refund
      return $?
      ;;
    strip-types-flag)
      echo "Running the strict checkout-to-refund tour with host Node.js (${host_node_ver}, --experimental-strip-types)..."
      ARCHWAY_OWNER_KEY="$owner_key" \
      ARCHWAY_API_URL="$api_url" \
      ADMIN_BASE_URL="$admin_url" \
      ARCHWAY_STOREFRONT_TOKEN="$DEMO_STOREFRONT_TOKEN" \
      node --experimental-strip-types "$tour_script" --strict --refund
      return $?
      ;;
  esac

  local public_url
  public_url="${ARCHWAY_PUBLIC_URL:-$(read_env_value ARCHWAY_PUBLIC_URL "$api_url")}"
  public_url="${public_url%/}"
  if [ "$commerce_port" = "4318" ] && [ "$public_url" = "http://127.0.0.1:4318" ]; then
    local reason="not installed"
    if [ "${node_mode#unsupported:}" != "$node_mode" ]; then
      local bad_ver="${node_mode#unsupported:}"
      if [[ "$bad_ver" == v* ]]; then
        reason="${bad_ver} is older than 22.6"
      else
        reason="unrecognized version: ${bad_ver}"
      fi
    fi
    echo "Host Node.js >= 22.6 unavailable (${reason}); running the strict checkout-to-refund tour inside the app container (Node 26)..."
    ARCHWAY_OWNER_KEY="$owner_key" \
    ARCHWAY_API_URL="http://127.0.0.1:4318" \
    ADMIN_BASE_URL="$admin_url" \
    ARCHWAY_STOREFRONT_TOKEN="$DEMO_STOREFRONT_TOKEN" \
    "${compose_cmd[@]}" exec -T \
      -e ARCHWAY_OWNER_KEY \
      -e ARCHWAY_API_URL \
      -e ADMIN_BASE_URL \
      -e ARCHWAY_STOREFRONT_TOKEN \
      app node --input-type=module-typescript - --strict --refund < "$tour_script"
    return $?
  fi

  {
    echo "Cannot run --tour: host Node.js >= 22.6 is required when COMMERCE_PORT (${commerce_port}) or ARCHWAY_PUBLIC_URL (${public_url}) differs from http://127.0.0.1:4318."
    echo "Install Node.js 22.18+, 24 LTS, or 26 on the host, or use the default port 4318 to run inside the app container."
  } >&2
  return 1
}

print_mcp_config() {
  local api_url="$1" org_id="$2" agent_key="$3" repo_root="$4"
  local cli_path="${repo_root}/packages/mcp/src/cli.ts"
  local node_bin quoted_cli
  node_bin="$(command -v node 2>/dev/null || printf '%s' node)"
  quoted_cli="$(printf '%q' "$cli_path")"
  cat <<EOF
MCP server over stdio from this checkout with --toolsets core (under 45 tools instead of the full server's 360 or so)

Install host dependencies once: pnpm install --frozen-lockfile

Claude Code (stdio):

  claude mcp add archway-commerce \\
    --env ARCHWAY_API_URL=${api_url} \\
    --env ARCHWAY_ORG_ID=${org_id} \\
    --env ARCHWAY_AGENT_KEY=${agent_key} \\
    -- node ${quoted_cli} --toolsets core

Cursor (~/.cursor/mcp.json) or Claude Desktop (claude_desktop_config.json, stdio):

{
  "mcpServers": {
    "archway-commerce": {
      "command": $(json_string "$node_bin"),
      "args": [$(json_string "$cli_path"), "--toolsets", "core"],
      "env": {
        "ARCHWAY_API_URL": $(json_string "$api_url"),
        "ARCHWAY_ORG_ID": $(json_string "$org_id"),
        "ARCHWAY_AGENT_KEY": $(json_string "$agent_key")
      }
    }
  }
}

Optional Streamable HTTP transport (http://127.0.0.1:4715/mcp, e.g. for MCP Inspector):

  ARCHWAY_API_URL=${api_url} ARCHWAY_ORG_ID=${org_id} ARCHWAY_AGENT_KEY=${agent_key} \\
  node ${quoted_cli} --http --port 4715 --toolsets core

Check the config (prints the tool count and exits 0):

  ARCHWAY_API_URL=${api_url} ARCHWAY_ORG_ID=${org_id} ARCHWAY_AGENT_KEY=${agent_key} \\
  node ${quoted_cli} --check --toolsets core
EOF
}

ensure_env_file() {
  if [ -e .env ]; then
    echo "Using existing .env (not overwritten)."
    validate_compose_env
    return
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
      --tour)
        WITH_TOUR=1
        shift
        ;;
      --mcp)
        WITH_MCP=1
        shift
        ;;
      --storefront)
        WITH_STOREFRONT=1
        shift
        ;;
      --allow-legacy-image)
        ALLOW_LEGACY_IMAGE=1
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
  require_cmd curl
  if ! docker compose version >/dev/null 2>&1; then
    echo "Docker Compose v2 is required (docker compose)." >&2
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    if [ "$PREBUILT" -eq 1 ]; then
      echo "Docker daemon is not running. Start Docker and rerun ./scripts/quickstart.sh --prebuilt." >&2
    else
      echo "Docker daemon is not running. Start Docker and rerun ./scripts/quickstart.sh." >&2
    fi
    exit 1
  fi

  ensure_env_file

  commerce_port="${COMMERCE_PORT:-$(read_env_value COMMERCE_PORT 4318)}"
  admin_port="${ADMIN_PORT:-$(read_env_value ADMIN_PORT 3713)}"
  storefront_port="${STOREFRONT_PORT:-$(read_env_value STOREFRONT_PORT 4321)}"
  app_user="${POSTGRES_APP_USER:-$(read_env_value POSTGRES_APP_USER commerce_app)}"

  compose_cmd=(docker compose -f "$COMPOSE_FILE")
  if [ "$WITH_STOREFRONT" -eq 1 ]; then
    if [ ! -f "$STOREFRONT_COMPOSE_FILE" ]; then
      echo "Demo storefront Compose overlay not found at ${STOREFRONT_COMPOSE_FILE}." >&2
      exit 1
    fi
    compose_cmd+=(-f "$STOREFRONT_COMPOSE_FILE")
    storefront_engine_image="$(resolve_storefront_engine_image)"
    export ARCHWAY_ENGINE_IMAGE="$storefront_engine_image"
  fi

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
  owner_key="$(printf '%s\n' "$key_output" | key_field key)"
  owner_id="$(printf '%s\n' "$key_output" | key_field id)"
  if [ -z "$owner_key" ] || [ -z "$owner_id" ]; then
    echo "Failed to read demo owner key from scripts/gov-keys.ts." >&2
    exit 1
  fi

  api_url="http://127.0.0.1:${commerce_port}"
  admin_url="http://127.0.0.1:${admin_port}"
  storefront_url="http://127.0.0.1:${storefront_port}"

  echo "Checking ${api_url}/health and ${api_url}/ready..."
  if ! curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "${api_url}/health" >/dev/null; then
    echo "The engine did not answer ${api_url}/health. Check: ${compose_cmd[*]} logs app" >&2
    exit 1
  fi
  ready_status="$(curl -sS -o /dev/null -w '%{http_code}' --retry 10 --retry-connrefused --retry-delay 1 "${api_url}/ready" || true)"
  ready_missing=0
  case "$ready_status" in
    200) ;;
    404)
      if [ "$ALLOW_LEGACY_IMAGE" -eq 1 ]; then
        ready_missing=1
        echo "Notice: ${api_url}/ready returned 404 (permitted via --allow-legacy-image). This image also predates Discovery and the GraphQL Playground, so the banner skips them."
      else
        echo "The engine did not expose ${api_url}/ready (HTTP 404). Pull a current release image or rerun with --allow-legacy-image if you intentionally pinned an older tag." >&2
        exit 1
      fi
      ;;
    *)
      echo "The engine is up but ${api_url}/ready returned HTTP ${ready_status:-000}, so it cannot reach PostgreSQL. Check: ${compose_cmd[*]} logs app db" >&2
      exit 1
      ;;
  esac

  if [ "$WITH_STOREFRONT" -eq 1 ]; then
    echo "Checking ${storefront_url}/health and ${storefront_url}/..."
    storefront_health_status="$(curl -sS -o /dev/null -w '%{http_code}' --retry 10 --retry-connrefused --retry-delay 1 "${storefront_url}/health" || true)"
    if [ "$storefront_health_status" != "200" ]; then
      echo "The demo storefront did not answer ${storefront_url}/health (HTTP ${storefront_health_status:-000}). Check: ${compose_cmd[*]} logs storefront app" >&2
      exit 1
    fi
    storefront_root_status="$(curl -sS -o /dev/null -w '%{http_code}' --retry 10 --retry-connrefused --retry-delay 1 "${storefront_url}/" || true)"
    if [ "$storefront_root_status" != "200" ]; then
      echo "The demo storefront answered /health, but ${storefront_url}/ returned HTTP ${storefront_root_status:-000}. Check: ${compose_cmd[*]} logs storefront app" >&2
      exit 1
    fi
  fi

  if [ "$WITH_TOUR" -eq 1 ]; then
    if [ "$ready_missing" -eq 1 ]; then
      echo "--tour requires a current image that exposes /ready and Discovery; rerun without --allow-legacy-image against a current release image." >&2
      exit 1
    fi
    if ! run_quickstart_tour "$api_url" "$admin_url" "$owner_key" "$REPO_ROOT" "$commerce_port" "${compose_cmd[@]}"; then
      echo "The --tour verification failed. Inspect logs with: ${compose_cmd[*]} logs app" >&2
      exit 1
    fi
  fi

  agent_key=""
  if [ "$WITH_MCP" -eq 1 ]; then
    echo "Minting a 30-day MCP agent key that acts for the demo owner..."
    agent_output="$("${compose_cmd[@]}" exec -T app node scripts/gov-keys.ts create \
      --org "$DEMO_ORG_ID" \
      --kind agent \
      --on-behalf-of "$owner_id" \
      --display "Quickstart MCP agent" \
      --expires-in-days 30)"
    agent_key="$(printf '%s\n' "$agent_output" | key_field key)"
    if [ -z "$agent_key" ]; then
      echo "Failed to read the MCP agent key from scripts/gov-keys.ts." >&2
      exit 1
    fi
  fi

  stop_cmd="docker compose down"
  host_api_prefix=""
  container_tour_env=""
  if [ "$commerce_port" != "4318" ]; then
    host_api_prefix="ARCHWAY_API_URL=${api_url} "
    container_tour_env="-e ARCHWAY_API_URL=http://127.0.0.1:4318 "
  fi
  container_tour_cmd="docker compose exec -T ${container_tour_env}-e ARCHWAY_OWNER_KEY=\"\$ARCHWAY_OWNER_KEY\" app node examples/tour.ts"
  if [ "$PREBUILT" -eq 1 ]; then
    stop_cmd="docker compose -f docker-compose.prebuilt.yml down"
    container_tour_cmd="docker compose -f docker-compose.prebuilt.yml exec -T ${container_tour_env}-e ARCHWAY_OWNER_KEY=\"\$ARCHWAY_OWNER_KEY\" app node examples/tour.ts"
  fi
  if [ "$WITH_STOREFRONT" -eq 1 ]; then
    stop_cmd="docker compose -f ${COMPOSE_FILE} -f ${STOREFRONT_COMPOSE_FILE} down"
  fi

  if [ "$commerce_port" != "4318" ]; then
    tour_step="${host_api_prefix}node examples/tour.ts  # 5-second end-to-end \$0 order + Admin GraphQL verification (no pnpm install)"
  else
    tour_step="node examples/tour.ts                     # 5-second end-to-end \$0 order + Admin GraphQL verification (no pnpm install)"
  fi
  if [ "$ready_missing" -eq 0 ]; then
    tour_step="${tour_step}
     # No Node 26 on host? Run the tour inside the container instead:
     ${container_tour_cmd}"
  fi

  mcp_cmd="./scripts/quickstart.sh"
  if [ "$PREBUILT" -eq 1 ]; then
    mcp_cmd="${mcp_cmd} --prebuilt"
  fi
  if [ "$WITH_STOREFRONT" -eq 1 ]; then
    mcp_cmd="${mcp_cmd} --storefront"
  fi
  mcp_cmd="${mcp_cmd} --mcp"
  mcp_step="${mcp_cmd}     # print an MCP config for Claude Code, Cursor and Claude Desktop"
  if [ "$WITH_MCP" -eq 1 ]; then
    mcp_step="Paste the MCP config below into your agent client"
  fi

  storefront_cmd="./scripts/quickstart.sh --storefront"
  if [ "$PREBUILT" -eq 1 ]; then
    storefront_cmd="./scripts/quickstart.sh --prebuilt --storefront"
  fi
  storefront_host_cmd="${host_api_prefix}node examples/demo-storefront/server.ts"
  storefront_hint="${storefront_cmd}  # live Demo Storefront with GraphQL Wire inspector (or: ${storefront_host_cmd})"

  discovery_lines="  Discovery:            ${api_url}/
  GraphQL Playground:   ${api_url}/playground"
  if [ "$ready_missing" -eq 1 ]; then
    discovery_lines="  Discovery:            not available in this image tag
  GraphQL Playground:   not available in this image tag"
  fi

  storefront_summary_block=""
  if [ "$WITH_STOREFRONT" -eq 1 ]; then
    storefront_summary_block=$'\n'"  Demo Storefront:      ${storefront_url}  (live GraphQL Wire inspector)"
  fi

  owner_key_export="export ARCHWAY_OWNER_KEY=$(shell_single_quote "$owner_key")"

  if [ "$WITH_TOUR" -eq 1 ] && [ "$WITH_STOREFRONT" -eq 1 ]; then
    next_steps="  1. Open Demo Storefront:     ${storefront_url}  (live GraphQL Wire inspector)
  2. Open Merchant Admin:      ${admin_url}/sign-in
  3. Open GraphQL Playground:  ${api_url}/playground
  4. ${mcp_step}
  5. pnpm install --frozen-lockfile && pnpm doctor --demo"
  elif [ "$WITH_TOUR" -eq 1 ]; then
    next_steps="  1. Open Merchant Admin:      ${admin_url}/sign-in
  2. Open GraphQL Playground:  ${api_url}/playground
  3. ${mcp_step}
  4. pnpm install --frozen-lockfile && pnpm doctor --demo
  5. ${storefront_hint}"
  elif [ "$WITH_STOREFRONT" -eq 1 ]; then
    next_steps="  1. Open Demo Storefront:     ${storefront_url}  (live GraphQL Wire inspector)
  2. ${tour_step}
  3. pnpm install --frozen-lockfile && pnpm doctor --demo
  4. ${host_api_prefix}node examples/storefront-graphql/cart-checkout.ts
  5. ${mcp_step}"
  else
    next_steps="  1. ${tour_step}
  2. pnpm install --frozen-lockfile && pnpm doctor --demo
  3. ${host_api_prefix}node examples/storefront-graphql/cart-checkout.ts
  4. ${mcp_step}
  5. ${storefront_hint}"
  fi

  cat <<EOF

Archway Commerce is running.

${discovery_lines}${storefront_summary_block}
  Storefront GraphQL:   ${api_url}/api/${API_VERSION}/graphql.json
  Storefront token:     ${DEMO_STOREFRONT_TOKEN}  (public demo token)
  Admin GraphQL:        ${api_url}/admin/api/${API_VERSION}/graphql.json
  Merchant Admin:       ${admin_url}/sign-in
  Demo org ID:          ${DEMO_ORG_ID}
  Demo owner key:       ${owner_key}

Sign in to the Merchant Admin with the demo owner key (printed once and stored
only as a SHA-256 hash), or export it in your shell for the tour and Admin
examples:

  ${owner_key_export}

Next steps:
${next_steps}

EOF

  if [ "$WITH_MCP" -eq 1 ]; then
    print_mcp_config "$api_url" "$DEMO_ORG_ID" "$agent_key" "$REPO_ROOT"
    echo
  fi

  echo "Stop the stack: ${stop_cmd}"
}

if [ "${BASH_SOURCE[0]:-}" = "$0" ]; then
  main "$@"
fi
