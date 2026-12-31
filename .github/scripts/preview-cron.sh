#!/usr/bin/env bash
# Calls every cron route of vercel.json on the preview API the way Vercel Cron would, because Vercel runs cron only on production deployments
# and this API is preview only (src/ops/cron-coverage.test.ts holds this list to vercel.json). Exit 1 when any call is not 2xx, when the sweep
# lists a paid checkout that has no order, when the sweep could not settle a checkout, when the tax sweep could not record or reverse a sale's
# Stripe Tax, or when a delivery route (outbox, email, webhooks, server events) reports a failed row. The webhook route answers 503 while
# ARCHWAY_WEBHOOK_KEY is not set on the preview; that is a warning, not a failure.
# Every route is called even when an earlier one fails.
# Needs PREVIEW_API_URL (a well-formed https:// origin), CRON_SECRET and VERCEL_AUTOMATION_BYPASS_SECRET_API.
# Optional PREVIEW_API_ALLOWED_ORIGIN pins PREVIEW_API_URL to one exact https:// origin before any credential is sent.
# The log gets only the route, the HTTP status and counts. A response body is never printed (the sweep's `paid` list holds session ids,
# and an order page opens for anyone who has one). The secrets go to curl in a mode 600 file, never in an argument, because arguments are
# readable by other processes and are written into logs.
set -u
set +x

missing=0
for name in PREVIEW_API_URL CRON_SECRET VERCEL_AUTOMATION_BYPASS_SECRET_API; do
  if [ -z "${!name:-}" ]; then echo "::error::$name is not set" >&2; missing=1; fi
done
[ "$missing" = 0 ] || exit 1

validate_https_origin() {
  local raw="$1" name="$2"
  case "$raw" in
    ""|*[[:space:]]*|*$'\n'*|*$'\r'*)
      echo "::error::$name must be a well-formed https:// origin with no path, query, fragment, credentials, or whitespace" >&2
      return 1
      ;;
  esac
  if [[ ! "$raw" =~ ^https://([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(:([1-9][0-9]{0,4}))?$ ]]; then
    echo "::error::$name must be a well-formed https:// origin with no path, query, fragment, credentials, or whitespace" >&2
    return 1
  fi
  local host_port="${raw#https://}"
  local host="${host_port%%:*}"
  local lower_host
  lower_host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
  case "$lower_host" in
    localhost|*.localhost|127.*|0.0.0.0)
      echo "::error::$name must not target a loopback host" >&2
      return 1
      ;;
  esac
  local port="${BASH_REMATCH[5]:-}"
  if [ -n "$port" ] && [ "$port" -gt 65535 ]; then
    echo "::error::$name port must be between 1 and 65535" >&2
    return 1
  fi
  return 0
}

base="${PREVIEW_API_URL%/}"
validate_https_origin "$base" "PREVIEW_API_URL" || exit 1

if [ -n "${PREVIEW_API_ALLOWED_ORIGIN:-}" ]; then
  allowed="${PREVIEW_API_ALLOWED_ORIGIN%/}"
  validate_https_origin "$allowed" "PREVIEW_API_ALLOWED_ORIGIN" || exit 1
  if [ "$base" != "$allowed" ]; then
    echo "::error::PREVIEW_API_URL must match PREVIEW_API_ALLOWED_ORIGIN" >&2
    exit 1
  fi
fi

# curl's config file reads a double-quoted value with backslash escapes, so a secret with these characters would change the header.
for name in CRON_SECRET VERCEL_AUTOMATION_BYPASS_SECRET_API; do
  case "${!name}" in
    *'"'*|*'\'*|*$'\n'*|*$'\r'*) echo "::error::$name has a character this script cannot pass safely (a quote, a backslash or a line break)" >&2; exit 1 ;;
  esac
done

tmp=$(mktemp)
cfg=$(mktemp)
trap 'rm -f "$tmp" "$cfg"' EXIT
chmod 600 "$cfg"
printf 'header = "Authorization: Bearer %s"\nheader = "x-vercel-protection-bypass: %s"\n' "$CRON_SECRET" "$VERCEL_AUTOMATION_BYPASS_SECRET_API" > "$cfg"
failed=0
last_status=000

# The counts the log may show. Arrays (the sweep's `paid` and `unresolved` lists hold session ids) are shown as their length.
COUNTS='if type == "object" then with_entries(select(.key | IN("released","closed","paid","unresolved","differences","announced","claimed","delivered","sent","skipped","failed","fannedOut","gone","removed","configured","examined","found","queued","sales","refunds","made","pruned","deferred")))
  | to_entries | map("\(.key)=\(if (.value | type) == "array" then (.value | length) elif (.value | type) == "number" then .value else "?" end)") | join(" ") else "unexpected body" end'

# call <path>: prints the route, the status and the counts; the body is left in $tmp; returns 1 unless the status is 2xx.
call() {
  local path=$1 status
  # No -L: a redirect must not carry the secrets to another place. -K takes the headers from the file.
  status=$(curl -q -sS --proto '=https' --max-time 60 -o "$tmp" -w '%{http_code}' -K "$cfg" "$base$path") || status=000
  last_status=$status
  case "$status" in
    2??) echo "$path -> $status $(jq -r "$COUNTS" "$tmp" 2>/dev/null || echo 'body is not JSON')" ;;
    *) echo "$path -> $status" ;;
  esac
  case "$status" in 2??) return 0 ;; *) return 1 ;; esac
}

if call /internal/cron/replay-stripe-events; then
  if ! jq -e '(.deadLettered == 0 and .failed == 0) or (.shops | type == "array" and all(.[]; .result.deadLettered == 0 and .result.failed == 0))' "$tmp" >/dev/null 2>&1; then
    echo "::error::Stripe replay reported a failed or dead-lettered receipt or an unexpected response" >&2
    failed=1
  fi
