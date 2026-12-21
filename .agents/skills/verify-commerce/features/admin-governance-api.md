# Admin Governance API

## Sub-features
- Identity check (`GET /admin/v1/me`)
- Shop reads (`GET /admin/v1/orgs/:orgId/products`, `/inventory`, `/orders`, `/manifest/actions`)
- Governed writes (`POST /admin/v1/orgs/:orgId/products`, `PATCH /admin/v1/orgs/:orgId/products/:productId`) with governance ledger recording and `Idempotency-Key` replay

## How to get to it (user POV)
An operator or admin app calls `/admin/v1/...` with `Authorization: Bearer <person-or-agent-key>`.

## Driving it with curl + psql
1. Read `orgId` and `ownerKey` from `${EVIDENCE_DIR}/seed.json`.
2. Verify identity:
   ```sh
   curl -sf "${VERIFY_URL}/admin/v1/me" -H "authorization: Bearer ${OWNER_KEY}" > "${EVIDENCE_DIR}/admin-me.json"
   ```
3. Create a product through governance with an `Idempotency-Key` and replay it to prove idempotency:
   ```sh
   curl -sf -X POST "${VERIFY_URL}/admin/v1/orgs/${ORG_ID}/products" \
     -H "authorization: Bearer ${OWNER_KEY}" \
     -H "content-type: application/json" \
     -H "Idempotency-Key: verify-create-1" \
     -d '{"title":"Verify Hat","handle":"verify-hat"}' > "${EVIDENCE_DIR}/admin-create-1.json"
   ```
4. Verify `base.cm__gov_requests` and `base.cm__outbox` recorded the governed action and queued `products/create`.

## Gotchas
- Always use a revocable person/agent key (`seed-minimal.ts` or `scripts/gov-keys.ts`). The legacy `ARCHWAY_ADMIN_TOKEN` is read-only unless explicitly configured and cannot approve governance requests.
- `PATCH` and `DELETE` admin routes require `expectedVersion` (stale versions return HTTP 409).
