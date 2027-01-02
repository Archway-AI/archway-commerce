# Release verification evidence

This reference defines the four-tier release evidence model for Archway Commerce, lists the emitted release verification artifacts, specifies every reproducible command per tier, and provides the 11-step merchant rehearsal checklist.

Offline and local PostgreSQL 18 runs do not prove live vendor behavior. Live Stripe, Stripe Tax, PayPal Complete Payments, and Braintree sandbox runs execute only when an operator supplies sandbox credentials and archives the redacted output for that exact release commit SHA. Evidence collected on an ancestor commit does not qualify a later commit.

## Four-tier release evidence model

Every release separates verification into four distinct tiers. Each tier answers a different question and fails closed when its required checks are missing or fail.

| Tier | Scope | What it proves | Primary commands |
| --- | --- | --- | --- |
| Tier 1. Offline provider matrix simulation | 21 in-process HTTP fake scenarios with a tax-code-honoring Stripe fake, public reference conformance, schema checks, CLI checks, loopback example tests, and static guardrails | Deterministic money, pricing Wasm, tax-code routing (`txcd_00000000` incurs zero simulated tax and exempt-line refunds reverse zero tax), webhook signatures, and API contract wiring with zero credentials | `node scripts/verify/stripe-sandbox-harness.ts --simulate`, `node conformance/reference/run.ts`, `pnpm verify fast` |
| Tier 2. PostgreSQL 18 integration and upgrade recovery | Throwaway and upgraded PostgreSQL 18 databases with forced tenant RLS (`commerce_app`), money invariants, reconciliation tests, the 22-scenario provider matrix (3 PostgreSQL-backed and 19 in-process), provider replay workers, and `pg_dump`/`pg_restore` backup restore | Forced tenant isolation, clean and populated pre-0946 schema upgrades over pending PayPal refund rows, `pg_dump`/`pg_restore` total and RLS parity with `runtime-proof.ts`, PostgreSQL-backed Stripe Tax and Braintree recovery regressions, and money and stock invariants (no live vendor APIs) | `pnpm verify money`, `pnpm verify db`, `pnpm verify release`, `node scripts/runtime-proof.ts` |
| Tier 3. Live provider sandbox qualification | Credentialed read-only sandbox probes, 9 Stripe test-mode API scenarios, separate operator-run end-to-end provider lifecycles (Stripe browser checkout, Stripe Tax, PayPal Complete Payments, Braintree), and complete-corpus Shopify oracle conformance | Automated commands prove read-only sandbox authentication and connectivity (`pnpm verify:sandboxes --deep`) and 9 Stripe test-mode API scenarios with separate PaymentIntents (`pnpm verify stripe-sandbox`). All 96 expected Storefront fixtures execute under strict qualification (`conformance/run.ts --require-complete-corpus` or `pnpm verify contract --strict-oracle`), with exact matches, shape-only comparisons, and accepted policy differences reported separately. Browser-completed Stripe Checkout and Elements sessions plus credentialed PayPal Complete Payments and Braintree end-to-end lifecycles require separate operator-run sandbox execution and archived receipts. | `pnpm verify:sandboxes --deep`, `pnpm verify stripe-sandbox`, `node examples/storefront-to-refund/index.ts --stripe-test`, `ARCHWAY_ORACLE_DIR=<dir> node conformance/run.ts --require-complete-corpus --manifest out/manifest.json`, `pnpm verify contract --strict-oracle` |
| Tier 4. Native multi-arch GHCR candidate verification and dual-arch anonymous pull | `verify-candidate` pulls candidate `linux/amd64` and `linux/arm64` digests on native runners before `publish`, `publish` asserts promoted manifest child digests equal the verified candidates, and `verify-prebuilt` runs `docker logout ghcr.io` on both `ubuntu-latest` (`linux/amd64`) and `ubuntu-24.04-arm` (`linux/arm64`) | Both architectures match verified candidate digests, pull anonymously from GHCR, boot PostgreSQL 18 with forced RLS, pass `scripts/runtime-proof.ts`, pass `examples/tour.ts --strict --refund` (verifying `REFUNDED`), pass `scripts/release-smoke.ts --with-refund --json` (verifying tender, debit, and `REFUNDED` agreement), and pass zero-warning `doctor --demo --json` | `.github/workflows/docker-publish.yml`, `node examples/tour.ts --strict --refund`, `node scripts/release-smoke.ts --admin-token "$ARCHWAY_OWNER_KEY" --with-refund --json` |

