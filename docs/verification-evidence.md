# Release verification evidence

This reference lists every reproducible command that verifies an Archway Commerce release. It separates offline checks, local PostgreSQL 18 checks, running engine checks, and credentialed vendor sandbox checks.

Offline and local PostgreSQL 18 runs do not prove live vendor behavior. Live Stripe, Stripe Tax, PayPal, and Braintree sandbox runs execute only when an operator supplies sandbox credentials and records the run output.

## Offline checks without credentials

Run these commands from the repository root after `pnpm install --frozen-lockfile`. None of them requires PostgreSQL, network access, or vendor credentials.

| Check | Exact scope | Command |
| --- | --- | --- |
| Offline provider matrix | 20 required scenarios across Stripe, Stripe Tax, PayPal Complete Payments, and Braintree against in-process fakes, using `backing: in-process` | `node scripts/verify/stripe-sandbox-harness.ts --simulate` |
| Public reference conformance | 3 rights-cleared Archway cases across 20 steps in `cart-discount-gift-card-tender.json`, `partial-fulfillment-refund-quantities.json`, and `webhook-envelope-hmac.json` | `node conformance/reference/run.ts` |
| Compatibility matrix currency | Verifies all 584 Query and Mutation root fields in [docs/compatibility-matrix.md](compatibility-matrix.md) against the executable schemas | `node scripts/generate-compatibility-matrix.ts --check` |
| Release smoke and tour tests | Offline loopback tests for `scripts/release-smoke.ts`, `examples/tour.ts`, and `examples/storefront-graphql/cart-checkout.ts`, including `@idempotent(key: $key)` on `refundCreate` | `node --test scripts/release-smoke.test.ts scripts/tour.test.ts` |
| Three end-to-end example tests | 15 loopback contract tests for `examples/shopify-app-webhook-loop`, `examples/storefront-to-refund`, and `examples/shopify-import-rehearsal` | `node --test examples/shopify-app-webhook-loop/index.test.ts examples/storefront-to-refund/index.test.ts examples/shopify-import-rehearsal/index.test.ts` |
| CLI package tests | 43 tests for `@archway/commerce-cli`, including zero-install startup checks in `packages/cli/src/standalone.test.ts` | `pnpm --filter @archway/commerce-cli test` |
| Verification runner tests | 32 unit tests for `scripts/verify/stripe-sandbox-harness.ts`, `scripts/verify/provider-matrix-harness.ts`, suite planners, safety guards, and verdicts | `node --test scripts/verify/stripe-sandbox-harness.test.ts scripts/verify/suites/suites.test.ts scripts/verify/cli.test.ts scripts/verify/safety.test.ts scripts/verify/verdict.test.ts scripts/verify/db-lifecycle.test.ts` |
| Typecheck and static guardrails | CI TypeScript compilation, migration safety, environment classification, money arithmetic baseline, and clean-export checks | `pnpm exec tsc -p tsconfig.ci.json` and `pnpm check:guardrails` |
| Fast verification suite | Runs typecheck, migration order, money arithmetic, and no-database unit tests with `DATABASE_URL` unset | `pnpm verify fast` |

### Offline provider matrix scenarios

`scripts/verify/provider-matrix-harness.ts` runs 20 required in-process scenarios and writes an `archway.provider-matrix/v1` JSON report when passed `--out <file>`. The runner fails closed when any required scenario is missing, fails, or writes a secret-shaped value.

- Stripe has 6 scenarios: `manual-capture-partial`, `void-authorization`, `refund-partial-idempotent`, `decline-classified`, `lost-response-reconciles`, and `webhook-signature`.
- Stripe Tax has 2 scenarios: `calculate-record-reverse` and `mixed-taxable-non-taxable-refund`. The mixed scenario verifies that `variants.taxable=false` resolves to `txcd_00000000` through `src/tax/product-tax-code.ts`, keeps the taxable sibling code on the wire, and records negative tax on refund reversal.
- PayPal Complete Payments has 6 scenarios: `auto-capture-partial-refund`, `manual-capture-partial`, `void-and-expiry`, `lost-write-converges`, `webhook-verify-normalize`, and `address-agreement-and-pending-refund-failure`. The sixth scenario checks `SET_PROVIDED_ADDRESS` mismatch refusal, `NO_SHIPPING` for digital orders, `PAYMENT.REFUND.PENDING` and `PAYMENT.REFUND.FAILED` normalization, and refund status refresh.
- Braintree has 6 scenarios: `authorize-capture-refund`, `void-and-decline`, `three-d-secure-gate`, `lost-response-converges`, `webhook-verify-normalize`, and `lost-settled-refund-recovers`. The sixth scenario verifies recovery of a timed-out settled refund through parent `refundIds` and `rf_<hash>` order ID correlation without creating a duplicate refund.

### Machine-generated compatibility matrix counts

Regenerate [docs/compatibility-matrix.md](compatibility-matrix.md) with `node scripts/generate-compatibility-matrix.ts` and verify freshness with `--check`.

