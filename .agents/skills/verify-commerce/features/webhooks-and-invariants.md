# Webhooks and Invariants

## Sub-features
- Signed Stripe webhook verification (`POST /webhooks/stripe/:orgId`)
- Cron-gated delivery endpoints (`POST /internal/outbox/deliver`, `POST /internal/email/deliver`, `POST /internal/webhooks/deliver`)
- Read-only database money and stock invariant audit (`pnpm invariants`)

## How to get to it (user POV)
Stripe posts signed webhook events to `/webhooks/stripe/:orgId`; cron jobs call `/internal/...` with `Authorization: Bearer <CRON_SECRET>`; operators run `pnpm invariants` to verify zero money or stock discrepancies.

## Driving it with curl + node
1. Verify unsigned webhook requests are rejected (400/401/503):
   ```sh
   curl -s -o "${EVIDENCE_DIR}/webhook-unsigned.json" -w "%{http_code}\n" \
     -X POST "${VERIFY_URL}/webhooks/stripe/${ORG_ID}" \
     -H "content-type: application/json" -d '{}' > "${EVIDENCE_DIR}/webhook-unsigned.status"
   ```
2. Verify `/internal/ops/health` rejects missing bearer (401) and succeeds with `CRON_SECRET` (200):
   ```sh
   curl -sf "${VERIFY_URL}/internal/ops/health" -H "authorization: Bearer verify-cron-secret" > "${EVIDENCE_DIR}/ops-health.json"
   ```
3. Run `DATABASE_URL="${DATABASE_URL}" node scripts/check-invariants.ts` and confirm `all invariants hold` / `0 violation(s)`.

## Gotchas
- `POST /webhooks/stripe/:orgId` requires `STRIPE_WEBHOOK_SECRET` and a matching `stripe-signature` HMAC; full order-settlement webhook flows with a fake Stripe are exercised in `src/webhooks/stripe.test.ts` and `pnpm pressure --runs 1`.