## Emitted release verification artifacts

Release verification writes five concrete artifacts tied to the tested commit SHA. Inspect these files and workflow summaries before promoting a release tag, and reject receipts whose `commit` does not equal the release commit.

| Artifact | Producer | Recorded contents |
| --- | --- | --- |
| `VERDICT.json` | `pnpm verify <suite>` via `scripts/verify/verdict.ts` (schema `1`) | `suite`, `runid`, `startedAt`, `finishedAt`, `git` (`sha` and `dirty`), `node`, `postgres`, `databases` (`created`, `dropped`, `kept`), `steps[]` (`suite`, `name`, `command`, `exitCode`, `durationMs`, `status`, `reason`, `required`, `log`), `overall` (`pass`, `fail`, or `incomplete`), and `exitCode`. |
| `REPORT.md` | `pnpm verify <suite>` via `scripts/verify/verdict.ts` | Redacted Markdown summary of passed, failed, and skipped step counts, the per-step results table, failing log tails, and rerun commands. |
| `provider-matrix.json` | `node scripts/verify/stripe-sandbox-harness.ts --simulate --out <file>` and `pnpm verify money` (`archway.provider-matrix/v1`) | `schema`, `commit`, `generatedAt`, `backing` (`in-process` or `postgres+in-process`), `status`, `missing[]`, and `entries[]` (`commit`, `adapterVersion`, `provider`, `scenario`, `executedAt`, `terminalProviderState`, `finalLocalState`, `status`, `backing`). Refuses to write secret-shaped values. |
| `storefront-conformance-manifest-*.json` | `node conformance/run.ts --manifest <file>` and `pnpm verify contract` (`archway.conformance-manifest/v1`) | `schema`, `suite`, `commit`, `expectedFixtureCount` (`96`), `executedCount`, `exactMatches`, `shapeOnly`, `policyAllowances`, `failures`, `skips`, `oracleMode` (`optional`, `required`, or `required-complete`), `missingFixtures[]`, `failedFixtures[]`, `shapeOnlyFixtures[]`, and `policyAllowanceFixtures[]`. |
| `GITHUB_STEP_SUMMARY` | `.github/workflows/docker-publish.yml` (`publish-summary` job, gated on both `verify-prebuilt` legs) | Promoted image tag, `GITHUB_SHA`, confirmation that published manifest child digests match verified candidates, confirmation of anonymous GHCR pull on both `linux/amd64` and `linux/arm64` after `docker logout ghcr.io`, and both the published multi-arch OCI index digests and verified unwrapped `linux/amd64` and `linux/arm64` platform child digests for `ghcr.io/archway-ai/archway-commerce` and `ghcr.io/archway-ai/archway-commerce-admin`. |

`pnpm verify contract` also writes JSON conformance reports (`reference-conformance.json`, `storefront-conformance-shop-a.json`, `storefront-conformance-shop-b.json`, `storefront-conformance-manifest-shop-a.json`, `storefront-conformance-manifest-shop-b.json`, and `events-conformance.json`) inside the run output directory.

## Tier 1 offline checks without credentials

Run these commands from the repository root after `pnpm install --frozen-lockfile`. None of them requires PostgreSQL, network access, or vendor credentials.