| API | `implemented` | `conditionally_supported` | `explicitly_refused` | `schema_only` | Total |
| --- | --- | --- | --- | --- | --- |
| Storefront | 54 | 3 | 18 | 0 | 75 |
| Admin GraphQL | 445 | 10 | 0 | 0 | 455 |
| Customer Account | 21 | 2 | 31 | 0 | 54 |
| All APIs | 520 | 15 | 49 | 0 | 584 |

## PostgreSQL 18 checks without vendor credentials

Point `DATABASE_URL` at a local loopback PostgreSQL 18 server. None of these commands requires Stripe, PayPal, or Braintree credentials.

- Set `DATABASE_URL` and run `node scripts/verify/stripe-sandbox-harness.ts --simulate --out <file>` to run all 21 provider matrix scenarios. Setting `DATABASE_URL` adds the PostgreSQL-backed `stripe-tax/checkout-refund-postgres` scenario under `backing: postgres+in-process`. That scenario executes 8 checks across checkout, order payment, and single tax reversal in a throwaway database.
- Run `pnpm verify money` to execute money, order, refund, return, and subscription tests, the 21-scenario provider matrix in `provider-matrix.json`, `src/money/property.test.ts`, and seeded database invariants against a throwaway PostgreSQL 18 database.
- Run `pnpm verify release` to run `fast`, `money`, `contract`, `db`, and `ui` when Chromium is installed, and emit `VERDICT.json` and `REPORT.md`. Run `pnpm verify --list` to inspect all suite names.

## Checks against a running local engine

Start a disposable demo stack with `./scripts/quickstart.sh --prebuilt` or `./scripts/quickstart.sh`, then export the printed `ARCHWAY_OWNER_KEY`.

Run the strict release smoke with refund verification:

```sh
node scripts/release-smoke.ts --admin-token "$ARCHWAY_OWNER_KEY" --with-refund --json
```

`scripts/release-smoke.ts` fails closed on `/health`, `/ready`, discovery, `/playground`, and the Admin UI. It then verifies Storefront catalog selection, cart creation, `WELCOME10`, `DEMO-GIFT-CARD-2026`, zero-balance GET review and POST confirmation, receipt order number extraction, exact Admin GraphQL order lookup with `PAID`, and `refundCreate` with `@idempotent(key: $key)`.

Run the strict zero-key quickstart tour:

```sh
ARCHWAY_OWNER_KEY="$ARCHWAY_OWNER_KEY" node examples/tour.ts --strict
```

`examples/tour.ts --strict` fails closed when `/ready` does not answer HTTP 200 with `ok=true`. It also fails closed when checkout skips explicit POST confirmation, omits an order number, or disagrees with Admin GraphQL.

Run the three end-to-end example scripts against the disposable demo shop:

```sh
node examples/shopify-app-webhook-loop/index.ts
node examples/storefront-to-refund/index.ts
node examples/shopify-import-rehearsal/index.ts
```

## Checks that require vendor credentials or private fixtures

These checks do not run in offline CI and fail closed when their required inputs are absent. Do not cite them as passed for a commit unless you ran them on that commit and archived the redacted output.

| Check | Required inputs | Behavior when inputs are absent | Command |
| --- | --- | --- | --- |
| Stripe L4 test-mode scenarios | `STRIPE_SECRET_KEY=sk_test_...`, `ARCHWAY_VALIDATION=<runid>`, network access, and local PostgreSQL 18 for the suite | Refuses to run with exit code 2 without sending a request. Also refuses any `sk_live_` or `rk_live_` key in the environment or `.env`. | `pnpm verify stripe-sandbox` or `node scripts/verify/stripe-sandbox-harness.ts --scenario <name>` |
| Vendor sandbox connectivity and deep reads | Sandbox credentials per provider in the environment | Without flags, inspects variable names locally without calling vendors. `--check` and `--deep` contact only configured sandboxes and refuse live credentials. | `pnpm verify:sandboxes`, `pnpm verify:sandboxes --check`, `pnpm verify:sandboxes --deep` |
| Recorded Shopify oracle conformance | Private oracle directory in `ARCHWAY_ORACLE_DIR` plus a seeded local engine | Reports `SKIPPED` when `ARCHWAY_ORACLE_DIR` is unset. Passing `--require-oracle` exits non-zero. | `ARCHWAY_ORACLE_DIR=<dir> node conformance/run.ts --require-oracle` |

The 9 Stripe L4 test-mode scenarios in `scripts/verify/stripe-sandbox-harness.ts` are `checkout`, `apple-pay-domain`, `webhooks`, `edit-refund`, `disputes`, `subscriptions`, `tax-refund`, `recover`, and `giftcards`. Every created Stripe object carries `metadata.archway_validation=<runid>`.

See [docs/payments-release-runbook.md](payments-release-runbook.md) for sandbox preflight checklists, live-payment guards, and rollback procedures. See [conformance/COVERAGE.md](../conformance/COVERAGE.md) for Storefront fixture provenance and oracle coverage totals.
