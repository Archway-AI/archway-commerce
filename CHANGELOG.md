# Changelog

All notable changes to Archway Commerce are documented in this file.

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0-beta.20] - 2027-01-02

### Fixed

- Hardened Playwright E2E strict-mode locator determinism in
  `apps/admin/tests/e2e/custui1.spec.ts` (exact text match on persisted
  `Data export recorded` privacy request row so fast `router.refresh()` never
  collides with the `Privacy data export recorded.` feedback banner) and
  `apps/admin/tests/e2e/set2.spec.ts` / `setx.spec.ts` (scoped secret
  replacement controls to `<main>` with `{ exact: true }` on `"Secret key"`
  so Next.js streaming SSR `<div hidden id="S:0">` templates never collide
  with `"Replace secret key"`).

### Changed

- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/README.md`,
  `deploy/production/docker-compose.production.yml`,
  `examples/demo-storefront/docker-compose.storefront.yml`, and
  `docs/self-hosting.md` to pin `0.1.0-beta.20`.

## [0.1.0-beta.19] - 2027-01-02

### Fixed

- Carried `shopCountry` from `base.cm__shops` through `loadPaymentRouteState`,
  `checkoutPaymentReadiness`, `buildPaymentsView`, `PaymentsView`, and
  Merchant Admin Settings (`capabilities.ts`, `capabilities.tsx`,
  `page.tsx`, `routing-rules.tsx`) so Merchant Admin Braintree readiness,
  card availability, and routing-rule validation match actual checkout
  geographic and 3DS enforcement across US, Canada, Australia, EEA, UK, and
  unknown store countries.
- Prevented explicit mixed-ID lists in approval outcomes or refund plans
  (`body.refundIds`, `body.legs`, `body.refunds`, `refundPlan.refundIds`)
  from latching unresolved alias counts into `summaryExpectedLegCount` or
  `expectedLegCount` in `apps/admin/src/lib/refund-exec.ts`, while keeping
  missing-row fail-closed guards intact across reloads.
- Bound `cm.order.collect_balance` response validation to the requested
  `idOrNumber` order identity across both `src/governance/http.ts` and
  `packages/mcp/src/tools.ts`, and gave explicit `approvalId` /
  `approvalRequired` metadata identical precedence ahead of financial success
  classification across direct and governed paths (0 discrepancies across 69
  shared fixtures and 114 adversarial mutations).
- Unified flat wire-payload parsing, untrimmed exact enum/identifier
  matching, strict ISO-8601 `nextDueAt` validation, and deep contradictory
  flag/envelope inspection across Server, Governance, Admin, CLI, Direct MCP,
  and Governed MCP reconciliation validators (0 discrepancies across 118
  shared resolve fixtures, 25 option fixtures, and 2,500+ adversarial
  mutations).
- Surfaced executed/passed/skipped/failed conformance comparison counts in
  `VERDICT.json` and `REPORT.md`, required nonempty parseable Playwright
  summaries across separated summary lines for every required browser family,
  and added `src/checkout/braintree-3ds.test.ts`,
  `src/shop/payments-usable.test.ts`, and `src/shop/payments-admin.test.ts`
  to `RELEASE_SAFETY_TESTS` in `scripts/verify/suites/money.ts`.

### Changed

- Narrowed `README.md` wording for GitHub Codespaces startup and
  `pnpm verify release` public release verification vs separate external
  Shopify oracle and credentialed provider qualification.
- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/README.md`,
  `deploy/production/docker-compose.production.yml`,
  `examples/demo-storefront/docker-compose.storefront.yml`, and
  `docs/self-hosting.md` to pin `0.1.0-beta.19`.

## [0.1.0-beta.18] - 2027-01-02

### Fixed

- Kept the persisted `expectedLegCount` floor separate from transient
  unresolved alias observations in `apps/admin/src/lib/refund-exec.ts` so
  serialized legacy mixed-ID coordinated refund receipts no longer latch
  inflated leg counts (`2 -> 3` or `18 -> 19`) when a bridging refund row is
  temporarily absent, while preserving missing-row fail-closed guards across
  reloads.
- Unified `cm.order.collect_balance` outcome and schedule classification
  across direct MCP (`packages/mcp/src/tools.ts`) and redacted Governance
  summaries (`src/governance/http.ts`) so nested contradictory schedule lists
  and conflicting `status`/`state`/`outcome` combinations never produce
  governed `Applied` outcomes (verified across 49 shared fixtures in
  `src/governance/balance-collection-contract.fixtures.json` with 0
  discrepancies).
- Unified recursive envelope error detection (`ok: false`, `success: false`,
  `applied: false`, and nested `error`/`errors`/`userErrors`/`errorMessage`/
  `failureReason` fields) across Server, Merchant Admin, CLI, Direct MCP, and
  Governed MCP reconciliation validators (verified across 97 resolve-response
  fixtures and 25 option fixtures in
  `src/payments/reconciliation-contract.fixtures.json` with 0 discrepancies).
- Aligned Braintree checkout routing, card selection, express quotes, and
  Merchant Admin payment capability validation (`src/checkout/core.ts`,
  `start.ts`, `routing.ts`, `braintree-3ds.ts`, `express.ts`,
  `src/payments/braintree-sdk.ts`,
  `apps/admin/src/app/(admin)/settings/payments/capabilities.ts`) to require
  both shop country and shipping destination in `US` or `CA` whenever
  `threeDSecureLinkageProven` is false, regardless of 3DS policy mode.
- Required all 22 provider matrix scenarios (including all 3 PostgreSQL-backed
  scenarios and their `backing === "postgres"` metadata) in
  `scripts/verify/provider-matrix-harness.ts`, `stripe-sandbox-harness.ts`,
  and `scripts/verify/suites/money.ts`.
- Fixed the `REPORT.md` single-step rerun example in `scripts/verify/verdict.ts`
  to pair the example step with its own suite, and marked aggregate verdicts
  `incomplete` (exit 1) when required browser steps report unexpected nested
  skips, interruptions, or did-not-run tests.
- Auto-derived GitHub Codespaces forwarded checkout and Admin URLs in
  `examples/demo-storefront/server.ts` and
  `examples/demo-storefront/docker-compose.storefront.yml` from Codespaces
  environment variables or strictly validated forwarded host headers.