| Check | Exact scope | Command |
| --- | --- | --- |
| Offline provider matrix | 21 required scenarios across Stripe (6), Stripe Tax (2), PayPal Complete Payments (6), and Braintree (7) against in-process fakes (`backing` is `in-process`), with the tax-code-honoring Stripe fake enforcing zero tax and zero refund tax reversal on `txcd_00000000` | `node scripts/verify/stripe-sandbox-harness.ts --simulate` |
| Public reference conformance | 3 rights-cleared Archway cases across 20 steps in `cart-discount-gift-card-tender.json`, `partial-fulfillment-refund-quantities.json`, and `webhook-envelope-hmac.json` | `node conformance/reference/run.ts` |
| Compatibility matrix currency | Verifies all 584 Query and Mutation root fields in [docs/compatibility-matrix.md](compatibility-matrix.md) against the executable schemas | `node scripts/generate-compatibility-matrix.ts --check` |
| Release smoke and tour tests | Offline loopback tests for `scripts/release-smoke.ts` (33 tests, verifying storefront tender, debit transaction, and post-refund `REFUNDED` checks), `examples/tour.ts` (12 tests, verifying post-refund `REFUNDED`), and `examples/storefront-graphql/cart-checkout.ts` (1 test) | `node --test scripts/release-smoke.test.ts scripts/tour.test.ts` |
| Three end-to-end example tests | 25 loopback contract tests for `examples/shopify-app-webhook-loop` (8 tests), `examples/storefront-to-refund` (14 tests, covering gift-card, synthetic Stripe webhook, and zero-extra-charge browser Stripe sandbox modes), and `examples/shopify-import-rehearsal` (3 tests, including real `archway.migration.v1` canonical NDJSON parser validation) | `node --test examples/shopify-app-webhook-loop/index.test.ts examples/storefront-to-refund/index.test.ts examples/shopify-import-rehearsal/index.test.ts` |
| CLI package tests | Unit, compiled `dist/` ESM packaging (`prepack`/`build`), and isolated `node_modules/@archway/commerce-cli` binary verification tests in `packages/cli/src/standalone.test.ts` | `pnpm --filter @archway/commerce-cli test` |
| Verification runner and conformance tests | Unit tests for `scripts/verify/stripe-sandbox-harness.ts`, `scripts/verify/provider-matrix-harness.ts`, `resolveDefaultBase()`, suite planners, conformance manifest gating, safety guards, and verdicts | `node --test scripts/verify/stripe-sandbox-harness.test.ts scripts/verify/suites/suites.test.ts scripts/verify/cli.test.ts scripts/verify/base-ref.test.ts scripts/verify/safety.test.ts scripts/verify/verdict.test.ts scripts/verify/db-lifecycle.test.ts conformance/run.test.ts conformance/lib/evidence.test.ts` |
| Typecheck and static guardrails | CI TypeScript compilation, migration safety, environment classification, money arithmetic baseline, and clean-export checks | `pnpm exec tsc -p tsconfig.ci.json` and `pnpm check:guardrails` |
| Fast verification suite | Runs typecheck, migration order, money arithmetic, and no-database unit tests with `DATABASE_URL` unset | `pnpm verify fast` |

### Offline provider matrix scenarios

`scripts/verify/provider-matrix-harness.ts` runs 21 required in-process scenarios and writes an `archway.provider-matrix/v1` JSON report when passed `--out <file>`. The runner fails closed when any required scenario is missing, fails, or writes a secret-shaped value.

- Stripe runs 6 scenarios. They are `manual-capture-partial`, `void-authorization`, `refund-partial-idempotent`, `decline-classified`, `lost-response-reconciles`, and `webhook-signature`.
- Stripe Tax runs 2 scenarios. They are `calculate-record-reverse` and `mixed-taxable-non-taxable-refund`. The mixed scenario verifies that `variants.taxable=false` resolves to `txcd_00000000` through `src/tax/product-tax-code.ts`, keeps the taxable sibling code on the wire, charges zero simulated tax on the exempt line, and reverses zero simulated tax when refunding the exempt line.
- PayPal Complete Payments runs 6 scenarios. They are `auto-capture-partial-refund`, `manual-capture-partial`, `void-and-expiry`, `lost-write-converges`, `webhook-verify-normalize`, and `address-agreement-and-pending-refund-failure`.
- Braintree runs 7 scenarios. They are `authorize-capture-refund`, `void-and-decline`, `three-d-secure-gate`, `lost-response-converges`, `webhook-verify-normalize`, `lost-settled-refund-recovers`, and `unrelated-external-refund-not-adopted`.

### Machine-generated compatibility matrix counts

Regenerate [docs/compatibility-matrix.md](compatibility-matrix.md) with `node scripts/generate-compatibility-matrix.ts` and verify freshness with `--check`.

