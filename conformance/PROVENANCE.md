# Provenance of conformance/

Written by `node scripts/conformance-provenance.ts` from git history and file contents (offline). 119 files. Each file takes the first group, in the order below, that matches it; the script fails on a file no group matches.

A commit alone is not evidence here. Each group names the script that writes it, the `source` the files carry, or the content that shows where they came from. "Reproduced" means the generator, rerun in a temp folder, writes the identical bytes.

[docs/data-provenance.md](../docs/data-provenance.md) classifies these files by license and lists the checks to make before redistribution.

| Origin | Files |
| --- | ---: |
| ours: code or doc | 44 |
| ours: hand-written | 44 |
| third-party: MIT | 1 |
| ours: script | 30 |
| derived: mock.shop | 0 |
| recorded: mock.shop | 0 |
| derived: Archway dev store | 0 |
| recorded: Archway dev store | 0 |

## Groups

### G1 provenance (1 file): ours: code or doc

- Evidence: Written by `scripts/conformance-provenance.ts`.
- Depends on it: none
- Public export: keep

### G2 runners, libs, docs (43 files): ours: code or doc

- Evidence: Source code, SQL and docs of this repository. Some embed third-party query text: `conformance/events/documents.ts` has Hydrogen's `HydrogenCartFragment` (MIT); `conformance/customer-account/build-fixtures.py` embeds query documents copied from vercel/shop and Shopify/hydrogen (see G7).
- Depends on it: the runners are the dependents of the fixture groups
- Public export: keep

### G3 storefront cases list (1 file): ours: hand-written

- Evidence: The case list `record.ts` sends (operation and variables). Handles and ids name mock.shop products.
- Depends on it: `conformance/record.ts`
- Public export: keep

### G3b storefront query corpus (1 file): third-party: MIT

- Evidence: MIT-licensed GraphQL query documents from `vercel/shop` and `@shopify/hydrogen` (see `THIRD_PARTY_NOTICES.md`) paired with our request variables (`cases.json` handles and synthetic cart/line placeholders). Contains zero recorded responses, zero recorded cart IDs/keys, zero query cost blocks, and zero Shopify CDN URLs.
- Depends on it: `src/catalog/query-count.test.ts`, `src/checkout/wave-c-sql-guards.test.ts`, `src/http/document-cache.test.ts`, `src/http/query-budget.test.ts`, `src/http/query-plan.test.ts`, `load/requests.ts`, `scripts/bench*`, `scripts/verify-hydrogen/report.ts`
- Public export: keep

### G4 discovery and subscriptions fixtures (12 files): ours: hand-written

- Evidence: Each file's `source` says hand-written from shopify.dev Storefront docs and checked against the group's `setup.sql`; values follow that SQL. The two `filters-collection*` files take filter id, label and input formats from a Shopify response quoted in a public forum post and the out-of-stock rule from events captures 003 and 019. Added in e103695e ("hand-written Shopify-shape fixtures") and b14999a7.
- Depends on it: `pnpm conformance:discovery`, `pnpm conformance:subscriptions`
- Public export: keep

### G5 ACP fixtures (5 files): ours: hand-written

- Evidence: Each file's `source` names the public ACP 2026-04-17 spec file it follows; bodies use `example.com` buyers and the seeded catalogue. Added in 3bf323b6.
- Depends on it: `pnpm conformance:acp`, `src/acp/acp.test.ts`
- Public export: keep

### G6 UCP fixtures (21 files): ours: hand-written

- Evidence: Each file's `source` names the public ucp.dev 2026-08-25 or shopify.dev agents page it follows; bodies are subset matchers with `example.com` and `.test` values. Added in a430ed01, 3bf323b6, 9d369b87, b333b23e, 14aa365b.
- Depends on it: `pnpm conformance:ucp`, `src/ucp/ucp.test.ts`
- Public export: keep

### G6b reference cases (3 files): ours: hand-written

- Evidence: Each file's `source` says it was authored by Archway from public documentation shapes (shopify.dev Storefront, Admin and Webhooks pages); amounts are worked by hand and the HMAC values were computed with openssl from a made-up secret. No recorded Shopify response, id or domain.
- Depends on it: `node conformance/reference/run.ts`, `scripts/verify/suites/contract.ts`
- Public export: keep

### G7 customer-account fixtures (23 files): ours: script