### Changed

- Added source-vs-restored count-equality assertions to the Day-2 backup and
  restore drill in `docs/self-hosting.md` before dropping
  `commerce_restore_check`.
- Disclosed `src/orders/fence.ts` order-edit, exchange, and item-refund
  restrictions in `README.md` and `docs/shopify-compatibility.md`.
- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/README.md`,
  `deploy/production/docker-compose.production.yml`,
  `examples/demo-storefront/docker-compose.storefront.yml`, and
  `docs/self-hosting.md` to pin `0.1.0-beta.18`.

## [0.1.0-beta.17] - 2027-01-02

### Fixed

- Canonicalized local and provider refund ID aliases (`id`, `stripeRefundId`,
  `providerRefundId`, `giftTransactionId`) and separated the authoritative
  `summaryExpectedLegCount` floor in `apps/admin/src/lib/refund-exec.ts` so
  coordinated refund recovery never inflates expected leg counts or stalls
  when a local refund ID acquires a provider refund ID mid-recovery.
- Enforced owning-operation fences and current-attempt attribution under PG18
  locks on direct pending PayPal refund resolution in
  `src/payments/reconciliation-api.ts` and `src/payments/paypal-adapter.ts`
  so historical failed-attempt tags cannot settle or fail a retried PayPal
  refund.
- Bound `cm.order.collect_balance` success classification to the requested
  `scheduleId` across both direct MCP responses (`packages/mcp/src/tools.ts`)
  and redacted Governance summaries (`src/governance/http.ts`,
  `requestedScheduleMatched`).
- Validated raw exact-case reconciliation resolve payloads (rejecting
  mixed-case tokens, `error`/`errors`/`userErrors`, and mismatched
  `operationId`/`resolution`) before Governance summary projection and across
  Server, Admin, CLI, MCP direct, and Governance-to-MCP approval paths (0
  mismatches across 81 shared fixtures).
- Derived per-item `allowedResolutions` and `lastErrorCode` on reconciliation
  items so Merchant Admin hides unsupported generic `confirm` on ordinary
  Braintree refunds while preserving it for `late_credit_after_failed_refund`
  exceptions.
- Aligned the Day-2 backup and restore drill in `docs/self-hosting.md` to use
  one `BACKUP_FILE` variable and guard cleanup behind successful restore and
  verification queries.
- Seeded the offline Shopify taxonomy sample (`aa-2-1`) in
  `apps/admin/scripts/e2e-engine.mjs` so all 491 Merchant Admin Playwright
  browser tests execute with 0 conditional skips, and surfaced nested
  Playwright pass/skip/fail counts in `scripts/verify/verdict.ts` and
  `cli.ts`.

### Changed

- Added port `4321` (`Demo Storefront`) forwarding to
  `.devcontainer/devcontainer.json`.
- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/README.md`,
  `deploy/production/docker-compose.production.yml`,
  `examples/demo-storefront/docker-compose.storefront.yml`, and
  `docs/self-hosting.md` to pin `0.1.0-beta.17`.

## [0.1.0-beta.16] - 2027-01-02

### Fixed

- Serialized immediate product-media mutations (`add`, `reorder`, `alt` text,
  `remove`, and file uploads) through a FIFO commit queue with monotonic local
  edit tracking in `apps/admin/src/lib/media-list.ts` and
  `apps/admin/src/app/(admin)/products/product-editor.tsx` so an earlier
  in-flight `PUT /products/:id/media` or refresh response cannot overwrite
  newer local caption edits or fire premature saved feedback.
- Scoped `adminparity1.spec.ts` refund-quote freshness assertions to `<main>`
  so React 19 streaming SSR hidden nodes never collide with live refund
  recalculation status locators.

### Changed

- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/README.md`,
  `deploy/production/docker-compose.production.yml`,
  `examples/demo-storefront/docker-compose.storefront.yml`, and
  `docs/self-hosting.md` to pin `0.1.0-beta.16`.

## [0.1.0-beta.15] - 2027-01-02

### Fixed

- Selected an open packable order (skipping cancelled, closed, fulfilled,
  refunded, and voided orders) for the `/settings/packing-slips` template
  preview in `apps/admin/src/app/(admin)/settings/packing-slips/page.tsx` and
  `preview-order.ts`, preventing `"nothing left to pack"` preview errors when
  the shop's newest order has already shipped or been cancelled.
- Isolated the marketing-consent mutation test in
  `apps/admin/tests/e2e/admin.spec.ts` onto a dedicated throwaway customer so
  the full shared-shop `main` Playwright family keeps seeded customer state
  clean across all 35 spec files.

### Changed

- Refreshed measured Apple Silicon benchmark observations in `README.md` and
  `docs/architecture.md` with `v0.1.0-beta.14` (`bf4920d6`) measurements
  (`19.9 s` prebuilt quickstart, `1.40 s` cold / `0.66 s` warm strict refund
  tour, `123 ms` zero-warning `doctor --demo`).
- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/README.md`,
  `deploy/production/docker-compose.production.yml`,
  `examples/demo-storefront/docker-compose.storefront.yml`, and
  `docs/self-hosting.md` to pin `0.1.0-beta.15`.

## [0.1.0-beta.14] - 2027-01-02

### Added