| API | `implemented` | `conditionally_supported` | `explicitly_refused` | `schema_only` | Total |
| --- | --- | --- | --- | --- | --- |
| Storefront | 46 | 11 | 18 | 0 | 75 |
| Admin GraphQL | 370 | 85 | 0 | 0 | 455 |
| Customer Account | 21 | 2 | 31 | 0 | 54 |
| All APIs | 437 | 98 | 49 | 0 | 584 |

## Tier 2 PostgreSQL 18 integration and upgrade recovery

Point `DATABASE_URL` at a local loopback PostgreSQL 18 server. None of these commands requires Stripe, PayPal, or Braintree credentials.

- Set `DATABASE_URL` and run `node scripts/verify/stripe-sandbox-harness.ts --simulate --out <file>` to run all 22 provider matrix scenarios under `postgres+in-process` backing. Of the 22 scenarios, 3 run against throwaway PostgreSQL 18 databases (`stripe-tax/checkout-refund-postgres`, `braintree/lost-settled-refund-recovers`, and `braintree/unrelated-external-refund-not-adopted` against `braintreeGateway` and `pollBraintreeTransactions`), and the remaining 19 run in-process against HTTP fakes (6 Stripe, 2 Stripe Tax, all 6 PayPal Complete Payments, and 5 Braintree scenarios). Neither `--simulate` nor this matrix calls live vendor APIs.
- Run `pnpm verify money` to execute money, order, refund, return, taxability, Stripe Tax bounds and provider-reversal persistence (`src/tax/stripe-amount-bounds.test.ts`), PayPal async refund, Braintree refund recovery, `src/payments/reconciliation-api.test.ts`, and subscription tests, the 22-scenario provider matrix in `provider-matrix.json`, `src/money/property.test.ts`, and seeded database invariants against a throwaway PostgreSQL 18 database.
- Run `pnpm verify db` and `node scripts/runtime-proof.ts` to verify migration order against the auto-resolved base ref, migration idempotency, populated pre-0946 upgrade recovery of pending PayPal refunds, `pg_dump`/`pg_restore` backup-restoration total equality, forced tenant RLS under a least-privilege role, `runtime-proof.ts`, and zero money or stock invariant violations. When `pg_dump` or `pg_restore` is absent from `PATH`, the backup-restore step reports an explicit skip note (or fails closed when `ARCHWAY_RELEASE_QUALIFICATION=1`).
- Run `pnpm verify release` to run `fast`, `money`, `contract`, `db`, and `ui` (when Chromium is installed) and emit `VERDICT.json` and `REPORT.md`. `pnpm verify` resolves the migration base automatically from `--base`, `--base-ref`, or `VERIFY_BASE`, then the latest reachable previous `v[0-9]*` tag, then `origin/main`, then `main`. It fails early with an actionable message when none exists. Run `pnpm verify --list` to inspect all suite names.

## Tier 3 live provider sandbox qualification

These checks do not run in offline CI and fail closed when their required inputs are absent. Do not cite them as passed for a commit unless you ran them on that commit and archived the redacted output.

| Check | Required inputs | Behavior when inputs are absent | Command |
| --- | --- | --- | --- |
| Stripe L4 test-mode scenarios | `STRIPE_SECRET_KEY=sk_test_...`, `ARCHWAY_VALIDATION=<runid>`, network access, and local PostgreSQL 18 for the suite | Refuses to run with exit code 2 without sending a request. Refuses any `sk_live_` or `rk_live_` key in the environment or `.env`. | `pnpm verify stripe-sandbox` or `node scripts/verify/stripe-sandbox-harness.ts --scenario <name>` |
| Vendor sandbox connectivity and deep reads | Sandbox credentials per provider in the environment | Without flags, inspects variable names locally without calling vendors. `--check` and `--deep` (`scripts/verify-vendor-sandboxes.ts`) run read-only authentication and connectivity probes against configured sandboxes, refuse live credentials, and never create a charge, refund, label, or end-to-end provider lifecycle. | `pnpm verify:sandboxes`, `pnpm verify:sandboxes --check`, `pnpm verify:sandboxes --deep` |
| Recorded Shopify oracle conformance | Private oracle directory in `ARCHWAY_ORACLE_DIR` plus a seeded local engine | Direct runner (`node conformance/run.ts`) reports `SKIPPED` when `ARCHWAY_ORACLE_DIR` is unset, exits non-zero under `--require-oracle` when zero fixtures exist, and exits non-zero unless all 96 expected non-cart Storefront fixtures execute and pass when passed `--require-complete-corpus`, `--strict-oracle`, `CONFORMANCE_REQUIRE_COMPLETE=1`, or `ARCHWAY_RELEASE_QUALIFICATION=1`. Pass `--manifest <file>` to write the manifest directly. Verification wrapper (`pnpm verify contract`) translates `--strict-oracle`, `ARCHWAY_RELEASE_QUALIFICATION=1`, or `CONFORMANCE_REQUIRE_COMPLETE=1` into `--require-oracle` and `--require-complete-corpus` for both seeded shops and writes `storefront-conformance-manifest-shop-a.json` and `storefront-conformance-manifest-shop-b.json`. | `ARCHWAY_ORACLE_DIR=<dir> node conformance/run.ts --require-complete-corpus --manifest out/manifest.json` (or `--strict-oracle`), `ARCHWAY_ORACLE_DIR=<dir> pnpm verify contract --strict-oracle`, or `ARCHWAY_RELEASE_QUALIFICATION=1 pnpm verify contract` |