else
  failed=1
fi
if call /internal/cron/sync-tracking; then
  if ! jq -e 'def ok: .failed == 0 and (.recorded | type == "number"); ok or (.shops | type == "array" and all(.[]; .result | ok))' "$tmp" >/dev/null 2>&1; then
    echo "::error::Tracking sync failed or returned an unexpected response" >&2
    failed=1
  fi
else
  failed=1
fi
if call /internal/cron/sweep-checkouts; then
  # Fails closed: a body without these fields is a failure, not a pass.
  if ! jq -e '(.paid | type == "array" and length == 0) and (.unresolved | type == "number" and . == 0)' "$tmp" >/dev/null 2>&1; then
    echo "::error::the sweep found a paid checkout with no order, could not settle a checkout, or answered in an unexpected shape" >&2
    failed=1
  fi
else
  failed=1
fi
# The tax sweep answers 200 with a count of the sales and refunds it could not catch up; fails closed on a body without it.
if call /internal/cron/sweep-tax; then
  if ! jq -e '.failed | type == "number" and . == 0' "$tmp" >/dev/null 2>&1; then
    echo "::error::the tax sweep could not record or reverse a sale's Stripe Tax, or answered in an unexpected shape" >&2
    failed=1
  fi
else
  failed=1
fi
# The daily Stripe reconcile compares each shop at most once in 20 hours and always reports the latest result, so this 30-minute caller sees a difference
# until the next comparison shows it gone. `differences` is what Stripe and the order tables disagree on; `failed` is the shops it could not compare.
if call /internal/cron/reconcile-stripe; then
  if ! jq -e '(.differences | type == "number" and . == 0) and (.failed | type == "number" and . == 0)' "$tmp" >/dev/null 2>&1; then
    echo "::error::the Stripe reconcile found differences between Stripe and the orders, could not compare a shop, or answered in an unexpected shape" >&2
    failed=1
  fi
else
  failed=1
fi
# Scheduled publishing announces each item whose publish time has passed; `failed` is the announcements that could not be queued.
if call /internal/cron/publish-scheduled; then
  if ! jq -e '(.announced | type == "number") and (.failed | type == "number" and . == 0)' "$tmp" >/dev/null 2>&1; then
    echo "::error::scheduled publishing could not announce an item, or answered in an unexpected shape" >&2
    failed=1
  fi
else
  failed=1
fi
# Scheduled store backups make one snapshot per shop whose schedule is due (the schedule row is the claim, so this caller makes none twice);
# `failed` is the snapshots that could not be made. Fails closed on a body without the counts.
if call /internal/cron/store-backups; then
  if ! jq -e '(.made | type == "number") and (.failed | type == "number" and . == 0)' "$tmp" >/dev/null 2>&1; then
    echo "::error::scheduled store backups could not make a snapshot, or answered in an unexpected shape" >&2
    failed=1
  fi
else
  failed=1
fi
# Bulk operations: the worker runs queued bulk queries and mutations. An operation that ends `failed` is the caller's (a lost scope, a bad line), not
# the route's, so only the answer's shape decides; the route itself failing does.
if call /internal/cron/bulk-operations; then
  if ! jq -e '(.processed | type == "number") and (.failed | type == "number")' "$tmp" >/dev/null 2>&1; then
    echo "::error::/internal/cron/bulk-operations answered in an unexpected shape" >&2
    failed=1
  fi
else
  failed=1
fi
# A delivery route answers 200 even when some rows failed, so its failed count decides. Fails closed on a body without it.
for route in /internal/outbox/deliver /internal/email/deliver /internal/serverevents/dispatch /internal/cron/deliver-modules; do
  if call "$route"; then
    if ! jq -e 'if (.shops | type) == "array" then all(.shops[]; .status == 200 and .result.failed == 0) else .failed == 0 end' "$tmp" >/dev/null 2>&1; then
      echo "::error::$route reported a failed delivery, or answered in an unexpected shape" >&2
      failed=1
    fi
  else
    failed=1
  fi
done

# Webhook deliveries to apps: the route needs ARCHWAY_WEBHOOK_KEY. A preview without it answers 503, which is reported but does not fail the run.
if call /internal/webhooks/deliver; then
  if ! jq -e '.failed | type == "number" and . == 0' "$tmp" >/dev/null 2>&1; then
    echo "::error::/internal/webhooks/deliver reported a failed delivery, or answered in an unexpected shape" >&2
    failed=1
  fi
elif [ "$last_status" = "503" ]; then
  echo "::warning::/internal/webhooks/deliver answered 503: ARCHWAY_WEBHOOK_KEY is not set on the preview, so app webhooks are not delivered there" >&2
else
  failed=1
fi

# Abandoned-checkout reminders: the route only queues rows (the email route sends them), and answers {enabled: false} while the setting is off.
if ! call /internal/abandoned/queue || ! jq -e '(.queued | type) == "number"' "$tmp" >/dev/null 2>&1; then
  failed=1
fi

# Exchange rates for markets: stores a rate only when the newest is old, and answers {enabled: false} while no rates source is wired in.
if ! call /internal/markets/refresh-rates || ! jq -e '(.stored | type) == "number" and (.failed == 0)' "$tmp" >/dev/null 2>&1; then
  failed=1
fi

# Outcomes Base has not been told (base mode): sends the due ones, with backoff. Answers {enabled: false} in standalone mode. A refusal from Base is on the
# row for an operator and does not fail the run; only a wrong answer shape does.
if ! call /internal/governance/deliver-outcomes || ! jq -e '(.claimed | type) == "number" and (.retrying | type) == "number"' "$tmp" >/dev/null 2>&1; then
  failed=1
fi

exit "$failed"