- Added `./scripts/quickstart.sh --prebuilt --tour` (and `--tour --mcp`) with
  Node 22/24/26 runtime detection and container stdin fallback, GitHub
  Codespaces `.devcontainer/devcontainer.json`, and
  `docs/assets/checkout-to-refund-demo.gif`. (#64)
- Added a zero-dependency live demo storefront in `examples/demo-storefront/`
  (`http://127.0.0.1:4321`) backed by Shopify `2026-10` Storefront GraphQL with
  one-click `$0` demo checkout, a live GraphQL Wire Inspector, strict JSON CSRF
  checks, bounded upstream proxy streaming, and serialized cart mutations. (#65)
- Added a canonical 4-layer reconciliation contract fixture corpus
  (`src/payments/reconciliation-contract.fixtures.json`) enforced across Server,
  Merchant Admin, CLI, and MCP. (#65)
- Added real-browser reconciliation and interrupted multi-leg refund recovery
  coverage (`apps/admin/tests/e2e/reconciliation-and-refund-recovery.spec.ts`)
  and wired a mandatory fail-closed `admin-browser-smoke` job into CI. (#65)
- Added independent `ARCHWAY_ENGINE_IMAGE` and `ARCHWAY_ADMIN_IMAGE` digest
  pinning across prebuilt, VPS, and production Compose files, shared PostgreSQL
  18 `pg_dump`/`pg_restore` auto-discovery (`scripts/lib/pg-tools.ts`),
  `scripts/create-shop.ts`, compiled `dist/` packaging for `@archway-ai/mcp`,
  Streamable HTTP `--transport http` MCP config output, and Day-2 backup,
  restore, upgrade, and troubleshooting runbooks in `docs/self-hosting.md`. (#65)

### Fixed

- Hardened manual capture/void and PayPal async refund reconciliation under
  concurrency: active-lease and `attemptFence` revalidation before provider
  calls and inside transactions, read-only `retrievePayment` lookups in place of
  side-effecting `findOperation`, competing-sibling and late-dispatch blocks,
  and attempt-scoped PayPal ambiguous candidate snapshots. (#65)
- Fixed coordinated multi-leg refund recovery across Admin, Governance
  `outcomeSummaryOf`, and MCP: persisted `expectedLegCount`, forced approval
  refresh on retry, required complete unique declared refund legs, preserved
  unknown `operation`/`provider`/`financialStatus` as `"unknown"` instead of
  dropping them, and enforced positive schedule-level proof in
  `cm.order.collect_balance`. (#65)
- Fixed 9 Merchant Admin UI bugs across all 5 Playwright E2E families: TipTap
  toolbar focus loss, stale mobile Settings back links, double-encoded
  `disputeId` 404s in Next.js 16, dropped `Idempotency-Key` and holds on
  `/orders/[id]/return`, `MenuTree` rAF focus races, premature `FulfillPanel`
  close on refresh, `pendingRefundMinor` omission on `/orders/[id]/refund`,
  GDPR-erased customer SSR crash on `/drafts/new`, and cold-cache
  `/finance/payouts` lease races. (#65)
- Fixed cron startup stalls with an immediate atomic `bootOnly` health snapshot
  and `start_interval: 2s` across Compose templates, normalized `SMTP_SECURE`
  booleans in `src/email/config.ts`, enabled first-click `/playground` demo
  checkout with distinct clean-room editorial SVG placeholders, and hardened
  `archway` CLI error reporting, currency formatting, and LTS `--demo` checks. (#65)

### Changed

- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/README.md`,
  `deploy/production/docker-compose.production.yml`,
  `examples/demo-storefront/docker-compose.storefront.yml`, and
  `docs/self-hosting.md` to pin `0.1.0-beta.14`.

## [0.1.0-beta.13] - 2027-01-01

### Fixed

- Consolidated manual capture and void reconciliation (`order_capture`,
  `capture`, `order_void`, `void`) behind `RECONCILIATION_OPERATION_SPECS` in
  `src/payments/reconciliation-contract.ts` and `src/payments/reconciliation-api.ts`
  so captures confirm only on provider `paid` (never `authorized`), voids
  confirm only on provider `voided` (never `authorized` or `paid`), `mark_failed`
  rejects `voided` on voids and `paid` on captures, attempt fences and live
  leases are revalidated under `orders -> provider_operations` lock order,
  paid-void `mark_failed` reconciles the captured payment locally before
  retiring void operations, PayPal capture IDs and Adyen async modification
  guards apply across all four manual operation kinds, and Stripe BYOK routes
  resolve cleanly. (#61)
- Required operation-specific correlation attribution (`custom_id` for PayPal
  and distinct child `orderId` for Braintree) for unbound `external_refund`
  reconciliation on both `confirm` and `mark_failed`, and rejected explicit
  cross-refund correlation tags on `bind_candidate`. (#61)
- Preserved confirmed operations with pending `next_due_at` (including Braintree
  `submitted_for_settlement` and `settling` after order creation) across
  reconciliation queue items, totals, and pagination, escalated Braintree
  `settlement_declined` on booked orders atomically inside `orders FOR UPDATE`
  in `src/payments/braintree-poller.ts`, and kept `nextDueAt` null on confirmed
  NMI and Authorize.Net capture rows. (#61)
- Exposed non-PII `refundPlans` on `GET /orders/:id` (excluding terminal failed,
  rejected, expired, or closed governance requests), added order-scoped
  `/approvals` filtering across UUID, order number, `#number`, legacy ID, and
  short/long Shopify GIDs before the 200-row limit, removed the 16-leg cap in
  Merchant Admin approval recovery, stopped injecting envelope `requestId` onto
  explicit leg lists, gated settlement on missing expected rows and
  `outcome.summary.refundLegCount`, and eliminated pagination/refresh queue
  races and stale receipt metadata overlays. (#61)
- Expanded `outcomeSummaryOf` in `src/governance/http.ts` to project real
  `orderBrief` capture/void, multi-leg refund, `collect_balance`, error, and
  reconciliation proof, preserved strictly sanitized `outcome.summary` through
  `redactOutcome` in `src/governance/pii.ts` for non-PII agent reads, replaced
  the shared MCP financial status bag with per-action classifiers, and aligned
  Server, Merchant Admin, `@archway/commerce-cli`, and `@archway-ai/mcp` onto
  one canonical reconciliation wire contract rejecting contradictory payloads.
  (#61)
- Added `src/tax/stripe-amount-bounds.test.ts` to `scripts/verify/suites/money.ts`,
  aligned `conformance/COVERAGE.md`, `scripts/verify/suites/contract.ts`, and
  `docs/verification-evidence.md` with `--strict-oracle` /
  `--require-complete-corpus` and separated parity reporting, emitted published
  OCI index digests alongside verified unwrapped `linux/amd64` and `linux/arm64`
  platform child digests in `.github/workflows/docker-publish.yml`, and added
  atomic multi-cadence health snapshots with `--check-health` to
  `scripts/docker-cron.ts` and `deploy/production/docker-compose.production.yml`.
  (#61)
- Replaced shell-invalid `<cmk_...>` redirection placeholders in
  `docs/architecture.md` and `examples/tour.ts` with interactive prompts and
  quoted strings. (#62)

### Changed

- Updated `@types/node` to `26.6.12` (#51) and `nodemailer` to `11.4.1` (#49).
- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/docker-compose.production.yml`,
  and `deploy/production/README.md` to pin `0.1.0-beta.13`.

## [0.1.0-beta.12] - 2027-01-01

### Fixed

- Enforced positive payment ownership verification and durable reversal claims
  (`recon_claim_<key>`) under global lock order before any external refund or
  void in `src/payments/reconciliation-api.ts`, required positive terminal
  provider failure evidence (and unclaimed reference checks) in `mark_failed`,
  prevented provider lookup errors from advancing reversal attempt counters or
  failing pending reversals, recognized `v0.1.0-beta.10` legacy 8-hex reversal
  retry keys across PayPal, Braintree, and reconciliation parsers with a
  populated PG18 upgrade/restore recovery check in `scripts/verify/suites/db.ts`,
  and aligned `POST .../payments/reconciliation/:operationId/resolve` onto an
  authoritative wire contract (`resolutionStatus`, `resolved`, `providerStatus`,
  `nextDueAt`) across API, Merchant Admin, `@archway/commerce-cli`, and
  `@archway-ai/mcp`. (#59)
- Returned complete multi-leg refund identities (`refundIds`, `legs`) from
  `src/orders/refund.ts`, exposed `giftTransactionId` on `GET /orders/:id`
  refund rows, projected a strictly allowlisted PII-free `outcome.summary` on
  `GET /approvals/:id`, and updated Merchant Admin to recover interrupted
  refunds and `pending_approval` legs from server state while tracking all
  `refundIds` across reloads. (#59)
- Tightened `@archway-ai/mcp` outcome classification to require positive
  action-specific proof on financial writes, reject bare `{ ok: true }` on
  financial writes and approval views, and classify resolved `state: "refused"`
  reconciliation responses accurately; wired `--mode auto|repo|binary` and
  `cwd` auto-detection into `@archway/commerce-cli` `mcp config` and added an
  offline empty-project `npm install` test of the packed CLI tarball. (#59)
- Hardened `scripts/release-smoke.ts` to reject duplicate gift-card sale debits
  and verify the complete pre-purchase to post-refund balance round trip;
  updated `scripts/docker-cron.ts` to fail on HTTP 200 JSON error counts
  (`failed > 0`, `errors > 0`, `ok: false`); aligned direct `conformance/run.ts`
  flags with `--strict-oracle` and `ARCHWAY_RELEASE_QUALIFICATION=1`; enforced
  safe-integer minor-unit bounds in `src/checkout/tax-quote.ts` (lowering the
  money-arithmetic baseline by 5 to 729); persisted provider-returned Stripe Tax
  reversal breakdowns and required `providerBreakdownVerified === true` before
  clearing `TAX_SPLIT_FLAG`. (#59)
- Updated `scripts/generate-compatibility-matrix.ts` to probe `savedSearchId`
  expansion through the assembled Admin GraphQL schema wrapper
  (`src/admin-graphql/schema.ts`, `src/admin-graphql/saved-searches.ts`),
  removed false `savedSearchId` rejections on supported query roots, regenerated
  `docs/compatibility-matrix.md` (`437` implemented, `98` conditional, `49`
  refused across `584` entries), and aligned `README.md`, `CHANGELOG.md`, and
  `docs/verification-evidence.md` with executable behavior. (#59)

### Changed

- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/docker-compose.production.yml`,
  and `deploy/production/README.md` to pin `0.1.0-beta.12`.

## [0.1.0-beta.11] - 2027-01-01

### Fixed

- Hardened PayPal Complete Payments parent-capture validation via
  `links[rel="up"]` when `supplementary_data` is omitted, crash-safe deferred
  clearing of `next_due_at` until local settlement completes, failed reversal
  retries and state-machine transitions, and numbered reversal attempt keys
  (`_a2`, `_a3`, and higher) for PayPal and Braintree reversal retries. (#57)
- Hardened the Payment Reconciliation Queue and Braintree settlement paths with
  live-verified confirmation checks, non-refund settlement recovery, corrected
  Braintree release ordering, late-credit-after-failed-refund protection, exact
  queue counts beyond 200 rows, explicit opt-in legacy adoption, and a single
  acyclic database lock order across payment, refund, and reconciliation
  transactions. (#57)
- Fixed Stripe Tax non-trial subscription targeted discount allocation,
  verified tax-sale reversal preconditions, and honest reporting for unknown-tax
  historical orders. (#57)
- Fixed Merchant Admin coordinated multi-leg refunds so HTTP 201 `pending` and
  `failed` legs never display as completed, keyed execution state by order
  without leaking plaintext gift-card codes in `sessionStorage`, supported
  multiple replacement receipts, and aligned the Reconciliation Queue UI with
  the engine wire contract. (#57)
- Compiled `@archway/commerce-cli` to standalone `dist/*.js` for npm packaging and
  fixed `packages/cli/src/coverage.ts` imports; tightened MCP outcome
  classification on null/nested `userErrors` and HTTP 409 `in_progress`;
  hardened `scripts/release-smoke.ts` against gift-card currency/amount and
  post-refund status false positives while accounting for checkout-added
  shipping and tax; fixed `pnpm verify` default migration base resolution
  without stale `origin/m1/v1` refs; updated the generated Shopify compatibility
  matrix (`430` implemented, `105` conditional, `49` refused across `584`
  entries); and removed the extra PaymentIntent from the Stripe example. (#57)

### Changed

- Upgraded `.github/workflows/docker-publish.yml` to verify unwrapped
  per-platform candidate manifest digests on promotion and run anonymous
  `verify-prebuilt` pulls on both `linux/amd64` and `linux/arm64`, with a
  consolidated `publish-summary` digest gate. (#57)
- Updated `package.json`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, `deploy/render/render.yaml`,
  `deploy/render/README.md`, `deploy/production/docker-compose.production.yml`,
  and `deploy/production/README.md` to pin `0.1.0-beta.11`.

## [0.1.0-beta.10] - 2027-01-01

### Fixed

- Replaced `healthcheck: disable: true` on the `cron` service across
  `docker-compose.yml`, `docker-compose.prebuilt.yml`,
  `deploy/vps/docker-compose.caddy.yml`, and
  `deploy/production/docker-compose.production.yml` with a PID-1 process
  healthcheck (`scripts/docker-cron.ts`) and a regression test in
  `scripts/deploy-templates.test.ts`. Supersedes the `v0.1.0-beta.9` tag, whose
  pre-promote `verify-candidate (arm64)` gate blocked GHCR publication after
  catching Ubuntu 24.04 LTS `docker compose up -d --wait` failing on
  `healthcheck: disable: true`.

### Changed

- Updated `docker-compose.prebuilt.yml`, `deploy/vps/docker-compose.caddy.yml`,
  `deploy/render/render.yaml`, `deploy/render/README.md`,
  `deploy/production/docker-compose.production.yml`, and
  `deploy/production/README.md` to pin `0.1.0-beta.10`.
- Updated `.github/workflows/docker-publish.yml` and `.github/workflows/docker.yml`
  to fail CI if `archway doctor --demo --json` emits any `warn` or `fail` status.

## [0.1.0-beta.9] - 2027-01-01

### Added

- Added the Payment Reconciliation Queue across the engine API
  (`GET /admin/v1/orgs/:orgId/payments/reconciliation` and Level-1 governed
  `POST /admin/v1/orgs/:orgId/payments/reconciliation/:operationId/resolve`),
  Merchant Admin (`/settings/payments/reconciliation`), and CLI
  (`archway payments reconciliation list|resolve`). (#54)
- Added `db/0946_paypal_pending_refund_reconciliation.sql` with the partial index
  `cm__refunds_paypal_pending_ix` and per-shop backfill so unscheduled historical
  and externally originated PayPal pending refunds are polled to terminal state
  without re-issuing refund writes. (#54)
- Added unified mixed Return and Cancel partial-fulfillment refunds in Merchant
  Admin with deterministic two-leg idempotency keys (`<baseKey>:return`,
  `<baseKey>:cancel`), per-leg retry receipts, pending-dominant `RiskCard`
  rendering (`assessmentState`), and pre-save incompatible payment combination
  guards. (#54)
- Added pre-promote native `linux/amd64` and `linux/arm64` candidate digest
  verification (`verify-candidate`) and post-publish anonymous GHCR pull checks
  (`docker logout ghcr.io`) in `.github/workflows/docker-publish.yml`, plus an
  isolated `npm pack` test for standalone `@archway/commerce-cli` and a Render
  scheduled job runbook in `deploy/render/README.md`. (#54)
- Added `version` to `GET /` and `X-Archway-Version` headers on engine responses
  so `archway doctor --demo` runs with zero warnings on fresh loopback quickstarts.
  (#54)

### Changed

- Updated `docker-compose.prebuilt.yml`, `deploy/vps/docker-compose.caddy.yml`,
  `deploy/render/render.yaml`, `deploy/render/README.md`,
  `deploy/production/docker-compose.production.yml`, and
  `deploy/production/README.md` to pin `0.1.0-beta.9`.
- Updated `scripts/generate-compatibility-matrix.ts` to scan resolver argument
  refusals (`81` conditionally supported root fields including
  `fulfillmentOrderHold`), expanded `scripts/verify/provider-matrix-harness.ts` to
  22 scenarios, hardened `scripts/release-smoke.ts` and `examples/tour.ts` against
  false positives, and completed real loopback delivery and import examples in
  `examples/`. (#54)
- Returned explicit `outcome: "uncertain"` preserving `idempotencyKey` from
  `@archway-ai/mcp` when an HTTP mutation drops mid-stream or returns malformed
  2xx JSON. (#54)

### Fixed

- Preserved successful PayPal captures and authorizations when the provider omits
  or alters a shipping address, persisting the remote ID under `state = "unknown"`
  (`shipping_address_mismatch_reconciling`), guarding racing webhooks until
  `getOrder` verifies shipping, and parking confirmed mismatches for audited
  reconciliation instead of declining the shopper or releasing inventory. (#54)
- Enforced strict correlation-tag matching on Braintree and PayPal refund recovery
  with a bounded `-5 min` to `+15 min` window for legacy untagged lookups and
  manual-review parking (`ambiguous_refund_manual_review`) on ambiguity. (#54)
- Switched Stripe Checkout to Wasm per-line net amounts (`usesNetLinePricing`) for
  Stripe Tax and targeted or mixed-taxability discounts, preserved reviewed tip
  selections inside HMAC-sealed zero-balance confirmation tokens, marked locally
  inferred mixed-tax splits as `estimated` when exempt lines or untaxed shipping
  are present, removed mutable variant joins from `taxLiability` reports (adding
  `unclassifiedSalesMinor` and `basisSource`), adjusted taxable principal on
  zero-tax partial refunds, and fixed `FakeStripeHttp` to honor exempt
  `txcd_00000000` lines and reversals. (#54)

### Migration notes

- Upgrades from `v0.1.0-beta.8` apply
  `db/0946_paypal_pending_refund_reconciliation.sql` before deploying the new
  application build.

## [0.1.0-beta.8] - 2027-01-01

### Changed

- Switched `.github/workflows/docker-publish.yml` to build `linux/amd64` on
  `ubuntu-latest` and `linux/arm64` natively on `ubuntu-24.04-arm`, merging both
  digests with `docker buildx imagetools create` before running `verify-prebuilt`.
  Supersedes the `v0.1.0-beta.7` tag, whose QEMU arm64 build failed under Node 26.15.1
  before pushing GHCR images.
- Updated prebuilt GHCR Compose, VPS Caddy, Render Blueprint, and production template
  image tags to `0.1.0-beta.8`.

## [0.1.0-beta.7] - 2027-01-01

### Added

- Added explicit review-before-place confirmation for zero-balance, 100% gift-card,
  and 100% store-credit checkouts (`POST /checkout/:token/complete` and
  `POST /checkouts/cn/:token/complete`) with HMAC-bound cart, price, shipping,
  address, tax, and tender confirmation tokens, plus a local-only setup hint on
  unconfigured checkout `503` responses. (#33, #46)
- Added a machine-generated `docs/compatibility-matrix.md` backed by a CI drift gate
  (`scripts/generate-compatibility-matrix.ts --check`), a public rights-cleared
  conformance reference suite (`conformance/reference/run.ts`), a 21-scenario
  provider verification runner (`scripts/verify/provider-matrix-harness.ts`), an
  executable Stripe sandbox runner (`scripts/verify/stripe-sandbox-harness.ts`),
  and `docs/verification-evidence.md`. (#44, #46)
- Added a strict `scripts/release-smoke.ts` verifier (including repeatable
  `--with-refund` balance restoration), strict financial verification in
  `examples/tour.ts`, and a post-publish `verify-prebuilt` job in
  `.github/workflows/docker-publish.yml` that pulls published GHCR release images
  and runs `runtime-proof.ts`, `tour.ts --strict`, `release-smoke.ts`, and
  `archway doctor --demo`. (#33, #46)
- Added a Phase 1 Provider Capabilities matrix in `README.md`,
  `docs/payments-release-runbook.md`, and Merchant Admin (`/settings/payments`), plus
  separate cancellable and returnable quantity controls in Merchant Admin partial
  fulfillment refunds and tender-aware order risk explanations. (#46)
- Added live-captured retina product screenshots (`docs/assets/admin-orders.png`,
  `admin-products.png`, `admin-payments-capabilities.png`, `checkout-review.png`,
  `checkout-receipt.png`, `graphql-playground.png`), `docs/comparison.md`,
  `docs/architecture.md`, `ROADMAP.md`, and validated self-hosted deployment
  templates (`deploy/vps/` Caddy auto-HTTPS Compose and `deploy/render/` Render
  Blueprint). (#33, #46)
- Added engine discovery (`GET /`), database readiness (`GET /ready`), and the built-in
  GraphQL Playground (`GET /playground` with Schema Explorer and copy-as-curl). (#27, #30)
- Added `./scripts/quickstart.sh --mcp` (minting a 30-day agent key and printing Claude
  Code, Cursor, and Claude Desktop MCP configs), `archway doctor` (`pnpm doctor`)
  with engine and image version verification, `archway app inspect`, `archway mcp config`,
  standalone CLI package dependencies, and `@archway-ai/mcp --toolsets core` with
  deterministic operation keys across tool retries. (#27, #30, #46)
- Added runnable Node 26 starters in `examples/` for Storefront GraphQL, Admin GraphQL,
  unmodified `@shopify/admin-api-client`, a signed webhook receiver, an app webhook
  retry loop (`shopify-app-webhook-loop`), a storefront-to-refund lifecycle
  (`storefront-to-refund`), a Shopify import rehearsal (`shopify-import-rehearsal`),
  MCP client configs, and the loyalty module. (#27, #30, #46)
- Embedded a starter themes preview image (`docs/assets/storefront-themes.png`)
  and measured Apple Silicon quickstart timing for `./scripts/quickstart.sh --prebuilt`
  in `README.md`. (#29)

### Changed

- Required `@idempotent(key: $key)` on Admin GraphQL `refundCreate` mutations and
  updated smoke tests and examples to pass matching idempotency keys. (#19, #46)
- Updated prebuilt GHCR Compose, VPS Caddy, Render Blueprint, and production template
  image tags to `0.1.0-beta.7`. (#36)
- Switched Engine and Admin Dockerfiles to multi-stage `node:26-alpine` runtime images
  (`347 MB` / `81.7 MB` pull Engine; `308 MB` / `74.7 MB` pull Admin) and closed the
  88-module `bulk-operations -> admin-graphql/schema.ts` startup leak plus eager Wasm
  compilation and `Intl.DisplayNames` initialization, bringing Engine container cold
  import median to `992.5 ms`. (#30, #32)
- Batched Admin GraphQL list resolvers to constant SQL round trips (`products(first: 50)`
  in `15` queries, `orders(first: 50)` in `21`, `customers(first: 50)` in `5`), added
  `X-Archway-Shop-Timezone` on `/session` to remove the `GET /shop` waterfall across 20+
  Admin pages, lazy-loaded heavy Admin dialogs, and accelerated warm repo guardrails
  below `400 ms`. (#30, #32)
- Updated `README.md` and `docs/apps.md` to scaffold `archway.app.v1` apps directly
  with `npx @archwayai/app-cli` from npm instead of cloning and building from source,
  and updated Rust Wasm and JS dependencies (`engine.wasm`, `host.wasm`,
  `@babel/parser`, `eslint`, `lucide-react`, `actions/upload-artifact`). (#28, #34, #35, #39, #40, #41)

### Fixed

- Propagated per-variant `taxable` flags through checkout snapshots, hosted and
  embedded Stripe Checkout, explicit Stripe Tax calculations, gift-card and
  store-credit tenders, agent checkout, order edits, and refund tax reversals, and
  derived tax liability report taxable sales from persisted line-level tax treatment
  and signed refund or edit adjustments. (#46)
- Fixed PayPal asynchronous refund settlement tracking by separating immutable
  provider snapshots from evolving settlement state, handling
  `PAYMENT.REFUND.PENDING`, `FAILED`, `DENIED`, and `CANCELLED` webhooks, polling
  pending settlements to terminal state, and enforcing PayPal shipping address
  agreement (`SET_PROVIDED_ADDRESS` and `NO_SHIPPING`). (#46)
- Fixed Braintree lost settled-refund recovery with deterministic correlation,
  parent/child reconciliation, and audited manual resolution without ambiguous
  amount-only matching. (#46)
- Hardened shipping `SECURITY DEFINER` function `search_path` and `pg_temp` isolation
  in `db/0945_harden_shipping_definer_search_path_and_temp.sql`. (#44)
- Eliminated store-credit PostgreSQL lock-order deadlocks (`40P01`) and
  `provider_events -> customers` lock inversions across Stripe `receiveEvent()`,
  100% store-credit `placeFreeOrderInTx()`, `previewCheckout`, `releaseCheckout()`,
  `ensureOrder()`, and `settlePayment()`. (#32)
- Fixed Shopify `2026-10` edge cases across Customer Account GraphQL enums and opt-in
  payloads, Storefront `@inContext` variable `defaultValue`, UCP Cart country/discount
  omission, `productReorderMedia` non-nullable `userErrors`, `appUninstall` error codes,
  REST `DELETE /webhooks/:id` representability and idempotent replay, Stripe
  reconciliation store-credit tender accounting, Thank-You committed store-credit
  display, and `./scripts/quickstart.sh --prebuilt` handling of `404 /ready`. (#25, #27, #30, #32)

### Migration notes

- Upgrades from `v0.1.0-beta.6` apply
  `db/0945_harden_shipping_definer_search_path_and_temp.sql` before deploying the new
  application build.

## [0.1.0-beta.6] - 2026-12-31

### Added

- Added `scripts/quickstart.sh` to generate local `.env` secrets with `umask 077`,
  boot the Docker Compose stack with a single `db-init` run, seed `mock.shop`, run
  `scripts/runtime-proof.ts`, and mint an interactive demo owner key. (#26)
- Added `ConfigAdapter` (`archway.config-adapter.v1` and `archway.commerce.config.v1`),
  governed `cm.config.apply`, the `/admin/v1/orgs/:orgId/config` endpoints (`export`,
  `validate`, `diff`, and `apply`), and `db/0901_config_apply_receipts.sql` under
  forced PostgreSQL 18 row-level security. (#13)
- Expanded Shopify `2026-10` parity across `db/0905` through `db/0943` with app-owned
  Wasm functions (cart transforms, cart and checkout validations, delivery and payment
  customizations), a Rust taxonomy parser (`crates/taxonomy`) with category-constrained
  metafields, standard metafield templates, reverse fulfillment and original-tender
  split refund allocation in Rust (`crates/pricing/src/refund.rs`), and broader Admin
  GraphQL and Storefront coverage. (#14)
- Added PostgreSQL 18 `base.archway_org_id()` RLS helper and table comments
  (`db/0944_rls_org_helper_and_table_comments.sql`), least-privilege `commerce_app`
  Docker Compose bootstrap (`scripts/db-bootstrap-runtime.ts`), canonical `db/schema.sql`
  drift checks (`pnpm db:schema:check`), deterministic `db/privileges.json` verification
  (`pnpm db:privileges:check`), `scripts/runtime-proof.ts`, and `docs/database.md`.
  (#15, #16)
- Added Merchant Admin Product Bundles (`/bundles`), Selling Plan product and variant
  pickers, Draft Order edit and delete flows, Post-purchase offers audit cards, Wasm
  Functions, custom Shipping Profile, Gift Card, and staff alert views, READMEs for
  `packages/cli`, `packages/sdk`, and `apps/operator`, and `--target astro` support in
  `archway shopify migrate-theme`. (#22, #23)
- Added rolling `2026-01` to `2026-10` API version support,
  `GET /admin/api/:version/shop.json`, local demo media placeholders, persistent PayPal
  operation tracking, and completed Braintree governed refunds. (#22)

### Changed

- Gated unverified BYOK payment, tax, fraud, and landed-cost preview adapters behind
  `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1` and kept Stripe, Stripe Tax, PayPal Complete
  Payments, and Braintree enabled by default. (#22)
- Updated prebuilt GHCR Compose tags to `0.1.0-beta.6`, added multi-architecture GHCR
  image builds, removed dormant CI schedule triggers, guarded `main` CI concurrency,
  assigned CI test files dynamically across shards, and verified committed Wasm binaries
  concurrently. (#8, #9, #11, #12, #22, #26)
- Updated `README.md`, `CONTRIBUTING.md`, `docs/apps.md`, and self-hosting guides for
  the single-command quickstart and forced tenant RLS posture, and refreshed Admin
  styling. (#10, #26)

### Fixed

- Preserved merchant recommendation ordering, empty-list overrides, and visible child
  stock rules in Storefront `productRecommendations` and combined listings. (#17)
- Aligned Rust Wasm pricing output to cart line order across checkout and discount
  functions, and rejected missing or conflicting line IDs. (#18)
- Scoped `read_own_subscription_contracts` reads, upgraded `@archwayai/ui` to `0.14.0`,
  and stabilized background email delivery tests. (#6, #7)
- Fixed generated Astro theme scaffolds to build standalone with `@astrojs/node`,
  forwarded `TRUST_PROXY` and `TRUST_PROXY_HOPS` in Docker Compose, and set executable
  permissions on `packages/mcp/src/cli.ts`. (#23, #24)
- Hardened S3 pinned fetches, egress deadlines, app upgrade re-consent and SHA-256
  pinning, GraphQL fragment limits, streaming JSONL bulk exports, ShipEngine RSA-SHA256
  webhook verification, and `TRUST_PROXY_HOPS` parsing. (#22, #23)

### Migration notes

- Upgrades from `v0.1.0-beta.5` apply additive migrations `db/0901_config_apply_receipts.sql`
  and `db/0905` through `db/0944_rls_org_helper_and_table_comments.sql`.
- Docker Compose deployments run `db-init` automatically to provision the least-privilege
  `commerce_app` login and enforce `ARCHWAY_REQUIRE_TENANT_RLS=1` on `app`.

## [0.1.0-beta.5] - 2026-12-25

### Added

- Added `docker-compose.prebuilt.yml` to run the 4-service stack (`db`, `app`, `admin`,
  `cron`) from published GHCR images (`ghcr.io/archway-ai/archway-commerce:0.1.0-beta.5`
  and `ghcr.io/archway-ai/archway-commerce-admin:0.1.0-beta.5`). (#5)
- Added an interactive owner-key quickstart and a 60-second GitHub-repo app walkthrough
  in `README.md`. (#5)

### Changed

- Expanded `docs/apps.md` with `archway.app.v1` monorepo subpath specifiers, manifest
  validation, SHA-pinned installs and upgrades, capability diffs, and atomic cascade
  uninstall behavior. (#5)
- Refreshed `docs/parity/merchant-gaps.md` and launch documentation through `db/0900`. (#5)

## [0.1.0-beta.4] - 2026-12-25

### Added

- Added store management and selling features across `db/0871` through `db/0892`, with
  customer privacy erasure, abandoned checkout operations, markets and catalog taxes,
  customer metafields, order shipping edits, store credit tender, post-purchase upsells,
  product tax codes, email suppressions, custom domain diagnostics, expanded Wasm
  function targets, multi-locale translations, sales channels, custom reports, digital
  downloads, search merchandising, and back-in-stock waitlists. (#4)
- Added enterprise operations across `db/0893` through `db/0897`, with split shipping
  across shipping profiles, Shopify `2026-10` Admin GraphQL bulk operations
  (`bulkOperationRunQuery` and `bulkOperationRunMutation`), pre-order and
  try-before-you-buy selling plans with deposits, 3PL cancellation and inbound
  receiving workflows, scheduled store backups, and Admin Settings coverage. (#4)
- Added zero-marketplace GitHub-repo apps (`archway.app.v1`, `db/0900`) with SHA-pinned
  inspect, install, subpath-preserving upgrade, and atomic uninstall across Wasm
  functions, checkout blocks, custom pixels, webhooks, and `$app:` metafields. (#4)
- Delegated Console OIDC store bindings to the Commerce engine (#1), seeded default
  hosted URLs and verified domains on `cm.shop.create` (#2), and added a private S3
  media proxy, active health pollers, and a canonical NDJSON Shopify bulk importer. (#4)

### Changed

- Improved Admin and query scale across `db/0876` through `db/0881` and `db/0898`
  through `db/0899` with hot-path composite indexes, sharded discount and inventory
  counters, single-transaction Admin auth and settings reads, SQL report rewrites, and
  Next.js prefetch reductions. (#4)

### Migration notes

- Upgrades from `v0.1.0-beta.3` apply migrations `db/0871` through
  `db/0900_github_source_apps.sql` before deploying the new application build.

## [0.1.0-beta.3] - 2026-12-21

### Fixed

- Copied `src/governance/staff-roles.ts` into the `apps/admin/Dockerfile` build stage,
  watched it in `.github/workflows/docker.yml`, and enforced cross-package Dockerfile
  copy coverage in `apps/admin/tests/unit/dockerfile-imports.test.ts` so GHCR admin
  images build and publish cleanly.
- Normalized omitted `transaction_details`, `items`, and `balances` fields to empty
  arrays when PayPal Transaction Search returns zero results, and switched Admin
  PayPal connection testing to `PayPalClient.verifyCredentials` (`POST /v1/oauth2/token`).

## [0.1.0-beta.2] - 2026-12-21

### Added

- Added the 4-service Docker Compose stack (`db`, `app`, `admin`, `cron`) and automated
  GHCR image publishing for `ghcr.io/archway-ai/archway-commerce` and
  `ghcr.io/archway-ai/archway-commerce-admin`.
- Added direct PayPal Complete Payments seller onboarding and checkout, Cart and PDP
  Express Checkout API with Adyen express wallets, Braintree and Adyen dispute evidence
  submission, signed-grant buyer receipt links, and checkout tipping (`db/0865` through
  `db/0866`).
- Added clean-room Liquid merchant notifications and automatic triggers across 14
  customer and staff flows (`db/0867`).
- Added per-resource staff roles (`db/0868`), dynamic tenant-isolated customer segments
  with forced RLS (`db/0869`), and Archway Shipping managed EasyPost mode with an
  append-only label billing ledger (`db/0870`, `docs/archway-shipping.md`).
- Added cohort retention and tax-liability CSV reports, a governed bulk product
  spreadsheet editor (`/products/bulk`), video and 3D model product media, conversion
  attribution summaries, and the `pnpm verify:sandboxes` preflight CLI.

### Migration notes

- Upgrades from `v0.1.0-beta.1` apply migrations `db/0865` through
  `db/0870_archway_shipping_managed.sql` before deploying the new application build.

## [0.1.0-beta.1] - 2026-12-21

Initial Apache-2.0 public developer preview of Archway Commerce.

### Added

- Added the Node.js commerce engine, hosted checkout, PostgreSQL 18 schema through
  `db/0864_dispute_evidence_submission.sql`, Rust and Wasm pricing and WASI preview1
  discount functions, and the Next.js merchant admin app (`@archwayai/ui`).
- Added documented subsets of Shopify `2026-10` Storefront GraphQL, Admin GraphQL,
  Admin REST, Customer Account API, and HMAC-signed webhooks (`X-Shopify-Hmac-Sha256`)
  backed by zero-prose GraphQL SDL contracts.
- Added multi-provider checkout and payment adapters (Stripe, Stripe Connect,
  Braintree, Adyen, PayPal Complete Payments, NMI, and Authorize.Net), multi-MID
  routing and failover, tax-inclusive pricing, Stripe Tax, Avalara, Anrok, Zonos DDP,
  Signifyd, NoFraud, gift cards, discounts, subscriptions, and PDF order invoices.
- Added standalone human-in-the-loop governance with optional Base Layer integration,
  PostgreSQL 18 forced tenant RLS activation scripts, deterministic tenant export,
  envelope shop secret rotation, `pnpm check:cleanroom`, and CI secret scanning.

[Unreleased]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.20...HEAD
[0.1.0-beta.20]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.19...v0.1.0-beta.20
[0.1.0-beta.19]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.18...v0.1.0-beta.19
[0.1.0-beta.18]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.17...v0.1.0-beta.18
[0.1.0-beta.17]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.16...v0.1.0-beta.17
[0.1.0-beta.16]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.15...v0.1.0-beta.16
[0.1.0-beta.15]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.14...v0.1.0-beta.15
[0.1.0-beta.14]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.13...v0.1.0-beta.14
[0.1.0-beta.13]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.12...v0.1.0-beta.13
[0.1.0-beta.12]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.11...v0.1.0-beta.12
[0.1.0-beta.11]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.10...v0.1.0-beta.11
[0.1.0-beta.10]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.9...v0.1.0-beta.10
[0.1.0-beta.9]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.8...v0.1.0-beta.9
[0.1.0-beta.8]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.7...v0.1.0-beta.8
[0.1.0-beta.7]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.6...v0.1.0-beta.7
[0.1.0-beta.6]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.5...v0.1.0-beta.6
[0.1.0-beta.5]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.4...v0.1.0-beta.5
[0.1.0-beta.4]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.3...v0.1.0-beta.4
[0.1.0-beta.3]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.2...v0.1.0-beta.3
[0.1.0-beta.2]: https://github.com/Archway-AI/archway-commerce/compare/v0.1.0-beta.1...v0.1.0-beta.2
[0.1.0-beta.1]: https://github.com/Archway-AI/archway-commerce/releases/tag/v0.1.0-beta.1