The 9 Stripe L4 test-mode scenarios in `scripts/verify/stripe-sandbox-harness.ts` are `checkout`, `apple-pay-domain`, `webhooks`, `edit-refund`, `disputes`, `subscriptions`, `tax-refund`, `recover`, and `giftcards`. Every created Stripe object carries `metadata.archway_validation=<runid>`. The `checkout` scenario opens and expires hosted and Elements sessions while testing card success, 3DS, and declines through separate PaymentIntents. For full browser-completed Checkout Session fulfillment without synthetic PaymentIntents, run `examples/storefront-to-refund/index.ts --stripe-test` with `STRIPE_SECRET_KEY=sk_test_...` and without `STRIPE_WEBHOOK_SECRET`, complete the printed Checkout URL in a browser, and verify that the created order references the completed session's PaymentIntent. Credentialed end-to-end lifecycles for PayPal Complete Payments and Braintree (authorization, capture, settlement, pending refund, retry, and recovery) and Stripe Tax mixed-cart live reversals are operator-driven sandbox runs and are not proved by `--simulate`, `pnpm verify:sandboxes --deep`, or `pnpm verify stripe-sandbox`.

## Tier 4 native multi-arch GHCR candidate verification

`.github/workflows/docker-publish.yml` builds candidate `linux/amd64` and `linux/arm64` digests for both the engine and Merchant Admin images on native runners (`ubuntu-latest` and `ubuntu-24.04-arm`). Before `publish` promotes the multi-arch manifest list, `verify-candidate` pulls each platform's candidate digests with workflow credentials (`packages: read`) on its native runner, confirms the image architecture, boots PostgreSQL 18 with forced tenant RLS, and runs `scripts/runtime-proof.ts`, `examples/tour.ts --strict --refund`, `scripts/release-smoke.ts --with-refund --json`, and `packages/cli/src/cli.ts doctor --demo`.

In `publish`, after `docker buildx imagetools create`, the workflow inspects every promoted tag with `docker buildx imagetools inspect --raw` and asserts that the published `linux/amd64` and `linux/arm64` child digests exactly equal the verified candidate digests.

After `publish` promotes the multi-arch tag, `verify-prebuilt` runs on both `ubuntu-latest` (`linux/amd64`) and `ubuntu-24.04-arm` (`linux/arm64`) with `docker logout ghcr.io` and no GHCR login step to verify anonymous OSS pulls and matching native image architectures. Both runners repeat the runtime proof, strict tour with `--refund`, release smoke, and zero-warning doctor checks. After both architecture legs pass, `publish-summary` writes the published multi-arch OCI index digest and both verified unwrapped platform child digests for both images, along with `GITHUB_SHA`, to `GITHUB_STEP_SUMMARY`.

Run the strict zero-key quickstart tour with refund cleanup against a booted candidate stack.

```sh
ARCHWAY_OWNER_KEY="$ARCHWAY_OWNER_KEY" node examples/tour.ts --strict --refund
```