- Evidence: Rerunning `conformance/customer-account/build-fixtures.py` offline reproduces all 23 files byte for byte (column Reproduced). Responses are hand-written (the script says no real customer was recorded; values like `shop.example`, Ada Lovelace). The `query` of 19 files is copied from vercel/shop or Shopify/hydrogen (`source` key): third-party text under the MIT License (for vercel/shop, per its upstream LICENSE read on 2026-12-14; see `THIRD_PARTY_NOTICES.md`).
- Depends on it: `pnpm conformance:customer-account`, `src/http/document-cache.test.ts`, `scripts/bench-graphql-documents.ts`
- Public export: keep

### G8 gift-card cart fixtures (7 files): ours: script

- Evidence: Rerunning `conformance/cart/build-gift-card-fixtures.py` offline reproduces these 7 files byte for byte. Its header: hand-written in the 2026-10 schema's shape because mock.shop has no gift cards. Variant id is a mock.shop id the seed loads.
- Depends on it: `conformance/cart/flow.ts` (CI), `scripts/verify-hydrogen/proxy.test.ts`
- Public export: keep

### G9 delivery cart fixtures edited from the recorded session (0 files): derived: mock.shop

- Evidence: Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).
- Depends on it: `conformance/cart/flow.ts` when `ARCHWAY_ORACLE_DIR` is set
- Public export: extracted to private oracle

### G10 derived VariantSelectedOptions (0 files): derived: mock.shop

- Evidence: Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).
- Depends on it: `pnpm conformance` when `ARCHWAY_ORACLE_DIR` is set
- Public export: extracted to private oracle

### G11 mock.shop recordings (0 files): recorded: mock.shop

- Evidence: Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).
- Depends on it: `pnpm conformance`, `conformance/cart/flow.ts`, `scripts/pilot-store/catalogue.ts` when `ARCHWAY_ORACLE_DIR` is set
- Public export: extracted to private oracle

### G12 events capture edited from capture 098 (0 files): derived: Archway dev store

- Evidence: Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).
- Depends on it: `pnpm conformance:events` when `ARCHWAY_ORACLE_DIR` is set
- Public export: extracted to private oracle

### G13 events captures (0 files): recorded: Archway dev store

- Evidence: Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).
- Depends on it: `pnpm conformance:events` when `ARCHWAY_ORACLE_DIR` is set
- Public export: extracted to private oracle

### G14 events seed images (0 files): recorded: Archway dev store

- Evidence: Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).
- Depends on it: `scripts/shopify-events/seed-engine.ts` when `ARCHWAY_ORACLE_DIR` is set
- Public export: extracted to private oracle

### G15 other hand-written fixtures (2 files): ours: hand-written

- Evidence: Small hand-written documents (an orders/create body with three fields; a departures manifest). No Shopify text, ids or domains.
- Depends on it: `src/events/order-delivery.test.ts`, `src/fulfillment/departures.test.ts`
- Public export: keep

## Files

Commit is the one that added the file (short hash, date). Markers are what the content shows.

