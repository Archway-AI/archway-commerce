# ADR: Payments wave 3, smart payment routing with multi-MID failover, and tax-inclusive pricing (`TAX-02`)

Status: **Proposed (pre-DDL).** This record authorizes no schema change, no `src/` change and no `crates/` change. Every SQL fragment below is a design sketch. Migration numbers are **TBD**. The migration registrar allocates them strictly after the wave 2 block `db/0850–0854`.

Baseline: every file, table, column, constraint, trigger and function named here was read at commit `0e54962d1f6ffae6c657af5075f55630bbfe72a9` (`m1/v1`). Where a name in the original brief does not exist at that commit, this record says so and gives the real name.

---

## 0. Executive summary and codebase baseline

### 0.1 Summary

This ADR covers two independent tracks. Each can land without the other.

- **Track A: smart payment routing, multi-MID orchestration and safe soft-decline cascading.**
  - Adds a per-org deterministic rule table in front of today's `selectRoute`, plus an ordered fallback list.
  - Freezes the chosen primary route on the checkout, as today.
  - Allows cascading only where it provably cannot double-charge:
    - pre-session failover while the primary's health circuit is open;
    - MIT retry on a fallback merchant account that shares the same vault.
  - An `unknown` gateway outcome is never cascaded.
  - Adds read-only acceptance-rate and cost-of-acceptance telemetry.
  - **This changes scope.** `docs/multi-provider-payments-adr.md` line 9 lists "automatic failover" as out of scope, and line 449 says "Never redirect existing debt to another PSP". Track A needs explicit owner sign-off to supersede the first. It keeps the second for cross-PSP MIT (see OD-A2).
- **Track B: tax-inclusive pricing (closing `TAX-02`).**
  - Takes the existing, dormant tax-inclusive plumbing to an end-to-end feature, across:
    - the Rust Wasm pricing engine;
    - the TypeScript checkout;
    - Stripe Checkout / Stripe Tax, Avalara and Anrok;
    - the Braintree and Adyen charge paths;
    - refunds, edits, drafts and subscriptions.
  - Recommended storage model: Archway **keeps one order invariant** (`total = subtotal - discount + shipping + tax`) and stores tax-included orders split into net and tax. This is the model the Shopify importer already uses and proves (`TAX-12`, `REF-23`).

### 0.2 What already exists (and changes the brief's premise)

Tax-inclusive pricing is **partly built** at the baseline. It is not absent.