`examples/tour.ts --strict --refund` validates Admin credentials before creating an order, fails closed when `/ready` does not answer HTTP 200 with `ok=true`, verifies explicit POST confirmation, receipt order number extraction, and Admin GraphQL `PAID` agreement, refunds the demo order back to `DEMO-GIFT-CARD-2026`, and verifies that the order transitions to `displayFinancialStatus = "REFUNDED"`.

Run the strict release smoke with refund verification against the booted candidate stack.

```sh
node scripts/release-smoke.ts --admin-token "$ARCHWAY_OWNER_KEY" --with-refund --json
```

`scripts/release-smoke.ts` fails closed on `/health`, `/ready`, discovery API version currency, `/playground`, and the Admin UI. It then verifies Storefront catalog selection, cart creation, `WELCOME10`, `DEMO-GIFT-CARD-2026` applied currency and amount agreement with the created order total and gift-card debit transaction, zero-balance GET review with a signed confirmation token, POST confirmation, receipt order number extraction, exact Admin GraphQL order lookup with `PAID`, and `refundCreate` with `@idempotent(key: $key)`, matching currency, exact refunded minor units, restored gift-card balance, and terminal `displayFinancialStatus = "REFUNDED"`.

Run the three end-to-end developer and migration examples against the disposable demo shop.

```sh
ARCHWAY_WEBHOOKS_ALLOW_HTTP=1 node examples/shopify-app-webhook-loop/index.ts
node examples/storefront-to-refund/index.ts
node examples/shopify-import-rehearsal/index.ts
```

## Eleven-step merchant rehearsal checklist

Before migrating an operating Shopify store, run this complete 11-step rehearsal on a disposable staging shop configured with your target payment, tax, and shipping sandboxes. Archive the redacted `VERDICT.json`, `REPORT.md`, and `provider-matrix.json` outputs before switching traffic.

