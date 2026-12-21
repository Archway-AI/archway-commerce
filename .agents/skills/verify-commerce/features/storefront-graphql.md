# Storefront GraphQL API

## Sub-features
- Shop metadata (`shop { name paymentSettings { currencyCode } }`)
- Product catalog listing and variant pricing (`products(first: 10)`)
- Cart creation and line-item totals (`cartCreate`, `cartLinesAdd`, `cart`)

## How to get to it (user POV)
A storefront sends `POST /api/2026-10/graphql.json` with `X-Shopify-Storefront-Access-Token: <token>` and a JSON `{ query, variables }` body.

## Driving it with curl + psql
1. Read `storefrontToken` and `variantGid` from `${EVIDENCE_DIR}/seed.json`.
2. Query products:
   ```sh
   curl -sf -X POST "${VERIFY_URL}/api/2026-10/graphql.json" \
     -H "content-type: application/json" \
     -H "X-Shopify-Storefront-Access-Token: ${TOKEN}" \
     -d '{"query":"{ products(first: 5) { nodes { id handle title variants(first: 5) { nodes { id title price { amount currencyCode } availableForSale } } } } }"}' \
     > "${EVIDENCE_DIR}/products.json"
   ```
3. Create a cart with 2 units of the seeded variant:
   ```sh
   curl -sf -X POST "${VERIFY_URL}/api/2026-10/graphql.json" \
     -H "content-type: application/json" \
     -H "X-Shopify-Storefront-Access-Token: ${TOKEN}" \
     -d "{\"query\":\"mutation { cartCreate(input: { lines: [{ merchandiseId: \\\"${VARIANT_GID}\\\", quantity: 2 }] }) { cart { id checkoutUrl cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } } } userErrors { field message code } } }\"}" \
     > "${EVIDENCE_DIR}/cart-create.json"
   ```
4. Verify side effects in Postgres (`base.cm__carts` and `base.cm__cart_lines`) and run `node scripts/check-invariants.ts`:
   ```sh
   psql "${DATABASE_URL}" -c "SELECT id, status, version FROM base.cm__carts;" > "${EVIDENCE_DIR}/db-carts.txt"
   node scripts/check-invariants.ts > "${EVIDENCE_DIR}/invariants.txt"
   ```

## Gotchas
- The API version in the path must be `2026-10` (other versions answer HTTP 404 via `src/http/api-version.ts`).
- `seed-minimal.ts` creates 1 product (`verify-tee`, $25.00 USD, 10 on hand). Use `pnpm seed` if you need multi-collection/search/policy fixtures from `mock.shop`.