| Fact | Where |
|---|---|
| Per-market switch `cm__markets.tax_inclusive boolean NOT NULL DEFAULT false` ("Prices in this market include tax (EU, UK, AU). The order then records `taxes_included`.") | `db/0283_markets.sql:37-38` |
| Checkout snapshot `cm__checkouts.taxes_included boolean NOT NULL DEFAULT false` | `db/0283_markets.sql:96-103` |
| Order snapshot `cm__orders.taxes_included boolean NOT NULL DEFAULT false` | `db/0283_markets.sql:105-114` |
| Admin GraphQL maps `taxPricingStrategy` `INCLUDES_TAXES_IN_PRICE` / `ADD_TAXES_AT_CHECKOUT` to the market flag | `src/markets/admin.ts:128`, `:178` |
| Pricing inputs carry `taxInclusive: market?.taxInclusive ?? false` | `src/pricing/load.ts:294` |
| Checkout freezes the flag: `frozenTerms(marketId, p, taxesIncluded)` | `src/checkout/start.ts:187-196`, `:632` |
| The order copies it from the checkout | `src/checkout/orders.ts:68` |
| **Refusal:** `if (inputs.taxInclusive && shopTaxMode(inputs) === "stripe_tax") throw new CheckoutRefused("unavailable", "Tax-inclusive prices are not available with Stripe Tax yet.")` | `src/checkout/start.ts:470` |
| **Refusal:** REST tax providers return `inclusiveUnsupported` from `calculateTax`, `commitSaleTax` and `reverseTax` | `src/tax/rest-provider.ts:42`, `:166`, `:176`, `:182` |
| **Refusal:** `assertRecalculable` refuses edits on a `taxesIncluded` order with tax | `src/tax/order-tax.ts:45-52` |
| **Refusal:** MIT renewal tax quote returns `null` for `terms.taxesIncluded` | `src/subscriptions/mit-order.ts:119` |
| Avalara adapter already sends `taxIncluded: doc.inclusive` per line | `src/tax/avalara-adapter.ts:38` |
| Anrok adapter already sends **`isTaxIncludedInAmount`** (not `isTaxInclusive`) per line | `src/tax/anrok-adapter.ts:42` |
| The tax quote input already has `inclusive?: boolean` | `src/tax/quote.ts:32` |
| Stripe paths hardcode `tax_behavior: "exclusive"`: session line items, the once-lines, shipping options, and the gift-tender tax calculation | `src/checkout/start.ts:756`, `:771`, `:798`, `:853-854` |
| The order-tax quote hardcodes `tax_behavior: "exclusive"` | `src/tax/quote.ts:113-114` |
| Drafts hardcode `taxes_included: false` / `taxesIncluded: false` | `src/orders/drafts.ts:376`, `:651` |
| Subscription contract creation already removes tax from the due amount for `checkout.taxesIncluded` | `src/subscriptions/contract-create.ts:131` |
| The ledger already models included tax: `cm__order_money_entries.included_tax_minor`, row checks `cm_ome_one_tax_column` and `cm_ome_tax_within_amount`, and rule `P9_tax_mode` (a `taxes_included` order's non-`stripe_tax` entries carry tax only in `included_tax_minor`) | `db/0723_order_money_ledger.sql:36`, `:91-93`, `:756-758` |
| The importer stores tax-included Shopify orders net of tax (two-row split when the net unit price does not divide by the quantity) | `src/importer/writes.ts:210-324` (`orderMoney`) |
| `tools/fake-stripe` already honours `tax_behavior: "inclusive"` on prices, shipping rates and tax calculations | `tools/fake-stripe/src/checkout.rs:101`, `:130`; `tools/fake-stripe/src/tax.rs:38`, `:79` |
| The edge test pins the gap | `src/edge/tax-shipping.test.ts:219-225` (`TAX-02 … (GAP)`); `docs/edge-cases.md:67` (`gap (medium)`) |

**What is missing:**
- a shop-level default for shops with no market;
- inclusive mode in the Rust engine;
- inclusive mode on the Stripe paths;
- lifting the four refusals (`start.ts:470`, `rest-provider.ts`, `assertRecalculable`, `mit-order.ts:119`);
- net/tax decomposition at native order placement, and on lines added by edits and exchanges;
- a correct provider rebuild at every boundary that re-derives provider inputs from stored net rows (§2.2 Stored-Net Rebuild Rule);
- external representation (webhook, Admin GraphQL) of native tax-included orders as gross, as for imported ones (§2.3);
- snapshots on drafts and subscription contracts;
- an immutability guard on `taxes_included`.

**Known defects in the dormant plumbing** (found while reviewing this record, all latent because the refusals above keep them unreachable):
- `src/checkout/tax-sale.ts:24-55` (`saleQuote`, used by `commitSale`) builds the Avalara/Anrok commit payload with `inclusive: orders.taxesIncluded`, but sends `shippingMinor: orders.shippingMinor` (stored **net** under the §2.1 model) and, when the checkout has no line snapshot, line amounts from stored **net** `cm__order_lines` (`unit*qty - discount`). With `inclusive: true` the provider would extract tax a second time from a net figure, the committed tax would not equal `orders.tax_minor`, and `commitSale` would throw `TaxReconciliationError`.
- `src/tax/order-tax.ts:56-63` (`quoteOrderTax`) passes net `order.shippingMinor` and never sets `inclusive`.
- `src/orders/imported-refunds.ts:82` (`pricesHoldTax`) and its callers in `src/events/shopify/orders.ts:405` and `src/admin-graphql/queries.ts:1059`, `:1099-1101` treat only `source = 'shopify'` orders as holding tax. A native order on a tax-inclusive market would be reported net with `taxes_included: false`.

### 0.3 Payments baseline (Track A)

| Fact | Where |
|---|---|
| `PaymentProviderId = "stripe" \| "braintree" \| "adyen"` | `src/payments/port.ts:7` |
| `Failure` union: `decline` (`funds`, `authentication`, `expired`, `other`, with `final`), `retryable` (`timeout`, `rate`, `unavailable`, with `outcome: "unsent" \| "unknown"`), `provider` (`configuration`, `unsupported`, `invalid`, `conflict`, `malformed`, with `unknown`) | `src/payments/port.ts:28-31` |
| `PaymentGatewayPort.findOperation(key, o)` | `src/payments/port.ts:58` |
| `chargeMit(p: Write & { checkoutId; amount; vault; cycleId; snapshotId; attemptNumber; claimFence }, o)` | `src/payments/port.ts:63` |
| `findOperation` is real on Braintree and `unsupported` on Stripe and Adyen | `src/payments/braintree-adapter.ts:398`; `src/payments/stripe-adapter.ts:129`; `src/payments/adyen-adapter.ts:503` |
| Decline mapping is per adapter. Stripe: `insufficient_funds`, `authentication_required`, `expired_card`. Adyen refusal codes: 38 authentication, 12 funds, 6 expired, 5/8/25/26 final. Braintree: every decline is `other`, `final: true` | `src/payments/stripe-adapter.ts:10-26`; `src/payments/adyen-adapter.ts:161-164`; `src/payments/braintree-adapter.ts:54-55` |
| Accounts `cm__payment_accounts`: `payment_provider IN ('stripe','braintree','adyen')`, UNIQUE `(org_id, payment_provider, id)`, partial unique `cm_payment_active_connection` | `db/0835_payment_routing_and_accounts.sql:9-33` |
| MIDs `cm__payment_merchant_accounts`: UNIQUE `(org_id, payment_provider, provider_account_id, id)`; FK to accounts; columns `currency`, `region`, `is_default`, `active`; frozen identity trigger | `db/0835_payment_routing_and_accounts.sql:35-56` |
| Operation journal `cm__provider_operations`: PK `(org_id, payment_provider, provider_account_id, merchant_account_id, operation_key)`; `state IN ('prepared','sent','confirmed','refused','unknown')`; `attempt_fence` | `db/0835_payment_routing_and_accounts.sql:58-79` |
| RLS for new 0835/0836 tables: `ENABLE` + `FORCE ROW LEVEL SECURITY` and policy `tenant_org` (`org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid)`), applied when the core tables already force RLS | `db/0835_payment_routing_and_accounts.sql:120-138`; `db/0836_payment_subscriptions_and_finance.sql:128-146` |
| Every migration 0835–0843 opens with `-- migrate: no-transaction` and `SET lock_timeout = '5s';` | line 1-2 of each file |
| Route triple and composite FKs `cm_<x>_route_fk`, `cm_<x>_merchant_fk` and `cm_<x>_route_pair` on checkouts, orders, payment transactions, payment attempts, cycle charges, billing attempts and more | `db/0839_payment_route_and_engine_constraints.sql:89-629` |
| Route freeze triggers `cm__checkouts_route_immutable`, `cm__orders_route_immutable`, `cm__subscription_contracts_route_immutable`, `cm__subscription_contracts_engine_immutable` | `db/0839_payment_route_and_engine_constraints.sql:713-737` |
| Sale-once indexes **`cm__provider_sale_payment_once`** and **`cm__provider_sale_session_once`**, keyed by `(org_id, provider, provider_account_id, merchant_account_id, provider_payment_id \| provider_session_id, kind)` for succeeded sales. The brief's `cm_sale_once` **does not exist** | `db/0837_payment_identity_unique_indexes.sql:120-126` |
| `cm__orders.mit_claim_id` with `cm__orders_mit_claim_ux` (one order per claim) | `db/0835_payment_routing_and_accounts.sql:174`; `db/0837_payment_identity_unique_indexes.sql:112-114` |
| One success per claim: `cm__billing_attempts_claim_success_ux` on `(org_id, cycle_charge_id) WHERE status = 'success'` | `db/0837_payment_identity_unique_indexes.sql:159-160` |
| One cycle charge per cycle: `UNIQUE (org_id, contract_id, cycle_index)` | `db/0743_subscription_cycle_charges.sql:24` |
| Billing attempts already carry the route triple, `cycle_charge_id` and `attempt_number` | `db/0836_payment_subscriptions_and_finance.sql:194-202` |
| Fees: `cm__provider_balance_transactions` (`gross_minor`, `fee_minor`, `net_minor`, `currency`), view `cm__finance_balance_transactions_v` | `db/0836_payment_subscriptions_and_finance.sql:71-107`; `db/0842_money_timeline_and_neutral_projections.sql:48-56` |
| Route selection `selectRoute(candidates, orgId, provider, currency?, region?)` requires **exactly one** match, otherwise it throws `"Missing or ambiguous payment route"`. No ranking, no fallback | `src/payments/accounts.ts:70-80` |
| Checkout loads candidates uncached in the prepared statement `checkoutPolicy`, then calls `paymentRoute()` | `src/checkout/start.ts:339-362`, `:568-579` |
| The only route cache is `verified`: Stripe-only, 15 s TTL, 512 entries FIFO, process-local; `invalidatePaymentRoutes(orgId)` bumps a generation counter. There is **no `routeCache`** and no LISTEN/NOTIFY | `src/payments/events.ts:43-51`, `:86-91` |
| MIT: claim states, `mitAttemptKey`, dispatch with `CHARGE_TIMEOUT_MS = 30_000` and `retries: 0`; `authentication` goes to `challenged` with a 15 min recovery token; `unsent` goes to `retry_due` (5/15/30 min, process-local map); `unknown` goes to reconcile; dunning `[1, 3, 7]` days | `src/subscriptions/mit-scheduler.ts:23`, `:31`, `:345-353`, `:364-412`, `:461-481` |
| MIT refuses a gateway whose route differs from the contract or the claim (`checkRoute`) | `src/subscriptions/mit-scheduler.ts:227-232` |
| Highest migration `db/0843_payment_cutover_completeness.sql`. `db/0850–0854` **do not exist** at the baseline; they are wave 2's reservation | `db/` |
| Not found at the baseline: circuit breaker, provider health per MID, acceptance metrics, NMI, Authorize.Net, Zonos | grep across `src/`, `db/`, `docs/` |

### 0.4 Rust Wasm pricing engine baseline (`crates/pricing`)

- **ABI** (`crates/pricing/src/lib.rs:1-53`):
  - Three C functions: `alloc(len) -> ptr`, `dealloc(ptr, len)` and `price(ptr, len) -> ptr`.
  - The response buffer is a 4-byte little-endian length followed by UTF-8 JSON.
  - `run(&[u8]) -> Vec<u8>` serves Rust callers. Refusals are `{"error":{"code","message"}}`.
  - **The ABI is JSON-shaped, so new fields need no ABI symbol change.**
- **Money** (`crates/pricing/src/model.rs:8-38`): `Minor(pub i64)`, serialized as a decimal string. Engine sums use `i128` (`crates/pricing/src/engine.rs:18-19`). Rounding helper: `half_up(numerator, denominator)` (`engine.rs:75-77`).
- **Tax input** (`model.rs:303-335`):
  - `TaxInput { mode: TaxMode, stripe: Option<StripeTax> }`, `TaxMode { None, Stripe }`.
  - `StripeTax { amount_minor, lines: Vec<TaxLine> }`, `TaxLine { title, amount_minor, basis_points }`.
- **Tax result** (`model.rs:353-370`, `:438-444`): `Response { engine_version, currency, subtotal_minor, discount_minor, shipping_minor, shipping_discount_minor, tax_minor, total_minor, gift_card_minor, payable_minor, … tax: TaxResult }`, `TaxResult { mode, pending, lines }`.
- **Total formula:** `let total = item_total + shipping_minor + tax_minor;` (`engine.rs:424`). Tax is "zero, or the amount Stripe Tax reported" (`engine.rs:12`, `:407-422`). The engine holds **no tax rates**.
- **Discounts:** percentage `half_up(eligible_subtotal * basis_points, 10_000).min(eligible_subtotal)`; fixed `amount.min(eligible_subtotal)` (`engine.rs:590-591`). Cumulative proportional allocation via `allocate` (`engine.rs:131-145`).
- **Build and gate:**
  - `engine.wasm` is committed at `src/pricing/engine.wasm` and rebuilt with `scripts/build-pricing-wasm.sh`.
  - `src/pricing/engine.test.ts` fails when the two disagree (`src/pricing/engine.ts:1-2`).
  - CI job `rust-wasm` runs `cargo test --locked` per crate and then "Verify committed engine.wasm matches crates/pricing" (`.github/workflows/ci.yml:247-306`).
  - The TS wire is `src/pricing/engine.ts` (`TaxMode = "none" | "stripe"` at `:14`, response struct at `:287-289`).

### 0.5 Invariant baseline

- **`order_total_adds_up`:** `where o.total_minor <> o.subtotal_minor - o.discount_minor + o.shipping_minor + o.tax_minor` (`scripts/check-invariants.sql:104-107`). Unconditional. It is run by `checkInvariants` (`src/checkout/invariants.ts:13-15`).
- **The same formula as a CHECK** for shop money: `cm__orders_shop_money_all_or_none` (`db/0283_markets.sql:116-119`).
- **Tax refunds:** `tax_reversed_within_tax_collected` (`scripts/check-invariants.sql:594-600`).
- **Refunds and edits.** `src/orders/refund-calc.ts` and `src/orders/edit-balance.ts` do **not** read `taxes_included`:
  - They work on stored unit prices, discounts and `tax_minor` (for example `refund-calc.ts:518-552`, `edit-balance.ts:88-91`, `:502-515`).
  - They are therefore correct for any order whose stored lines are net of tax, which is the importer's tax-included storage.

---

## 1. Track A: smart payment routing, multi-MID orchestration and cascading failover

### 1.1 Deterministic rule engine (`cm__payment_routing_rules`)

**Model.** Rules choose **which merchant account** (`cm__payment_merchant_accounts` row) a payment uses. They never choose a token or a browser-supplied account. Today's `selectRoute` stays the fallback when no rule matches, so a shop with no rules behaves exactly as today.

**Rule columns (all predicates nullable; NULL means wildcard):**

| Column | Type | Domain |
|---|---|---|
| `currency` | `char(3)` | `^[A-Z]{3}$` |
| `shipping_country`, `billing_country` | `char(2)` | `^[A-Z]{2}$` |
| `min_total_minor`, `max_total_minor` | `bigint` | `>= 0`, `min <= max` |
| `channel` | `text` | `checkout`, `mit_renewal`, `draft_order`, `agent` |
| `payment_method_family` | `text` | `card`, `wallet`, `apm` |
| `risk_tag`, `product_tag` | `text` | 1–64 chars |
| `on_inactive_target` (behaviour, not a predicate; `NOT NULL DEFAULT 'skip_to_next'`) | `text` | `skip_to_next`, `refuse` |

**Target.** The primary target is `(payment_provider, provider_account_id, merchant_account_id)`, held by a composite FK to `cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id)`. That unique key exists at `db/0835_payment_routing_and_accounts.sql`, UNIQUE `(org_id, payment_provider, provider_account_id, id)`. An optional ordered fallback list lives in `cm__payment_routing_fallbacks`.

**Fallback scope (pre-session versus MIT).** A fallback row names any active merchant account of the org, **including one on a different provider**, because the two failover kinds use the list differently:
- **Pre-session failover** (§1.1 kind 1) may use any fallback, cross-provider included. Nothing has been sent and no token exists yet; the checkout binds the fallback's full triple when the session opens, and the shopper tokenizes against that provider.
- **MIT cascading** (§1.2) uses only those fallbacks that pass the vault condition at dispatch time: same `payment_provider` **and** same `provider_account_id` as the claim. Cross-provider and cross-account rows are skipped for MIT, never retried.

The schema therefore binds each fallback to `cm__payment_merchant_accounts` by its own composite FK and does **not** bind it to the rule's `(payment_provider, provider_account_id)`. The rule table's `UNIQUE (org_id, id, payment_provider, provider_account_id)` from the earlier draft served only that same-account binding and is dropped. The MIT eligibility filter lives in the dispatch precondition (§1.2), not in a FK.

**Ordering and bounds:**
- Unique `(org_id, priority)` among active rules (partial unique index `WHERE retired_at IS NULL`).
- At most 50 active rules per org, enforced by a regular `BEFORE INSERT` row trigger (PostgreSQL constraint triggers are `AFTER` triggers only). The trigger function first takes `SELECT 1 FROM base.cm__shops WHERE org_id = NEW.org_id FOR UPDATE`, which serializes concurrent rule inserts for one org, and then counts active rules. Without that lock, two concurrent inserts at 49 would both pass.
- At most 2 fallbacks per rule (`position IN (1, 2)`).
- Fallbacks must name distinct merchant accounts, and none may equal the primary.

**Evaluator `evaluateRoutingRules(rules, facts)`:**
- Pure, with no I/O and no clock.
- It scans active rules in ascending `priority` and returns the first full match. The scan is O(N), with N ≤ 50.
- It returns `{ primary, fallbacks[] }`, or `null` when nothing matches.
- When a rule matches but its target account is retired, not `accepting`, or its MID is not `active`, the rule's `on_inactive_target` decides (the target test mirrors the `checkoutPolicy` filter `retired_at is null and accepting and m.active`, `src/checkout/start.ts:339-362`):
  - `skip_to_next` (default): continue the scan with the next rule.
  - `refuse`: stop and refuse the payment (`CheckoutRefused("unavailable")` at checkout; the claim stays `retry_due` for MIT). For merchants whose routing is a compliance requirement (for example a regional acquirer), falling through to a default route is worse than refusing.
  - Either way the skip is **never silent**. The evaluator returns the skipped rule IDs with the result, and the caller emits a structured `payments.routing.inactive_target` log event (`orgId`, `ruleId`, `merchantAccountId`, `reason`: `retired` | `not_accepting` | `mid_inactive`, `action`) and increments a matching counter. The evaluator itself stays pure.
- A `null` result falls through to `selectRoute`. `selectRoute` keeps its "exactly one" contract.
- `payment_method_family` and `risk_tag` are only known on some paths:
  - Checkout session creation knows the cart, addresses and currency, but usually not the method family. Rules with a non-null `payment_method_family` therefore match only on paths that know the family (MIT renewal from the vaulted method, agent payments).
  - Elsewhere such rules are treated as non-matching. This is documented, and tested.

**Read path and cache:**
- Rules are read **inside the existing `checkoutPolicy` prepared statement** as one more aggregated column. That adds no extra round trip, and zero rows when the org has no rules. This holds the SQL budget (§1.4).
- The brief's "P4 `routeCache`" does not exist. The precedent is the `verified` map in `src/payments/events.ts:43-91`: process-local, 15 s TTL, 512 entries, generation counter, `invalidatePaymentRoutes`.
- If MIT and agent paths (which do not run `checkoutPolicy`) need a cache, it follows that pattern exactly:
  - bounded (512 orgs, FIFO);
  - TTL ≤ 15 s;
  - invalidated by `invalidatePaymentRoutes(orgId)`, called **after commit** of a rule write, the way `goLiveSwitchAccount` does it.
- The TTL bounds cross-process staleness. LISTEN/NOTIFY is not introduced (OD-A4).

**Checkout route freeze:**
- The primary route is bound on `cm__checkouts` when the session opens.
- `cm__checkouts_route_immutable` (`db/0839_payment_route_and_engine_constraints.sql:713-718`) already refuses any later change to the triple. The order inherits the route, and `cm__orders_route_immutable` freezes it.
- Rules therefore change **only future checkouts**.

**Three distinct failover kinds** (never conflated):

1. **Pre-session routing (checkout, draft order, agent).**
   - Before any provider call, if the primary MID's health circuit (§1.2) is open, the evaluator's first fallback whose circuit is closed is bound instead. The fallback may be on another provider (§1.1 Fallback scope).
   - Nothing has been sent, so this cannot double-charge.
   - This is the only checkout-side failover in P8A.
2. **MIT renewal cascading.**
   - After a confirmed non-charging soft decline on a renewal attempt, a retry may go to a fallback MID **only if the vaulted payment method is usable there** and the dispatch precondition holds (§1.2). This is the only new double-charge risk in P8A, and it is guarded before dispatch.
3. **Token-portable or multi-gateway checkout retry (not in P8A).**
   - A shopper's payment method tokenized by one gateway (a Stripe PaymentMethod or confirmation token, a Braintree nonce, an Adyen encrypted card blob) **cannot be sent to another gateway**.
   - A Stripe-tokenized method can never be charged on Adyen or Braintree.
   - A cross-gateway retry after an in-session decline needs the shopper to enter the method again. Under `docs/multi-provider-payments-adr.md` line 70 and its resolved decisions, item 5, that is a **new checkout** after confirmed closure of the first.
   - P8A keeps that rule. A retry on a **second MID of the same provider account** (same vault, same token namespace) is technically possible for Braintree and Adyen, but it is deferred to OD-A3. In-session it would need to re-bind the frozen checkout route, which `cm__checkouts_route_immutable` forbids by design.

### 1.2 Safe soft-decline cascading and MIT smart retry (zero double-charge)

**Where the double-charge risk actually is.** A recording index cannot undo a second capture: once two provider charges have succeeded, `cm__billing_attempts_claim_success_ux` or a sale-once index can only refuse to *record* the second one, while the money has already moved. Guards must therefore act **before dispatch**. At checkout, P8A fails over only pre-session, before the route is frozen by `cm__checkouts_route_immutable`, so nothing has been sent and no second charge is possible. The **only new double-charge risk in P8A is MIT cascading**: a fallback-MID attempt dispatched while an earlier attempt on the same cycle charge may still have charged.

**Outcome buckets.** These are mapped from the existing `Failure` union (`src/payments/port.ts:28-31`), not from raw codes.

| Bucket | Port value(s) | Action |
|---|---|---|
| **1. Never cascade: outcome unknown** | `{kind:"retryable", outcome:"unknown"}` (timeouts, 5xx after send, thrown errors, which `dispatchMitClaim` already maps to retryable/timeout/unknown), `{kind:"provider", unknown:true}` | Reconcile first: `findOperation(key)` where supported (Braintree), the poller, or `reconcileUnknownMitClaim` (`src/subscriptions/mit-scheduler.ts:461-481`). Cascade only after the operation is confirmed not to have charged (state `refused`, or `findOperation` returns `null` after the provider's lookup window). On Stripe and Adyen, where `findOperation` is `unsupported`, an `unknown` **never** cascades: the claim waits for the webhook or poller. |
| **2. Never cascade: hard decline** | `{kind:"decline", final:true}` (Stripe `expired_card`, other final codes; Adyen 5/6/8/25/26; Braintree's every decline), and any decline with `retryAfter: "never"` (below). Includes the brief's `stolen_card`, `lost_card`, `fraud_suspected`, `invalid_account` and permanent `do_not_honor`, which adapters map to `other`/`final` | Dunning stops (`decline(l, code, final)` with `stop = final`, `mit-scheduler.ts:345-353`). No retry on **any** MID. |
| **2b. Never blind-retry: authentication** | `{kind:"decline", code:"authentication"}` (Stripe `authentication_required`, Adyen 38), or state `action` | Existing CIT recovery: `challenged` state and a 15 min recovery token (`mit-scheduler.ts:390-393`). A fallback MID cannot satisfy SCA for the customer. |
| **3. Safe to cascade or smart-retry** | `{kind:"retryable", outcome:"unsent"}` **only** from the enumerated pre-network paths below; `{kind:"decline", final:false}` (`retryAfter` `soon` or `later`), with `code:"funds"` only for the time-delayed retry, never another MID the same minute | MIT: next attempt on a fallback MID **only** under the dispatch precondition and the vault condition below, and within the card-network reattempt limits. Checkout: only pre-session (§1.1 kind 1). |

**Port refinement (P8A, additive).** To tell `processor_unavailable`, `try_again_later` and `issuer_unavailable` apart from generic `other`, the `decline` arm gains an optional `retryAfter?: "soon" | "later" | "never"` hint set by adapters. The existing `code` values do not change. `"never"` is terminal: the issuer or the card network has said not to try this card again, so the decline is treated as `final` whatever `final` says, dunning stops, and no MID is tried (bucket 2). Braintree currently maps every decline to `other`/`final: true`. Until its processor response codes are mapped, Braintree soft declines are **not** cascadable. That is the safe default.

**Card-network reattempt limits.** Moving a retry to another MID does not reset the network's view of reattempts on the card; issuers and networks see the card, not Archway's MID choice. P8A therefore:
- maps **Mastercard Merchant Advice Codes** returned with a decline (where the adapter exposes them): MAC `03` ("do not try again") and MAC `21` (payment cancellation / stop recurring) set `retryAfter: "never"`; MAC `24`–`30` (retry after a stated delay) set `retryAfter: "later"` with the delay as the earliest next attempt;
- maps **Visa decline categories**: category 1 ("issuer will never approve") sets `retryAfter: "never"`; categories 2 and 3 are retryable but count against Visa's reattempt cap;
- counts reattempts **per card across all of the org's MIDs** for the same cycle charge (a fallback attempt is a reattempt), and stops at the stricter of the dunning schedule and the network cap. The exact caps and windows, and whether each adapter surfaces MAC and category fields, are confirmed in **V-A3** before P8A Step 4 (MIT cascading) ships. Until V-A3 passes, MIT cascading stays disabled.

**MIT vault condition.** A renewal may move to fallback MID *F* only when all of the following hold:
- *F* has the **same `payment_provider` and `provider_account_id`** as the claim (one vault, one token namespace).
- *F* is `active`, and its account is `accepting` and not retired.
- `cm__customer_payment_methods` has the method with `mit_eligible = true` and a consent (`consent_id`) that covers *F*'s merchant of record.
- *F* supports the currency (`supportsVaultMit` plus the currency check that already gates acquire, `mit-scheduler.ts:254`).

Cross-PSP MIT cascading stays forbidden. It would redirect existing debt to another PSP, against `docs/multi-provider-payments-adr.md` line 449 (OD-A2).

**Dispatch precondition (checked under the claim lock and fence).** In the transaction that takes the cycle-charge row `FOR UPDATE` and advances `claim_fence` (`mit-scheduler.ts:192-213`, `:261`), before any byte leaves, an attempt on a fallback MID may start **only when every earlier attempt on that `cycle_charge_id` is in a confirmed non-charging state**:
- `refused` in `cm__provider_operations` (the provider answered with a non-charging result), or a `failure` billing attempt from a decline; **or**
- reconciled by `findOperation(key)` returning `null` (no remote charge exists) after the provider's lookup window; **or**
- one of the enumerated **pre-network `unsent` paths** below, which provably sent nothing to the charge endpoint.

Any send that may have reached the provider (`outcome: "unknown"`, `provider` with `unknown: true`, a lapsed lease on a `sent` operation) **must reconcile through `findOperation`** (or the webhook or poller where `findOperation` is `unsupported`) before any fallback-MID attempt. If the precondition does not hold, the claim stays on its current MID or waits; it never cascades.

**Pre-network `unsent` paths safe to cascade without `findOperation`** (read at `0e54962d`; this is the complete list):

| Path | Why nothing was sent |
|---|---|
| `src/payments/braintree-sdk.ts:157` | `braintreeCall` sets `outcome: write ? "unknown" : "unsent"`: only **non-write** calls (lookups, vault reads) can time out as `unsent`. A Braintree `chargeMit` is a write (`braintree-adapter.ts:319-320`), so its timeouts are `unknown` (bucket 1). |
| `src/payments/adyen-adapter.ts:464` | `vault()`: the AUTHORISATION webhook that proves the stored method has not arrived yet ("vault not yet verified"). It is a local lookup before any charge request. |

Notes on what is **not** on that list:
- `src/payments/p4-mit.ts:106` returns `unsent` from a **test double** (`gateway.chargeMit` stubbed in the repeated-`unsent` backoff test). It is not an adapter path. P8A tests may keep using it to drive the cascade, but it does not prove any real adapter can return `unsent` from `chargeMit`.
- Adyen `write()` turns every transport and HTTP failure into `unknown` (`adyen-adapter.ts:119-131`, `:268`, `:289-292`). Stripe maps rate limits and transport failures to `unknown` (`stripe-adapter.ts:21`, `:25`), and Stripe `chargeMit` is `unsupported` (`stripe-adapter.ts:133`).
- A new adapter path that returns `unsent` from a charge may be added to the list only with a test proving no request reached the provider.

**Preventive guard: at most one in-flight attempt per cycle charge.** The precondition is backed by a schema fact, not only by code:
- `cm__subscription_billing_attempts.status` gains `'dispatching'` (today `success | failure | challenged`, `db/0736_billing_attempt_decline.sql:12`). The dispatch transaction inserts the attempt as `dispatching`, with its own route triple and `attempt_number`, under the claim lock, **before** the network call. The outcome later settles it to `success`, `failure` or `challenged`. An `unknown` outcome leaves it `dispatching` until reconciliation settles it.
- A partial unique index `cm__billing_attempts_one_in_flight_ux ON (org_id, cycle_charge_id) WHERE status = 'dispatching' AND cycle_charge_id IS NOT NULL`, built `CONCURRENTLY`, makes a second concurrent or premature dispatch on the same cycle charge fail at insert, before any provider call. This is what actually prevents a cross-MID MIT double charge.
- The earlier draft's claim that `cm__provider_operations` or an order-level unique index prevents MIT double charges is withdrawn: the operation journal is keyed per MID, so two MIDs never collide there, and any order-level index fires only after both charges have moved money.

**Idempotency and audit:**
- Each attempt keeps its own operation key. `mitAttemptKey` already derives `sha256("${idempotencyKey}:${attemptNumber}")` (`mit-scheduler.ts:31`).
- The fallback attempt is a new `attempt_number` on the **same** cycle charge (claim). It writes a `cm__subscription_billing_attempts` row carrying its **own route triple**; that table already has `payment_provider`, `provider_account_id`, `merchant_account_id`, `cycle_charge_id` and `attempt_number` (`db/0836_payment_subscriptions_and_finance.sql:194-202`). The operation journal key is scoped by MID (`cm__provider_operations` PK), so the two attempts never collide there (which is exactly why it cannot be the double-charge guard).

**Double-charge guards, preventive versus detective:**
- **Preventive** (stop a second provider charge before it is sent):
  - the dispatch precondition above, under the claim lock and fence;
  - `cm__billing_attempts_one_in_flight_ux` (new): at most one `dispatching` attempt per cycle charge;
  - the existing claim state machine and fence (`claim_fence`, one dispatcher per claim lease);
  - one cycle charge per `(org_id, contract_id, cycle_index)` (`db/0743_subscription_cycle_charges.sql:24`), so a cycle has one claim to serialize on.
- **Recording guards** (refuse to record a duplicate, but cannot undo a capture): `cm__billing_attempts_claim_success_ux` (one `success` per cycle charge), `cm__orders_mit_claim_ux` (one order per claim), and `cm__provider_sale_payment_once` / `cm__provider_sale_session_once` (per MID).
- **Detective** (find anything that slipped through, for refund and alerting): `order_single_settled_sale` in `scripts/check-invariants.sql`: at most one succeeded `kind = 'sale'` `cm__payment_transactions` row per `(org_id, order_id)` across MIDs, for orders that are not split tender. It is run by `checkInvariants` and `pnpm pressure`. Per OD-A5, P8A adds **no** unique index on `cm__payment_transactions` for it: the preventive guard sits on the attempt table, and a sale-level index would only fire after both charges had settled.

**Code changes:**
- `checkRoute` (`mit-scheduler.ts:227-232`) is relaxed from "attempt route equals claim route" to "attempt route equals the claim route, or is an approved same-vault fallback of the contract's rule", and only when the dispatch precondition holds.
- The contract's route stays frozen (`cm__subscription_contracts_route_immutable`). Only the attempt row records where the money moved, and the order created from a successful attempt takes the **attempt's** route.

**Health circuit breaker (pre-session failover only):**
- Keyed by `(org_id, merchant_account_id)`.
- Fed only by **bucket 1 and bucket 3 `unsent`** outcomes and by session-creation failures. Card declines never feed it, so a burst of insufficient-funds declines cannot fail a shop over.
- Rolling window, for example 30 s. It opens when it sees ≥ 5 failures and ≥ 50 % of calls fail. Half-open probe after 30 s.
- P8A ships it **process-local** (bounded map, like `unsentDelayMinutes` at `mit-scheduler.ts:362`, capped at 4096). It is advisory only, because the correctness of failover rests on "nothing was sent", not on the breaker.
- A DB-backed window is OD-A4.

### 1.3 Acceptance-rate and cost-of-acceptance telemetry

- A read-only, `security_invoker` view, `cm__payment_acceptance_v`, following the precedent of the 0842 views `cm__finance_balance_transactions_v`.
- Grouped by `(org_id, payment_provider, merchant_account_id, currency, day)`.
- **Auth rate:** succeeded sales over all sale attempts, from `cm__payment_transactions` (kind `sale`) and `cm__subscription_billing_attempts` (status).
  - `cm__payment_attempts` (`db/0170_payment_attempts.sql`) holds **Stripe checkout failures only** (`errorCode`, `declineCode`, `src/checkout/payment-attempts.ts:43-44`).
  - Braintree and Adyen checkout declines are not recorded there today. P8A either extends the writer or reports those MIDs' auth rate as MIT-only (OD-A6).
- **Decline breakdown:** by `Failure.code` and `final`.
- **Effective fee bps:** `10_000 * sum(fee_minor) / nullif(sum(gross_minor), 0)` from `cm__provider_balance_transactions`. The arithmetic stays in SQL views. Any TS reader uses `src/money/` helpers, to respect `scripts/check-money-arithmetic.ts`.
- Under forced RLS through the base tables. **No checkout hot-path writes**: the view reads rows that are already written.
- Admin reads it through a paginated query. No materialization in P8A.

### 1.4 Schema sketches and migration safety (Track A)

```sql
-- TBD+0 (pending registrar allocation after db/0850–0854)
-- New tables only and no CONCURRENTLY index, so the whole file runs in ONE transaction: a failure leaves nothing behind,
-- and CREATE ... IF NOT EXISTS plus CREATE OR REPLACE TRIGGER make a rerun or replay idempotent.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__payment_routing_rules (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  priority integer NOT NULL CHECK (priority BETWEEN 1 AND 1000),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  currency char(3) CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  shipping_country char(2) CHECK (shipping_country IS NULL OR shipping_country ~ '^[A-Z]{2}$'),
  billing_country char(2) CHECK (billing_country IS NULL OR billing_country ~ '^[A-Z]{2}$'),
  min_total_minor bigint CHECK (min_total_minor IS NULL OR min_total_minor >= 0),
  max_total_minor bigint CHECK (max_total_minor IS NULL OR max_total_minor >= 0),
  channel text CHECK (channel IS NULL OR channel IN ('checkout', 'mit_renewal', 'draft_order', 'agent')),
  payment_method_family text CHECK (payment_method_family IS NULL OR payment_method_family IN ('card', 'wallet', 'apm')),
  risk_tag text CHECK (risk_tag IS NULL OR length(risk_tag) BETWEEN 1 AND 64),
  product_tag text CHECK (product_tag IS NULL OR length(product_tag) BETWEEN 1 AND 64),
  on_inactive_target text NOT NULL DEFAULT 'skip_to_next' CHECK (on_inactive_target IN ('skip_to_next', 'refuse')),
  payment_provider text NOT NULL,
  provider_account_id uuid NOT NULL,
  merchant_account_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  retired_at timestamptz,
  PRIMARY KEY (org_id, id),
  CHECK (min_total_minor IS NULL OR max_total_minor IS NULL OR min_total_minor <= max_total_minor),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
    REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cm__payment_routing_rules_priority_ux
  ON base.cm__payment_routing_rules (org_id, priority) WHERE retired_at IS NULL;
-- Rules are append-and-retire: the predicate and target never change; only retired_at may be set once.
CREATE OR REPLACE TRIGGER cm__payment_routing_rules_immutable BEFORE UPDATE ON base.cm__payment_routing_rules
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','priority','name','currency','shipping_country',
    'billing_country','min_total_minor','max_total_minor','channel','payment_method_family','risk_tag','product_tag',
    'on_inactive_target','payment_provider','provider_account_id','merchant_account_id','created_at','created_by');
-- 50-rule cap: a regular BEFORE INSERT row trigger (constraint triggers are AFTER-only). The function body is
--   PERFORM 1 FROM base.cm__shops WHERE org_id = NEW.org_id FOR UPDATE;   -- serializes concurrent inserts per org
--   IF (SELECT count(*) FROM base.cm__payment_routing_rules WHERE org_id = NEW.org_id AND retired_at IS NULL) >= 50
--     THEN RAISE EXCEPTION ... USING ERRCODE = 'check_violation'; END IF;
CREATE OR REPLACE FUNCTION base.cm_payment_routing_rules_cap() RETURNS trigger LANGUAGE plpgsql AS $$ /* as above */ $$;
CREATE OR REPLACE TRIGGER cm__payment_routing_rules_cap BEFORE INSERT ON base.cm__payment_routing_rules
  FOR EACH ROW EXECUTE FUNCTION base.cm_payment_routing_rules_cap();
-- plus: CREATE OR REPLACE TRIGGER for the guard that refuses clearing retired_at.

CREATE TABLE IF NOT EXISTS base.cm__payment_routing_fallbacks (
  org_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position IN (1, 2)),
  -- May differ from the rule's provider and account: pre-session failover may cross providers.
  -- MIT cascading filters to same provider + same provider_account_id at dispatch (§1.1 Fallback scope, §1.2).
  payment_provider text NOT NULL,
  provider_account_id uuid NOT NULL,
  merchant_account_id uuid NOT NULL,
  PRIMARY KEY (org_id, rule_id, position),
  UNIQUE (org_id, rule_id, merchant_account_id),
  FOREIGN KEY (org_id, rule_id) REFERENCES base.cm__payment_routing_rules (org_id, id),
  FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
    REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id)
);
-- plus: CREATE OR REPLACE TRIGGER refusing a fallback equal to the rule's primary MID, and the same immutability trigger.

-- RLS: UNCONDITIONAL on brand-new tables. Unlike 0835:120-138, this is not gated on whether the legacy core
-- tables already force RLS: a new table has no legacy readers to protect.
ALTER TABLE base.cm__payment_routing_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE base.cm__payment_routing_rules FORCE ROW LEVEL SECURITY;
ALTER TABLE base.cm__payment_routing_fallbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE base.cm__payment_routing_fallbacks FORCE ROW LEVEL SECURITY;
-- policy tenant_org on both (DROP POLICY IF EXISTS + CREATE POLICY, for rerun safety):
--   USING / WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
COMMIT;
```

```sql
-- TBD+2a (pending registrar allocation): one in-flight MIT attempt per cycle charge (§1.2 preventive guard)
-- migrate: no-transaction
-- Existing table: the CHECK swap is NOT VALID + a separate VALIDATE; each statement runs in its own transaction.
SET lock_timeout = '5s';
ALTER TABLE base.cm__subscription_billing_attempts DROP CONSTRAINT IF EXISTS cm__subscription_billing_attempts_status_check_v2;
ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm__subscription_billing_attempts_status_check_v2
  CHECK (status IN ('success', 'failure', 'challenged', 'dispatching')) NOT VALID;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm__subscription_billing_attempts_status_check_v2;
ALTER TABLE base.cm__subscription_billing_attempts DROP CONSTRAINT IF EXISTS cm__subscription_billing_attempts_status_check;
RESET lock_timeout;

-- TBD+2b, a separate file:
-- migrate: no-transaction
SET lock_timeout = '5s';
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__billing_attempts_one_in_flight_ux
  ON base.cm__subscription_billing_attempts (org_id, cycle_charge_id)
  WHERE status = 'dispatching' AND cycle_charge_id IS NOT NULL;
RESET lock_timeout;
```

- **Migration safety.**
  - `TBD+0` creates new tables only and builds no index `CONCURRENTLY`, so it is **not** marked `-- migrate: no-transaction`: the runner (`scripts/lib/migrate.ts`) applies the whole file and its ledger row in **one transaction** (a leading `BEGIN;` and trailing `COMMIT;` are unwrapped by `unwrapTransaction`), under `SET LOCAL lock_timeout = '5s'`. A failure rolls back everything, and `IF NOT EXISTS`, `CREATE OR REPLACE TRIGGER` / `FUNCTION` and `DROP POLICY IF EXISTS` make a rerun or replay a no-op. `CREATE OR REPLACE TRIGGER` needs PostgreSQL 14 or later; the registrar confirms the target version.
  - `lock_timeout = '5s'` satisfies `scripts/check-migration-safety.ts` (≤ 10 s). The `fallback ≠ primary` rule is a trigger rather than a CHECK, because a cross-table CHECK is impossible.
  - `TBD+2a` touches an existing table, so its new CHECK is added `NOT VALID` and validated in a separate statement (its own transaction under `-- migrate: no-transaction`), as the rule enforcement table requires. Re-adding after `DROP CONSTRAINT IF EXISTS` keeps a partial rerun safe. Admitting `dispatching` is compatible with `CHECK ((status = 'success') = (order_id IS NOT NULL))` (`db/0012_subscriptions.sql:146`) and `cm_required_invoice_id` (MIT rows carry `cycle_charge_id`). `TBD+2b` builds its index `CONCURRENTLY` under `-- migrate: no-transaction`, as 0837 does.
  - **RLS** is enabled and forced **unconditionally** on both new tables. `scripts/lib/migrate-rls.test.ts` must assert `relrowsecurity` and `relforcerowsecurity` on every new table, and `tenant_org` isolation.
- **Audit and rollback.** Rules are append-only, apart from `retired_at`. Rolling back a rule means retiring it and inserting the previous one. Every checkout and attempt already records the route it used, so history needs no extra audit table. An optional `cm__payment_routing_rule_events` log is OD-A7.
- **SQL budget.** With no rules configured, the `checkoutPolicy` aggregate returns an empty array within the same statement. `src/checkout/start-sql-budget.test.ts`, `page-sql-budget.test.ts` and `order-sql-budget.test.ts`, with their `*.parity.json`, must stay unchanged in statement count. MIT adds at most one indexed read per due claim (the precondition check on earlier attempts), and only when a soft decline occurred. The `dispatching` attempt row moves the attempt insert from after the outcome to before the send and adds one update when it settles; it is not on the checkout path.
- **Registration.** The new admin routes and governed actions follow the rule enforcement table: `src/shop/routes.test.ts`, `src/governance/mq7a-registry.test.ts`, and `src/events/manifest.test.ts` if a webhook topic is added.

---

## 2. Track B: tax-inclusive pricing (closing `TAX-02`)

### 2.1 Pricing semantics and exact integer math

**Where the switch lives:**
- **Per market:** the existing `cm__markets.tax_inclusive` (EU and UK inclusive, US and CA exclusive within one shop).
- **Shop default (new):** `cm__shops.prices_include_tax boolean NOT NULL DEFAULT false`. It applies **only when the cart has no market** (`cart.market_id IS NULL`). A market's explicit boolean always wins. Changing the market column to a nullable "inherit" is rejected: that would rewrite the meaning of an applied `NOT NULL DEFAULT false` column.
- **Resolution:** `taxInclusive = market ? market.tax_inclusive : shop.prices_include_tax`, in `src/pricing/load.ts:294` and `src/pricing/load-reference.ts:190`.
- **Test impact:** `TAX-02`'s column assertion `["tax_mode","tax_provider","tax_account_id"]` (`src/edge/tax-shipping.test.ts:220`) is rewritten when the column lands.

**Meaning.** Catalog, market and cart unit prices already contain destination tax. The shopper pays the displayed gross.

**Order total invariant (recommended: do not branch it):**
- Exclusive order: `total = subtotal - discount + shipping + tax`, with tax added on top. This is today's behaviour.
- Inclusive order, stored split into net and tax: `subtotal` and `shipping` are stored **net of the tax inside them**, and `tax` is the included tax. The same `total = subtotal - discount + shipping + tax` holds, and `total` equals the gross the shopper paid. This is exactly how `orderMoney` stores imported tax-included orders (`src/importer/writes.ts:210-324`), proven by `TAX-12` and `REF-23`.
- **Why not branch `order_total_adds_up`.** Today the following read stored net lines and do no tax-mode branching:
  - `scripts/check-invariants.sql:104-107`;
  - `cm__orders_shop_money_all_or_none` (`db/0283_markets.sql:116-119`), a CHECK in a migration that is already applied;
  - `src/orders/refund-calc.ts`, `src/orders/edit-balance.ts`;
  - the ledger, the reports, and the Admin GraphQL money fields.

  Storing inclusive orders gross (`total = subtotal - discount + shipping`) would need every reader, an applied CHECK, and the importer's proven model all changed. Storing them net needs none of that.
- **Rejected alternative, recorded:** store gross and branch the invariant on `taxes_included` (`… + CASE WHEN o.taxes_included THEN 0 ELSE o.tax_minor END`). This is rejected for the reasons above, and because `cm__orders_shop_money_all_or_none` cannot be changed without a constraint swap on `cm__orders`.

**Discounts on inclusive prices (EU VAT Directive 2006/112/EC Art. 79(b): price reductions by way of discount are excluded from the taxable amount):**
1. The engine applies discounts to **gross** unit prices, with today's code unchanged:
   - percentage: `half_up(eligible_gross * bp, 10_000).min(eligible_gross)`;
   - fixed: `amount.min(eligible_gross)`;
   - cumulative proportional allocation (`engine.rs:131-145`, `:590-591`).
2. Free-over thresholds and rate price bands are judged on the discounted **gross**. The shopper sees gross prices, so the threshold is a gross number.
3. Tax is then **extracted from the discounted gross**, per line: `G_i = unit_gross_i * qty_i - discount_gross_i`.
4. Storage per line: `tax_i` is the included tax. The stored row is the net unit with the gross discount. Line *i* stores `unit_price_minor * quantity = G_i + discount_gross_i - tax_i` and `discount_minor = discount_gross_i`, so `unit_price * qty - discount + tax = G_i`. This is the importer's convention (`writes.ts:280-296`), and it invents no discount.
   - Worked example: 120.00 at 20 %, with 12.00 off. `G = 108.00`, `tax = 18.00`, stored unit `102.00`, discount `12.00`. Then `102 - 12 + 18 = 108` ✓, and the taxable net is `90.00 = 108 / 1.2` ✓.

**Who computes included tax.** Archway holds **no tax rates** (`engine.rs:12`), so production never derives tax from a rate:
- With a provider (Stripe Tax, Avalara, Anrok), the provider's per-line included tax is **authoritative**. The engine and checkout accept it as they accept Stripe's exclusive amount today.
- **`tax_mode = 'none'` on an inclusive market** (or a tax-exempt buyer under Option H): the order records `tax_minor = 0` and `shipping_tax_minor = 0`, every line stores **net = gross** (`unit_price_minor` is the shopper-facing gross unit), and `taxes_included` is still `true` as the snapshot of the market's pricing mode. Nothing is extracted. The ledger writes `included_tax_minor = 0`. The merchant is responsible for any tax inside those prices, exactly as with `tax_mode = 'none'` on an exclusive market today.

**Extraction formula: test and verification oracle only.** `tax_i = half_up(G_i * r, 10_000 + r)` for integer basis points *r* (shipping: the same on the discounted shipping gross), computed with `shareMinorRounded(G_i, r, 10_000n + r)` (`src/money/money.ts:38`). Its only callers are:
- the property tests in `src/money/property.test.ts` and `crates/pricing/tests/properties.rs` (provider-shaped fixtures: net + tax = gross, tax within ½ minor unit of exact);
- the `V-B1`, `V-B2` and `V-B4` sandbox comparisons, to check that each provider's per-line included tax agrees with single-rate extraction.

No checkout, order, refund or edit path calls it. If a built-in rate table is ever added, it would become the non-provider caller, under a separate ADR.

**Rounding and penny allocation:**
- **Per-line extraction is the default.** It matches the provider's per-line results, keeps every line's net and tax self-consistent for refunds, and needs no order-level adjustment.
- When a provider returns only an order-level tax, it is distributed over lines with `allocate` (`src/money/allocate.ts:13`), weights `G_i`, caps `G_i`.
- **Non-divisible net unit price.** When `G_i + discount_gross_i - tax_i` does not divide by `qty_i`, the line is stored as two `cm__order_lines` rows, with the remainder's units one minor unit higher. This is the importer's split (`writes.ts:283-295`).
  - Native checkout must carry both rows back to one cart line (`cart_line_id` metadata).
  - The importer's refund spreading (`spread`, `shareOverTakers`, `writes.ts:233-260`) is the reference, and is moved into `src/money/` for reuse.
  - Folding the remainder into `discount_minor` was rejected because it invents a discount. A per-line `included_tax_minor` column on order lines was rejected because it would touch the immutable `cm__order_lines` trigger set (`db/0001_core.sql:572`) and every reader.
  - Which of these wins is **OD-B4**.

**Rust Wasm engine change** (P8B, `crates/pricing`):
- `TaxInput` gains `#[serde(default)] pub inclusive: bool`. JSON-compatible, so the ABI symbols (`alloc`, `dealloc`, `price`) and the framing do not change.
- Under `inclusive = true`:
  - `total = item_total + shipping_minor`, where `item_total` and `shipping_minor` are gross;
  - `tax_minor` is reported as **included** (not added);
  - `TaxResult` gains `pub inclusive: bool`;
  - `Response` gains `subtotal_net_minor` and `shipping_net_minor`, so TS never re-derives net.
  - Under `TaxMode::Stripe` with `pending: true`, the total is already final (gross), unlike exclusive mode, where the total excludes pending tax.
  - `TAX_MISMATCH` and `NEGATIVE_AMOUNT` checks stay. A new refusal, `TAX_EXCEEDS_GROSS`, fires when the included tax exceeds the taxable gross.
- `pub const VERSION` (`engine.rs:24`) bumps with `Cargo.toml` `version`.
- `src/pricing/engine.ts` adds `inclusive` to the request and response wire (`TaxMode` stays `"none" | "stripe"`). `src/pricing/wire.test.ts` covers the new fields.
- **Rebuild:** `scripts/build-pricing-wasm.sh`, commit `src/pricing/engine.wasm`, then CI `rust-wasm` "Verify committed engine.wasm matches crates/pricing" (`node --test src/pricing/engine.test.ts`).
- Property tests in `crates/pricing/tests/properties.rs`:
  - inclusive `total == item_total + shipping`;
  - `0 <= tax <= gross`;
  - exclusive output byte-identical to today for `inclusive = false`.
- TS parity: `src/pricing/differential.test.ts` and `src/pricing/load.differential.test.ts`.

**Tax-exempt and cross-border zero-rating (B2B reverse charge or export) on a VAT-inclusive store:**
- **Option H (hold gross).** The buyer pays the displayed gross. Tax is 0, and net = gross. **This is today's de facto behaviour**: `loadPricingInputs` sets `taxMode: taxExemptCustomerId ? "none" : shop.taxMode` (`src/pricing/load.ts:289`). The merchant keeps the VAT as margin.
- **Option S (strip home VAT, recommended).** The price drops to net of the home or destination VAT that the inclusive price assumed. Archway quotes the inclusive tax for the shop's home address (or the market's reference country), subtracts it from each line's gross, and charges the net with tax 0. This is the buyer-fair model for verified reverse-charge B2B and exports, and is reported to be Shopify's behaviour for tax-exempt customers. That report is **unverified**; see `V-B3` before relying on it.
- **Feasibility limit on Option S.** Stripping changes the line amounts, and the checkout freezes its lines and route when the provider session opens (`CART-09`, `cm__checkouts_route_immutable`). Option S is therefore possible **only for an exemption known before session creation**: a signed-in customer with `cm__customers.tax_exempt = true` (the same fact `loadPricingInputs` already reads as `taxExemptCustomerId`), or a draft order with `cm__draft_orders.tax_exempt`. A reverse charge that only becomes known **inside** the session (a VAT ID entered on the Stripe Checkout page, an address that turns out to be an export) cannot re-price a frozen session; it uses **Option H** (constant gross, tax 0).
- **Recommendation (OD-B1):** Option S for exemptions known before session creation; Option H for in-session reverse charge and exports, and as a shop setting (`hold_gross_for_exempt`) for merchants who sell at constant gross in every case. Option S ships only after `V-B3` (Shopify's behaviour, cited) and `V-B5` (stripped net shown before the session and sent unchanged as the session's line amounts) pass. Until then, every exemption uses Option H, which is today's behaviour.

### 2.2 Provider integration

| Provider | Change | Where |
|---|---|---|
| **Stripe Checkout and Stripe Tax** | When `taxesIncluded`: `price_data.tax_behavior: "inclusive"` on line items and once-lines; `shipping_rate_data.tax_behavior: "inclusive"`; `line_items[].tax_behavior` and `shipping_cost.tax_behavior: "inclusive"` on `tax.calculations`. Remove the `start.ts:470` refusal. The order total tax comes from Stripe's **order-level** inclusive figure: `tax_amount_inclusive` on a `tax.calculation` (already checked as `tax_amount_exclusive + tax_amount_inclusive` in `src/checkout/stripe.ts:390`) and `total_details.amount_tax` on a session. Summing per-line taxes is used only to allocate that total over lines, never as the total, because Stripe may round per line and per order differently. Never `amount_total - net` | `src/checkout/start.ts:756`, `:771`, `:798`, `:853-854`; `src/tax/quote.ts:113-114` (its `tax = amount_total - net` becomes `tax = tax_amount_inclusive` when inclusive); `tools/fake-stripe/src/tax.rs:66` already emits `tax_amount_inclusive`, and P8B verifies the fake against `V-B4` without changing it |
| **Avalara AvaTax v2** | Already sends `taxIncluded: doc.inclusive` on every line, including the `shipping` line. Remove the `inclusiveUnsupported` guards. `parse` compares `lineAmount` with `source.amountMinor`, so confirm AvaTax echoes the gross `lineAmount` for `taxIncluded` lines (**V-B1**) | `src/tax/avalara-adapter.ts:38`, `:59`; `src/tax/rest-provider.ts:166-182` |
| **Anrok REST v1** | The field is **`isTaxIncludedInAmount`** (already sent), not `isTaxInclusive`. Confirm in sandbox that `taxAmountToCollect` is the included amount (**V-B2**) | `src/tax/anrok-adapter.ts:42`, `:50-53` |
| **Braintree and Adyen** | No tax field is sent. They charge the order or checkout gross total (`totalMinor`) exactly once. Under the net/tax storage model, `total_minor` already contains the tax once, so no adapter change. Acceptance test: charge amount equals `total_minor` on an inclusive order | `src/checkout/braintree.ts`, `src/checkout/adyen.ts` |
| **NMI and Authorize.Net** | **No adapter exists** at the baseline. Out of scope | n/a |
| **Zonos (DDP)** | **No integration exists** at the baseline. Forward rule for any future landed-cost or DDP provider: a tax-inclusive home store shipping DDP cross-border first **strips the home VAT** (Option S math) and sends the **net** merchandise value to the duty provider, which then adds destination import VAT and duty. The buyer never pays home VAT plus import VAT. Recorded as a constraint on the future integration, not P8B work | n/a |

The fake servers `src/tax/fake-avalara.ts`, `src/tax/fake-anrok.ts` and `fakeTax(amount, inclusive)` (`src/tax/fake-tax-server.ts:6-7`) already take an inclusive flag. `tools/fake-stripe` already models inclusive behaviour, so P8B needs **no `tools/fake-stripe/**` change**. If one turned out to be needed, it would be a separate, explicitly scoped change.

**Ledger for Stripe Tax inclusive orders.** Two ledger rules meet here, and both hold:
- The order's **sale** entries (`kind` not `stripe_tax`) carry the included tax in `included_tax_minor` and `tax_minor = 0`, as `P9_tax_mode` requires for a `taxes_included` order (`db/0723_order_money_ledger.sql:756-758`).
- The **`stripe_tax`** bucket entry keeps its amount in `tax_minor` with `included_tax_minor = 0`, as `cm_ome_stripe_tax_bucket` requires (`db/0723_order_money_ledger.sql:95`). It records the tax liability Stripe Tax booked, which is the same figure whether the prices were inclusive or not.

So an inclusive Stripe Tax order has the tax once in the sale entries' `included_tax_minor` and once in the `stripe_tax` bucket's `tax_minor`; those are the two sides the ledger already reconciles, not a double count.

**Stored-Net Rebuild Rule.** Under the §2.1 model an inclusive order's stored lines and shipping are **net**, while the provider's original calculation was made on **gross** amounts with `inclusive: true`. Any boundary that rebuilds provider inputs from stored order rows must not mix the two: sending a net amount with `inclusive: true` makes the provider extract tax a second time. Every such boundary uses exactly one of:
- **(a) rebuild gross, send `inclusive: true`**: line gross `unit_price_minor * quantity - discount_minor + tax_minor`, shipping gross `shipping_minor + shipping_tax_minor`; or
- **(b) send stored net, send `inclusive: false`**, with the tax stated explicitly where the provider call allows it.

| Boundary | Rule | Specification |
|---|---|---|
| `src/checkout/tax-sale.ts` `saleQuote` / `commitSale` (Avalara, Anrok sale commit) | **(a)** | The commit must reproduce the session calculation, and `commitSale` requires `receipt.taxMinor === orders.tax_minor`. With a checkout snapshot, snapshot line amounts are already gross (cart prices on an inclusive market) and are sent as-is. **Without** a snapshot, each stored `cm__order_lines` row is rebuilt as `unit*qty - discount + tax_minor`. Shipping is **always** `shipping_minor + shipping_tax_minor`, never bare `orders.shipping_minor` as today (`tax-sale.ts:30`, `:51`). `inclusive: orders.taxes_included`. On exclusive orders nothing changes (line tax is not added, shipping tax is not added). |
| `src/tax/order-tax.ts` `quoteOrderTax` (edits, recalculation) | **(a)** | Gains `inclusive = order.taxesIncluded`. Existing lines are passed rebuilt gross, lines added by the edit at their gross catalogue price, and `shippingMinor` defaults to `order.shippingMinor + order.shippingTaxMinor` when inclusive (today `order.shippingMinor`, `order-tax.ts:56`). The quote returns the included tax; the edit then splits each line with the shared split helper (below). |
| `src/tax/rest-provider.ts` `reverseTax` (Avalara, Anrok credits) | **(b)** | Credit lines already carry `netMinor` and an explicit `creditTax` (`rest-provider.ts:183-189`), so the credit document is sent with `inclusive: false` even when the parent sale was inclusive; the provider must not re-extract. The `inclusiveUnsupported` guard on `reverseTax` is removed, and `document()` is called with the quote's `inclusive` cleared. |
| `src/tax/quote.ts` (Stripe `tax.calculations` transport) | pass-through | Not a rebuild point: it honours the caller's `inclusive` (`tax_behavior: "inclusive"` on lines and `shipping_cost`) and never infers it. Every caller above therefore picks (a) or (b) before calling it. |
| Order edits (`src/orders/edit.ts`, `src/orders/edit-tax.ts`) and exchanges (returns plus a new sale) | **(a)** for the quote | Quote as `quoteOrderTax`. |
| MIT renewal (`src/subscriptions/mit-order.ts`) | **(a)** | Renewal lines are priced from the contract at gross under the contract's `taxes_included`; shipping as above. |

**Lines added on a `taxes_included = true` order** (by an edit or an exchange) are split into net and included tax **at write time**, with the same shared split helper as placement (moved to `src/money/`, including the two-row split for a non-divisible net unit). Recalculating the existing lines is not enough: an added line written at gross would break `order_total_adds_up` and would be refunded with its tax twice.

**P8B gate tests (mandatory):**
- "inclusive Avalara/Anrok commit **with and without** a checkout snapshot": the committed `taxMinor` equals `orders.tax_minor`, shipping is sent gross, and no `TaxReconciliationError` is raised (`src/checkout/tax-sale.test.ts`, against `src/tax/fake-avalara.ts` and `src/tax/fake-anrok.ts`);
- inclusive shipping tax on commit and on edit quote;
- inclusive credit on refund sends net plus `creditTax` with `inclusive: false`;
- order edit and exchange adding a line on an inclusive order: the added line is stored net plus tax, `order_total_adds_up` and `order_included_tax_within_gross` hold, and its refund returns its gross once.

### 2.3 Snapshot immutability, refunds, exchanges, edits and invariants

**Snapshots:**

| Table | Today | P8B |
|---|---|---|
| `cm__carts` | none (live-priced; `CART-08`) | **No column.** The cart is priced live from its market. The checkout is the freeze point (`CART-09`) |
| `cm__checkouts` | `taxes_included` (0283) | Keep. Add an immutability trigger: **frozen at insert**, matching the `CART-09` checkout freeze. At `0e54962d` no checkout path writes `taxes_included` after insert: it is set once by `frozenTerms` in `src/checkout/start.ts:187-196` and is absent from every `update(checkouts)` call (`start.ts:894`, `:952`, `core.ts:413`, `:539`, `adyen.ts:77`, `braintree.ts:101`, `free.ts:49`, `consent.ts`, `release.ts`, `sweep.ts`, `orders.ts:758`, `:884`, `tax-sale.ts:82`, the Braintree and Adyen settlement writers, `customer/privacy.ts`, `customer/merge.ts`). A re-priced cart opens a new checkout |
| `cm__orders` | `taxes_included` (0283) | Keep. Add an immutability trigger (always frozen after insert) |
| `cm__draft_orders` | none (`drafts.ts:376`, `:651` hardcode `false`) | Add `taxes_included boolean NOT NULL DEFAULT false`, resolved when the draft is priced |
| `cm__subscription_contracts` | none | Add `taxes_included boolean NOT NULL DEFAULT false` from the originating checkout. Renewals price with it, replacing the `mit-order.ts:119` refusal and the `docs/subscriptions.md:155` known gap |

Changing `cm__markets.tax_inclusive` or `cm__shops.prices_include_tax` therefore never changes an open checkout, a placed order, a draft already priced, or a subscription contract.

**Code paths:**
- **`src/checkout/orders.ts`** (placement): when `checkout.taxesIncluded`, write lines and shipping net, with the order's tax as the included tax, using the importer's split helper moved to `src/money/`.
- **`src/tax/order-tax.ts`**: drop the `taxesIncluded` refusal in `assertRecalculable` once providers accept inclusive quotes. Edits quote under the §2.2 Stored-Net Rebuild Rule (a): `inclusive: true`, gross amounts rebuilt from stored net plus tax, shipping gross.
- **Edits and exchanges that add lines** (`src/orders/edit.ts`, `src/orders/edit-tax.ts`, exchange sales): on a `taxes_included = true` order every added line is split into net and included tax **at write time** with the shared split helper, not only the existing lines recalculated (§2.2).
- **`src/orders/refund-calc.ts` and `src/orders/edit-balance.ts`**: **no formula change** under the net/tax storage model. They already refund `unit*qty - discount` plus the line's tax share, which reconstructs gross. Tests prove gross refunds on inclusive orders.
- **`src/money/` ledger:** native inclusive orders write tax in `included_tax_minor`, satisfying `P9_tax_mode`.
- **Exchanges:** follow refunds plus a new sale, at the original order's `taxes_included`; the new sale's lines are split at write time as above.

**External representation of native tax-included orders (design call).** Today only imported orders are shown gross:
- `src/events/shopify/orders.ts:405` emits `taxes_included` only from an imported order's attribute ("only an imported order can say so");
- `pricesHoldTax` (`src/orders/imported-refunds.ts:82`) is true only for `source === "shopify"`, so the gross re-assembly in the webhook body and in Admin GraphQL (`src/admin-graphql/queries.ts:1059`, `:1099-1101`) is skipped for native orders;
- `src/orders/native-tax-included-webhook.test.ts` pins that a native order reports its placed net prices.

**Decision:** P8B extends `pricesHoldTax` to **native orders with `taxes_included = true`**, keyed on the column (not the cart attribute) for `source IS NULL`. The order webhook, Admin GraphQL and order-status page then report `taxes_included: true` and **gross** shopper-facing prices (unit price, line price, subtotal, shipping `originalPriceSet`, total), with `total_tax` as the included tax, exactly as Shopify does for a tax-included order and as Archway already does for imported ones. Consequences:
- `src/events/shopify/orders.ts:405` emits `taxes_included: o.taxesIncluded` for native orders; imported orders keep the attribute rule.
- `pricesHoldTax` becomes `(o.source === "shopify" && <attribute rule>) || (o.source === null && o.taxesIncluded)`. Its callers in `src/orders/edit.ts:185` and `imported-refunds.ts:94`, `:204` then read native inclusive orders through the same gross path; the edit path's added-line handling is re-proven for native orders.
- `src/orders/native-tax-included-webhook.test.ts` is **rewritten**: a native order on an inclusive market reports `taxes_included: true` and gross `price`, `subtotal_price` and `total_line_items_price`; the "same as without the attribute" assertion is replaced by "the column, not the attribute, decides".
- This is what justifies graduating `TAX-02` to `proven`: shopper-facing, webhook and Admin figures all agree with Shopify parity, not only the charged amount.

**Invoices and tax reports.** Stored figures stay net (§2.1); presentation differs by audience:
- Shopper-facing surfaces (storefront, order-status page, order confirmation email, webhooks, Admin GraphQL money fields) show **gross**, with "incl. tax" and the included tax amount.
- **Invoices** show, per line, the **net unit price exclusive of VAT** (EU VAT Directive 2006/112/EC Art. 226(8)): the stored `unit_price_minor` (and, for a two-row split, each row's unit), together with the VAT rate and the VAT amount (`tax_minor`), per Art. 226(8)-(10). The gross is shown as the line total payable.
- **Tax reports** (`src/reports/`) report taxable base = stored net (`unit*qty - discount`, `shipping_minor`) and tax = `tax_minor` + `shipping_tax_minor`, the same columns they read for exclusive orders, so no report formula branches on `taxes_included`.

**Invariant changes** (`scripts/check-invariants.sql`):
- `order_total_adds_up`: **unchanged** (see 2.1).
- New `order_taxes_included_from_checkout`: `o.checkout_id IS NOT NULL AND o.taxes_included IS DISTINCT FROM c.taxes_included`. This proves the freeze.
- New `order_included_tax_within_gross`: on `taxes_included` orders, each line's `tax_minor <= unit_price_minor * quantity - discount_minor + tax_minor` (the line gross), and `shipping_tax_minor <= shipping_minor + shipping_tax_minor`.

**Edge catalogue.** `docs/edge-cases.md` `TAX-02` moves from `gap (medium)` to `proven`. Its proof becomes a renamed `src/edge/tax-shipping.test.ts` test: "TAX-02 a tax-inclusive market charges gross, stores net and tax, reports gross with `taxes_included: true` externally, and Stripe sees inclusive behaviour". Graduation needs all of: gross charged, net/tax stored, provider rebuilds correct (§2.2), and native external representation gross (above). The header counts (`proven 240, fixed 21, gap 11`) are updated, and `src/edge/catalogue.test.ts` keeps them consistent.

### 2.4 Schema sketches and migration safety (Track B)

```sql
-- TBD+1 (pending registrar allocation after db/0850–0854)
-- migrate: no-transaction
-- The runner (scripts/lib/migrate.ts) then runs one statement at a time, each in its own implicit transaction, so every
-- statement locks exactly ONE table: a lock queue on one table can never hold ACCESS EXCLUSIVE on another while it waits.
-- A file that stops part way is not recorded and reruns from its first statement, so every statement is idempotent
-- (ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE TRIGGER). Constant defaults are catalog-only (fast default since PG 11): no rewrite.
SET lock_timeout = '5s';
ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS prices_include_tax boolean NOT NULL DEFAULT false;
ALTER TABLE base.cm__draft_orders ADD COLUMN IF NOT EXISTS taxes_included boolean NOT NULL DEFAULT false;
ALTER TABLE base.cm__subscription_contracts ADD COLUMN IF NOT EXISTS taxes_included boolean NOT NULL DEFAULT false;
CREATE OR REPLACE TRIGGER cm__subscription_contracts_taxes_included_immutable BEFORE UPDATE OF taxes_included ON base.cm__subscription_contracts
  FOR EACH ROW WHEN (OLD.taxes_included IS DISTINCT FROM NEW.taxes_included)
  EXECUTE FUNCTION base.refuse_column_change('taxes_included');
-- An order's tax mode never changes after insert.
CREATE OR REPLACE TRIGGER cm__orders_taxes_included_immutable BEFORE UPDATE OF taxes_included ON base.cm__orders
  FOR EACH ROW WHEN (OLD.taxes_included IS DISTINCT FROM NEW.taxes_included)
  EXECUTE FUNCTION base.refuse_column_change('taxes_included');
-- A checkout's tax mode is frozen at insert (CART-09): no checkout path writes it afterwards (§2.3).
CREATE OR REPLACE TRIGGER cm__checkouts_taxes_included_immutable BEFORE UPDATE OF taxes_included ON base.cm__checkouts
  FOR EACH ROW WHEN (OLD.taxes_included IS DISTINCT FROM NEW.taxes_included)
  EXECUTE FUNCTION base.refuse_column_change('taxes_included');
RESET lock_timeout;
```

- Additive columns with constant defaults, no CHECK or FK on existing tables, `lock_timeout` 5 s, so `scripts/check-migration-safety.ts` passes. Under `-- migrate: no-transaction` each `ALTER TABLE` / `CREATE TRIGGER` touches one table in its own transaction, so a lock wait on one table (for example a long transaction on `cm__orders`) cannot hold a lock on another while it queues; a timed-out file is simply rerun from its first statement. `CREATE OR REPLACE TRIGGER` (PostgreSQL 14+) makes reruns and replays idempotent. RLS is inherited from the existing tables. No new table is created.
- `base.refuse_column_change` (`db/0000_scratch_core.sql:14-28`) raises `immutable_column` with `check_violation` when any column named in `TG_ARGV` differs between `OLD` and `NEW`. The `WHEN` clause keeps no-op updates cheap.
- `src/db/schema.ts` adds the Drizzle columns (`shops`, `draftOrders`, `subscriptionContracts`).
- `.github/scripts/ci-scope.ts` `BACKEND_EXEMPT_RULES` needs no change. No new file is read by backend code outside `src/`.

---

## 3. Proposed migration plan (TBD, strictly after wave 2 `db/0850–0854`)

All numbers are **TBD**, pending migration registrar allocation strictly after wave 2's `db/0850–0854`, and checked by `node scripts/check-migration-order.ts <base-sha>`. The wave 2 files do not exist at `0e54962d`, so the registrar confirms the real high-water mark when this lands.

| Seq | Track | Content | Transaction mode |
|---|---|---|---|
| `TBD+0` | A | `cm__payment_routing_rules` (with `on_inactive_target`), `cm__payment_routing_fallbacks`, triggers (immutability, `BEFORE INSERT` 50-rule cap with the `cm__shops` row lock, fallback ≠ primary), **unconditional** ENABLE + FORCE RLS and `tenant_org` policies | one runner transaction (not `no-transaction`), `SET LOCAL lock_timeout = '5s'`, `CREATE OR REPLACE TRIGGER`; new tables only |
| `TBD+1` | B | `cm__shops.prices_include_tax`, `cm__draft_orders.taxes_included`, `cm__subscription_contracts.taxes_included`, three `taxes_included` immutability triggers (checkouts frozen at insert) | `-- migrate: no-transaction` + `SET lock_timeout = '5s'`: one statement, one table, one transaction; idempotent on rerun |
| `TBD+2` | A | `cm__subscription_billing_attempts` status `dispatching` (CHECK swap, `NOT VALID` + `VALIDATE`) and `cm__billing_attempts_one_in_flight_ux` (`CONCURRENTLY`); `cm__payment_acceptance_v` (security invoker). **No** `order_single_settled_sale` index (it stays a `scripts/check-invariants.sql` rule, OD-A5) | `-- migrate: no-transaction` + `SET lock_timeout = '5s'` |
| `TBD+3` | A (optional) | `cm__payment_routing_rule_events` audit log (OD-A7), or a DB-backed health window (OD-A4) | as needed |

Tracks are independent. `TBD+1` may land before `TBD+0`. Every file must also pass `scripts/check-money-arithmetic.ts` for SQL migrations numbered after its `dbAfter`.

### Open decisions for owner sign-off

The recommendations below are the **reviewer-aligned defaults** after design review. They are recommendations, not decisions: **owner sign-off is required on each before any DDL in this record is written**, and a rejected default sends the affected section back for revision.

| ID | Question | Recommended default (owner sign-off required before DDL) |
|---|---|---|
| **OD-A1** | Supersede "automatic failover" out of scope in `docs/multi-provider-payments-adr.md` line 9? | Yes, but only for pre-session failover (cross-provider allowed, nothing sent) and same-vault MIT retry behind the §1.2 dispatch precondition |
| **OD-A2** | Cross-PSP MIT cascading (Braintree contract retried on Adyen)? | No. Keep line 449. It needs new consent and a new mandate, so it is a contract migration, not a retry |
| **OD-A3** | In-session retry on a second MID of the same provider account? | Defer. It needs a re-bind exception to `cm__checkouts_route_immutable` |
| **OD-A4** | Circuit breaker persistence (process-local or DB window), and rule cache invalidation across processes (TTL or LISTEN/NOTIFY)? | Process-local plus 15 s TTL in P8A; the breaker is advisory only. Revisit with multi-instance telemetry |
| **OD-A5** | Where does the double-charge guard live? | **Preventive** on the attempt table: the dispatch precondition plus `cm__billing_attempts_one_in_flight_ux`. `order_single_settled_sale` stays a **detective** rule in `scripts/check-invariants.sql`; no unique index on `cm__payment_transactions` in P8A |
| **OD-A6** | Record Braintree and Adyen checkout declines for auth-rate telemetry? | Yes, by extending the payment attempt writer |
| **OD-A7** | Separate routing audit log? | Not needed initially. Rules are append-and-retire, every payment records its route, and inactive-target skips emit `payments.routing.inactive_target` |
| **OD-B1** | Tax-exempt or export on an inclusive store: strip home VAT (S) or hold gross (H)? | S only for exemptions known before session creation (`cm__customers.tax_exempt`, draft `tax_exempt`), gated on `V-B3` and `V-B5`; H for in-session reverse charge and exports, and as a shop setting. H everywhere until the gates pass |
| **OD-B2** | Shop default `prices_include_tax` versus requiring a primary market? | Add the shop column. Market wins when present |
| **OD-B3** | Shopify parity for dynamic tax-inclusive pricing (one gross across countries with different VAT rates)? | Out of P8B. Inclusive prices are per market, so different rates need different market prices |
| **OD-B4** | Non-divisible net unit price: two-row split (importer) or per-line `included_tax_minor`? | Two-row split, to reuse proven importer and refund code; the same helper splits lines added by edits and exchanges |

---

## 4. Phased implementation and verification matrix

**Naming note.** The phase names `P8A` and `P8B` continue the payments phase sequence. They are unrelated to the ledger rule identifiers `P8_sale_shop_total` and `P9_tax_mode` in `db/0723_order_money_ledger.sql`.

### P8A: smart routing and failover (independently gateable)

1. **Pure evaluator and port hint.**
   - `src/payments/routing.ts` (`evaluateRoutingRules`), plus a `retryAfter: "soon" | "later" | "never"` hint on `decline`.
   - Unit and property tests in `src/payments/routing.test.ts`:
     - first match wins;
     - wildcard semantics;
     - retired or inactive targets follow `on_inactive_target` (`skip_to_next` continues, `refuse` stops) and every skip is returned for the `payments.routing.inactive_target` event;
     - `retryAfter: "never"` is terminal on every MID;
     - the 50-rule bound;
     - the result is deterministic under input permutation of equal-priority-free sets.
2. **DDL `TBD+0`.**
   - `scripts/lib/migrate-rls.test.ts` asserts `ENABLE` **and** `FORCE` row level security, unconditionally, on **every** new table (`cm__payment_routing_rules`, `cm__payment_routing_fallbacks`), plus `tenant_org` isolation.
   - A concurrency test: two transactions inserting the 50th and 51st active rule for one org; exactly one succeeds (the `cm__shops` row lock in the cap trigger).
   - Rerun test: applying `TBD+0` twice is a no-op.
   - `node scripts/check-migration-safety.ts`, `node scripts/check-migration-order.ts <base-sha>`.
3. **Checkout integration.**
   - Rules in the `checkoutPolicy` aggregate, pre-session failover on an open circuit.
   - `src/checkout/start-sql-budget.test.ts`, `page-sql-budget.test.ts` and `order-sql-budget.test.ts` unchanged.
   - New `src/checkout/routing-failover.test.ts` (fake Braintree and Adyen: an open circuit on the primary leads to a fallback-bound session, including a cross-provider fallback; a primary `unknown` leaves no fallback and the checkout is refused).
4. **MIT same-vault cascade.** Blocked until `V-A3` passes (card-network reattempt limits) and DDL `TBD+2` (`dispatching` status, in-flight index) is applied.
   - Extend `src/subscriptions/mit-scheduler.ts` `checkRoute` and the dispatch transaction (insert the `dispatching` attempt, check the precondition under the claim lock and fence), with tests:
     - `unknown` never cascades, and a fallback attempt is refused while the earlier attempt is `dispatching`;
     - `unknown` cascades only after `findOperation` returns `null` (Braintree) or the poller settles it as non-charging;
     - final decline and `retryAfter: "never"` (MAC `03` / `21`, Visa category 1) stop on every MID;
     - `authentication` goes to `challenged`;
     - a pre-network `unsent` (Braintree non-write timeout, Adyen `vault()` not yet verified) cascades to a same-account MID;
     - a cross-account or cross-provider fallback is skipped for MIT;
     - two concurrent dispatchers on one cycle charge: the second `dispatching` insert fails on `cm__billing_attempts_one_in_flight_ux` **before** any gateway call (the fake gateway records one `chargeMit`), then one success and one order.
   - Extend `src/payments/p4-mit.ts` coverage (its `unsent` stub at `:106` drives the cascade path in tests).
5. **Invariants and telemetry.**
   - `order_single_settled_sale` in `scripts/check-invariants.sql` (detective only), exercised by `pnpm pressure`.
   - `cm__payment_acceptance_v` with admin route registration (`src/shop/routes.test.ts`, `src/governance/mq7a-registry.test.ts`).

### P8B: `TAX-02` tax-inclusive pricing (independently gateable)

1. **Engine.**
   - `crates/pricing` `TaxInput.inclusive`, response fields, version bump.
   - `crates/pricing/tests/properties.rs` and `rules.rs` inclusive cases.
   - `scripts/build-pricing-wasm.sh`, then CI `rust-wasm` (`cargo test --locked`, `cargo deny`/`cargo audit`, `node --test src/pricing/engine.test.ts`).
   - `src/pricing/wire.test.ts` and `src/pricing/differential.test.ts` parity.
2. **DDL `TBD+1`.** Drizzle columns; safety and order checks as above.
3. **Money helpers.** Move the importer's split and spread helpers into `src/money/`, with `src/money/property.test.ts` cases:
   - for every line, net + tax = gross;
   - the two-row split sums exactly;
   - per-line extraction `half_up(G*r, 10000+r)` is within ½ minor unit of exact.
   - `node scripts/check-money-arithmetic.ts` baseline not grown.
4. **Checkout and providers.**
   - Inclusive `tax_behavior` in `src/checkout/start.ts` and `src/tax/quote.ts`; remove the refusals in `start.ts:470` and `rest-provider.ts:166-182`.
   - Tests:
     - `src/edge/tax-shipping.test.ts` `TAX-02` rewritten (gross charged; Stripe `inclusive` on lines and shipping);
     - `src/tax/p5-tax-providers.test.ts` inclusive Avalara and Anrok quotes, commits and reversals against the fakes;
     - **gate:** "inclusive Avalara/Anrok commit with and without a checkout snapshot" in `src/checkout/tax-sale.test.ts` (committed tax equals `orders.tax_minor`; shipping sent gross; no `TaxReconciliationError`), plus inclusive shipping and the credit sent net with `inclusive: false` (§2.2 Stored-Net Rebuild Rule);
     - Stripe Tax inclusive: order tax taken from `tax_amount_inclusive`, ledger sale entries in `included_tax_minor` and the `stripe_tax` bucket in `tax_minor`, verified against `tools/fake-stripe` (unchanged);
     - Braintree and Adyen charge equals `total_minor` (`src/checkout/braintree.test.ts`, Adyen equivalent).
5. **Placement, refunds, edits, drafts, subscriptions.**
   - Net/tax storage at placement and for lines added by edits and exchanges; `assertRecalculable` relaxed; `quoteOrderTax` rebuilds gross; drafts and contracts snapshot `taxes_included`; `mit-order.ts:119` refusal removed; `pricesHoldTax` and external serialization extended to native inclusive orders.
   - Tests:
     - `src/checkout/invariants*.test.ts` with the two new invariants;
     - `src/money/refund-property.test.ts` gross refunds on inclusive orders;
     - **gate:** order edit and exchange adding a line on an inclusive order (added line stored net plus tax at write time; both invariants hold; refund returns its gross once);
     - `src/orders/native-tax-included-webhook.test.ts` **rewritten**: a native inclusive order reports `taxes_included: true` and gross prices; Admin GraphQL `totalShippingPriceSet` and line prices are gross;
     - `tax_mode = 'none'` on an inclusive market records `tax_minor = 0` and net = gross;
     - `src/orders/draft-tax.test.ts` (`taxes_included` true);
     - `src/subscriptions/multicurrency.test.ts` inclusive renewal;
     - the `docs/subscriptions.md:155` known gap closed.
6. **Catalogue.** `docs/edge-cases.md` `TAX-02` set to `proven`; counts updated; `node --test src/edge/catalogue.test.ts`.

### Sandbox verification checks (`V-*`) before live use

| ID | Check |
|---|---|
| V-A1 | Braintree and Adyen: vaulted token usable across two merchant accounts of the same provider account (Braintree vault sharing within one gateway; Adyen company-level versus merchant-level recurring details) |
| V-A2 | Adapter mapping of `processor_unavailable`, `try_again_later` and `issuer_unavailable` per provider to `retryAfter` |
| V-A3 | **Before P8A Step 4.** Card-network reattempt rules: Mastercard Merchant Advice Codes (`03`, `21` never; `24`–`30` retry-after) and Visa decline categories (1 never; 2 and 3 capped), the current caps and windows, whether reattempts on another MID of the same merchant count against them, and whether Braintree and Adyen surface MAC and category fields to the adapter |
| V-B1 | AvaTax `taxIncluded: true`: response `lineAmount` and `tax` semantics, including the shipping line `FR020100` |
| V-B2 | Anrok `isTaxIncludedInAmount: true`: `taxAmountToCollect` is the included amount |
| V-B3 | Shopify's behaviour for tax-exempt buyers on tax-inclusive stores (strip or hold), with a cited source page |
| V-B4 | Stripe Checkout inclusive session: `amount_total` equals gross, and `total_details.amount_tax` / `tax_amount_inclusive` and line-level tax agree with per-line extraction; `tools/fake-stripe` matches |
| V-B5 | **Before Option S.** A pre-identified exempt customer sees the stripped net in cart and checkout before session creation, and the provider session's line amounts equal that net (no re-price inside a frozen session) |

### Global gates per PR

- `pnpm check:guardrails`
- `pnpm --filter @archway-ai/commerce-admin test` (admin views for rules and telemetry)
- `node --test .github/scripts/ci-scope.test.ts`
- the CI `backend-checks`, `test-shard-*`, `rust-wasm` and `pressure` jobs