| Step | Rehearsal action | Verification command or workflow | Pass criterion |
| --- | --- | --- | --- |
| 1 | Install and configure a store | Run `./scripts/quickstart.sh --prebuilt` (or deploy [deploy/vps](../deploy/vps/README.md) or [deploy/render](../deploy/render/README.md)), run `node scripts/runtime-proof.ts`, and run `pnpm archway doctor`. | `/health` and `/ready` return HTTP `200`, `runtime-proof.ts` proves forced RLS under `commerce_app`, and `archway doctor` reports zero errors. |
| 2 | Import a representative Shopify catalog and historical orders | Run `node examples/shopify-import-rehearsal/index.ts` on staging, then run `node scripts/import-shopify/cli.ts` against your store export. | Imported product counts, variant counts, inventory levels, historical order totals, and historical refunded totals match source fixtures to the exact cent, and imported customers move from `DISABLED` to `INVITED`. |
| 3 | Configure payments, taxes, shipping, and notifications | Save per-shop sandbox credentials under Merchant Admin **Settings > Archway Commerce > Payment provider credentials**, then configure **Settings > Payments**, **Settings > Taxes and duties**, **Settings > Shipping and delivery**, and **Settings > Notifications**. Verify cron scheduling per [deploy/render/README.md](../deploy/render/README.md#run-scheduled-jobs). | Provider capability checks show supported routes, test connections succeed, and `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` live loopback or HTTPS webhook verification passes. |
| 4 | Sell physical and digital products | Place one order containing a shippable physical variant and one containing a non-shippable digital variant through Storefront GraphQL and hosted checkout. | Physical order creates an open fulfillment order with a validated shipping address. Digital order skips shipping requirements and completes cleanly. |
| 5 | Complete discounted taxable and exempt purchases | Create a cart with one taxable variant (`taxable=true`), one exempt variant (`taxable=false`, mapped to `txcd_00000000`), and a targeted discount code, then complete checkout under Stripe Tax. | Ordinary one-time checkouts send exact Wasm net-line amounts to Stripe Checkout, the taxable line incurs tax, the exempt line incurs zero tax, and Wasm, Stripe receipt, order lines, and tax liability report agree to the cent. Discounted Stripe Tax subscriptions net-price one-time lines directly when discounts apply only to one-time items, permit exact proportional discounts across priced lines (including on mixed-taxability carts) and uniform proportional coupons on homogeneous-tax recurring items without first-invoice shipping distortion, and refuse targeted discounts on mixed-taxability carts or recurring items before calling Stripe. |
| 6 | Redeem gift cards and store credit | Run `node examples/storefront-to-refund/index.ts` (zero-balance gift card) and place a split-tender order combining store credit or gift card with a test card. | Opening `checkoutUrl` via GET never spends stored value. Explicit POST confirmation commits the balance once and records exact tender allocations. |
| 7 | Partially fulfill an order | Fulfill 1 of 2 units on a 2-unit order through Admin GraphQL `fulfillmentCreate` (or Merchant Admin order detail). | Order transitions to `PARTIALLY_FULFILLED` with `remainingQuantity: 1` and `1` unit in a `SUCCESS` fulfillment. |
| 8 | Cancel the remaining inventory | Cancel and refund the 1 unshipped unit with `refundCreate` (`restockType: "CANCEL"`) and `@idempotent(key: $key)`. | Committed inventory releases by 1 unit, `displayFinancialStatus` becomes `PARTIALLY_REFUNDED`, the 1 shipped unit remains fulfilled, and `currentTotal + totalRefunded = originalTotal`. |
| 9 | Return and refund shipped goods | Process a return and refund (`restockType: "RETURN"`) for a shipped unit on a separate mixed-taxability order. | Refund settles on the provider, restocked inventory increments once, exempt-line refunds reverse zero tax, and unverified mixed-tax splits raise `TAX_SPLIT_FLAG` on `orders.attention_reason`. |
| 10 | Reconcile provider payments, tax, stock, and reporting | Open Merchant Admin **Sales over time** (`/reports/sales-over-time`) and **Tax liability** (`/reports/tax-liability`), run `/internal/cron/reconcile-stripe`, and inspect `/settings/payments/reconciliation`. | Captured totals, refunded totals, net taxable sales, tax liability, and inventory adjustments reconcile with zero unresolved discrepancies. |
| 11 | Recover an interrupted payment and a delayed refund | Exercise a post-capture discrepancy or pending PayPal or Braintree refund in sandbox, run `/internal/cron/replay-stripe-events` (Stripe replay and PayPal polling) and `/internal/cron/sweep-checkouts` (checkout holds and scheduled Braintree polling), and inspect `/settings/payments/reconciliation` and `archway payments reconciliation list`. | Completed captures never turn into declines, pending refunds converge on settlement, untagged legacy external refunds require audited manual binding (`bind_candidate`), and operator resolution writes an audited trail. |

## Merchant Admin reconciliation queue and CLI workflow

When a payment provider reports a post-capture discrepancy (such as a PayPal capture whose returned shipping address is absent or altered) or an ambiguous untagged refund (Braintree or PayPal), the engine preserves the remote financial identity and queues the operation for operator review instead of silently discarding or guessing ownership. Mixed-tax refund split warnings are tracked separately on the order in `orders.attention_reason` (`TAX_SPLIT_FLAG`), while `/settings/payments/reconciliation` tracks unresolved provider operations (`cm__provider_operations`) and pending refunds (`cm__refunds`).

- **Merchant Admin queue.** Open **Settings > Payments > Reconciliation** (`/settings/payments/reconciliation`) with an owner key to list open `reconciling`, `needs_manual_resolution`, and `unknown` operations, inspect the immutable payment snapshot alongside live provider facts and refund candidates, and record an audited resolution (`confirm`, `refund_or_void`, `bind_candidate`, or `mark_failed`).
- **CLI workflow.** Run `archway payments reconciliation list` to inspect open operations and refund candidates, then run `archway payments reconciliation resolve --operation-id <id> --resolution <confirm|refund_or_void|bind_candidate|mark_failed> [--provider-reference-id <id>] --reason "<text>"` with an owner key (`cmk_...`). Pass `--provider-reference-id <id>` when `--resolution` is `bind_candidate`, and pass `--idempotency-key <key>` when retrying after a transient failure. Every resolution requires an explicit reason and writes a governance audit record.

See [docs/payments-release-runbook.md](payments-release-runbook.md) for sandbox preflight checklists, live-payment guards, reconciliation resolution rules, and rollback procedures. See [conformance/COVERAGE.md](../conformance/COVERAGE.md) for Storefront fixture provenance and oracle coverage totals.