| File | Group | Added in | Markers |
| --- | --- | --- | --- |
| `COVERAGE.md` | G2 | f93e4871 2026-12-05 | mock.shop text |
| `PROVENANCE.md` | G1 | this file |  |
| `acp/README.md` | G2 | 3bf323b6 2026-12-07 |  |
| `acp/fixtures/01-discovery.json` | G5 | 3bf323b6 2026-12-07 |  |
| `acp/fixtures/02-feed.json` | G5 | 3bf323b6 2026-12-07 |  |
| `acp/fixtures/03-checkout-create-and-update.json` | G5 | 3bf323b6 2026-12-07 |  |
| `acp/fixtures/04-delegate-payment-and-complete.json` | G5 | 3bf323b6 2026-12-07 |  |
| `acp/fixtures/05-cancel-errors-and-idempotency.json` | G5 | 3bf323b6 2026-12-07 |  |
| `acp/lib.ts` | G2 | 3bf323b6 2026-12-07 |  |
| `acp/run.ts` | G2 | 3bf323b6 2026-12-07 |  |
| `admin-graphql/run.ts` | G2 | 72a13975 2026-12-07 |  |
| `admin-graphql/tier-one.ts` | G2 | 6a5899cb 2026-12-10 |  |
| `cart/build-gift-card-fixtures.py` | G2 | 2e09c96b 2026-12-06 | mock.shop text |
| `cart/flow.ts` | G2 | 9829e9b4 2026-12-05 | mock.shop text |
| `cart/server.ts` | G2 | 9829e9b4 2026-12-05 |  |
| `cases.json` | G3 | f93e4871 2026-12-05 |  |
| `customer-account/build-fixtures.py` | G2 | 0c3d63c2 2026-12-06 |  |
| `customer-account/fixtures/01-customerUpdate--vercel-shop.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/02-CustomerUpdate--skeleton.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/03-getCustomerProfile--vercel-shop.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/04-getCustomerAddresses--vercel-shop--none.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/05-CustomerDetails--skeleton--none.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/06-customerAddressCreate--vercel-shop--default.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/07-customerAddressCreate--skeleton.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/08-customerAddressCreate--userErrors.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/09-getCustomerAddresses--vercel-shop.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/10-CustomerDetails--skeleton.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/11-customerAddressUpdate--vercel-shop.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/12-customerAddressUpdate--skeleton.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/13-customerAddressDelete--default-refused.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/14-customerAddressDelete--skeleton.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/15-getCustomerOrders--vercel-shop.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/16-CustomerOrders--skeleton.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/17-getCustomerOrder--vercel-shop.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/18-Order--skeleton.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/19-getCustomerOrder--unknown-id.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/20-customerEmailMarketingSubscribe.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/21-customerEmailMarketingUnsubscribe.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/22-openid-configuration.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/fixtures/23-jwks.json` | G7 | 0c3d63c2 2026-12-06 | Reproduced |
| `customer-account/run.ts` | G2 | 0c3d63c2 2026-12-06 |  |
| `discovery.ts` | G2 | e103695e 2026-12-06 | mock.shop text |
| `discovery/filters-collection-tag-active.json` | G4 | e103695e 2026-12-06 | mock.shop text |
| `discovery/filters-collection.json` | G4 | e103695e 2026-12-06 | mock.shop text |
| `discovery/menu-missing.json` | G4 | e103695e 2026-12-06 |  |
| `discovery/menu.json` | G4 | e103695e 2026-12-06 |  |
| `discovery/metafields.json` | G4 | e103695e 2026-12-06 |  |
| `discovery/metaobject.json` | G4 | e103695e 2026-12-06 |  |
| `discovery/metaobjects.json` | G4 | e103695e 2026-12-06 |  |
| `discovery/setup.sql` | G2 | e103695e 2026-12-06 |  |
| `discovery/shop-brand.json` | G4 | e103695e 2026-12-06 |  |
| `discovery/teardown.sql` | G2 | e103695e 2026-12-06 |  |
| `discovery/url-redirects-none.json` | G4 | e103695e 2026-12-06 |  |
| `discovery/url-redirects.json` | G4 | e103695e 2026-12-06 |  |
| `events/DIFF.md` | G2 | 0e2c116e 2026-12-06 |  |
| `events/allowances.ts` | G2 | 88d8f4c1 2026-12-06 |  |
| `events/cases.ts` | G2 | 0e2c116e 2026-12-06 |  |
| `events/documents.ts` | G2 | 0e2c116e 2026-12-06 |  |
| `events/lib/compare.ts` | G2 | 0e2c116e 2026-12-06 |  |
| `events/lib/normalise.ts` | G2 | 0e2c116e 2026-12-06 |  |
| `events/lib/refs.ts` | G2 | 0e2c116e 2026-12-06 |  |
| `events/run.ts` | G2 | 0e2c116e 2026-12-06 |  |
| `events/subscriber-fixtures/orders-create.json` | G15 | d0b4c72d 2026-12-07 |  |
| `fields.mjs` | G2 | 9829e9b4 2026-12-05 |  |
| `fixtures/Cart--2ae19a5263.json` | G8 | 2e09c96b 2026-12-06 | Reproduced |
| `fixtures/CartCreate--3dc36b2026.json` | G8 | e2d14611 2026-12-06 | Reproduced |
| `fixtures/CartCreate--8b42c9b010.json` | G8 | 2e09c96b 2026-12-06 | Reproduced |
| `fixtures/CartGiftCardCodesAdd--ef27580117.json` | G8 | 2e09c96b 2026-12-06 | Reproduced |
| `fixtures/CartGiftCardCodesRemove--cb66ed5cba.json` | G8 | 2e09c96b 2026-12-06 | Reproduced |
| `fixtures/CartGiftCardCodesUpdate--0ba493d352.json` | G8 | 2e09c96b 2026-12-06 | Reproduced |
| `fixtures/CartGiftCardCodesUpdate--2fc4725078.json` | G8 | 2e09c96b 2026-12-06 | Reproduced |
| `fulfillment/departures.json` | G15 | 0f2feaf6 2026-12-06 |  |
| `lib/country.ts` | G2 | d028764e 2026-12-07 |  |
| `lib/diff.ts` | G2 | 9829e9b4 2026-12-05 |  |
| `lib/evidence.test.ts` | G2 | 78f31249 2026-12-31 |  |
| `lib/evidence.ts` | G2 | 78f31249 2026-12-31 |  |
| `lib/image-urls.ts` | G2 | cd9190d4 2026-12-05 |  |
| `lib/oracle.ts` | G2 | f28433ab 2026-12-20 |  |
| `lib/policy-allowance.test.ts` | G2 | 7309bf67 2026-12-11 |  |
| `lib/policy-allowance.ts` | G2 | 7309bf67 2026-12-11 |  |
| `lib/storefront-documents.ts` | G2 | f93e4871 2026-12-05 |  |
| `record.ts` | G2 | f93e4871 2026-12-05 | mock.shop text |
| `reference/cases/cart-discount-gift-card-tender.json` | G6b | 78f31249 2026-12-31 |  |
| `reference/cases/partial-fulfillment-refund-quantities.json` | G6b | 78f31249 2026-12-31 |  |
| `reference/cases/webhook-envelope-hmac.json` | G6b | 78f31249 2026-12-31 |  |
| `reference/run.test.ts` | G2 | 78f31249 2026-12-31 |  |
| `reference/run.ts` | G2 | 78f31249 2026-12-31 |  |
| `run.test.ts` | G2 | ccc641e3 2027-01-01 |  |
| `run.ts` | G2 | 9829e9b4 2026-12-05 | mock.shop text |
| `storefront-queries.json` | G3b | f28433ab 2026-12-20 | path 2026-07 |
| `subscriptions.ts` | G2 | b14999a7 2026-12-06 | mock.shop text |
| `subscriptions/product-no-plans.json` | G4 | b14999a7 2026-12-06 |  |
| `subscriptions/product-plans.json` | G4 | b14999a7 2026-12-06 |  |
| `subscriptions/setup.sql` | G2 | b14999a7 2026-12-06 |  |
| `subscriptions/teardown.sql` | G2 | b14999a7 2026-12-06 |  |
| `ucp/README.md` | G2 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/01-initialize.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/02-search.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/03-search-pagination.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/04-search-filters.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/05-lookup.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/06-get-product.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/07-cart-create.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/08-cart-update-replaces.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/09-cart-cancel.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/10-profile-required.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/11-checkout-lifecycle.json` | G6 | 3bf323b6 2026-12-07 |  |
| `ucp/fixtures/12-no-stock-leak.json` | G6 | a430ed01 2026-12-06 |  |
| `ucp/fixtures/13-ask.json` | G6 | 14aa365b 2026-12-07 |  |
| `ucp/fixtures/13-checkout-complete-and-order.json` | G6 | 3bf323b6 2026-12-07 |  |
| `ucp/fixtures/14-checkout-escalation-handoff.json` | G6 | 3bf323b6 2026-12-07 |  |
| `ucp/fixtures/14-locations.json` | G6 | b333b23e 2026-12-07 |  |
| `ucp/fixtures/15-checkout-cancel-and-errors.json` | G6 | 3bf323b6 2026-12-07 |  |
| `ucp/fixtures/15-order.json` | G6 | 9d369b87 2026-12-07 |  |
| `ucp/fixtures/16-signature.json` | G6 | 9d369b87 2026-12-07 |  |
| `ucp/fixtures/17-discovery.json` | G6 | 9d369b87 2026-12-07 |  |
| `ucp/fixtures/18-customer-mcp.json` | G6 | 9d369b87 2026-12-07 |  |
| `ucp/lib.ts` | G2 | a430ed01 2026-12-06 |  |
| `ucp/run.ts` | G2 | a430ed01 2026-12-06 |  |
