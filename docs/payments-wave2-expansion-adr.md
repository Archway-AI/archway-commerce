# Payments Wave 2: NMI, Authorize.Net, landed cost and fraud providers

**Status: proposed, pre-DDL, revision 3.** Written against `0c457f5d2bbaa557fc99fb8c2184e526771e4f0a` (`m1/v1`). This record authorizes no schema or code change. It extends [multi-provider payments](multi-provider-payments-adr.md) (called "the base ADR" below) and keeps every invariant that record set. Revision 2 closed the findings of the first independent design review (replay safety of the `db/0841` revision, the order-level DDP partition, the DDP commit fulfilment gate, risk-level precedence and fraud holds on later fulfilment orders) and recorded the payments owner's decisions OD-1 to OD-4 in §7. Revision 3 closes the second review: audited terminal gate resolutions (landed-cost `waive`, fraud `overridden`) so a person can lift a gate without `syncFulfillmentOrders` re-adding it (§2.7, §3.3, §3.7), a snapshotted `hold_until_decision`, gate holds placed before fulfilment-order status is derived, reserved gate handles outside `HOLD_LIMIT`, replay-safe drops in TBD+0, a checkout-bound quote FK, and the TBD+0 test update list (§1.5).

Two things must happen before any SQL or implementation work starts:

1. Independent design review sign-off on this revision.
2. The migration registrar allocates exact migration numbers. The concurrent platform migration block holds `db/0845–0849`. This record proposes a block of five files, for example `db/0850–0854`, and calls them **TBD+0 to TBD+4** throughout.

Three tracks:

* **Track A.** `PaymentGatewayPort` providers #4 (NMI) and #5 (Authorize.Net).
* **Track B.** A new `LandedCostPort` with Zonos for Delivered Duty Paid (DDP) cross-border checkout.
* **Track C.** A new `FraudProviderPort` with Signifyd and NoFraud for fraud decisions and chargeback guarantees.

Two kinds of fact appear here. Repository facts were checked against the pinned revision and cite a file. Vendor wire facts (hosts, headers, field names, mutation names) were **not** confirmed in vendor sandboxes for this record. A few were checked early against official vendor documentation (NMI and Authorize.Net webhook signatures, the Zonos GraphQL entry point, the Signifyd v3 webhook header). §6 marks those as "docs-confirmed". Every vendor fact, docs-confirmed or not, still needs the recorded sandbox trace listed in §6 before its adapter is written and again before live rollout. Where vendor behaviour changes a design choice, the text says so.

---

## 0. Summary and existing baseline

### 0.1 Summary

| Track | Extends | New tables | Existing tables changed | Blocking items |
|---|---|---|---|---|
| A | `PaymentGatewayPort`, `ProviderFinancePort`, `cm__provider_operations`, `cm__provider_events`, checkout CSP | none | `cm__payment_accounts` domain. Conditional identity checks on 9 tables. 2 new sale-identity indexes. Guard-only replay revision of `db/0841` | OD-1 resolved: guarded replay revision of `db/0841` with three replay tests (§1.2.2) |
| B | `TaxProviderPort` partition, `scripts/check-invariants.sql`, refund planning, fulfilment holds | `cm__landed_cost_accounts`, `cm__landed_cost_operations`, `cm__landed_cost_quotes` | Additive columns on `cm__shops`, `cm__checkouts`, `cm__orders`, `cm__refunds` | OD-2 resolved: component accounting like `shipping_minor` / `tax_minor`. OD-3 resolved: ledger deferred to step 2 |
| C | `cm__order_risk_assessments`, `cm__orders.risk_level`, `cm__fulfillment_holds`, `cm__disputes` | `cm__fraud_accounts`, `cm__fraud_evaluations`, `cm__fraud_operations` | Additive columns on `cm__shops`, `cm__checkouts` | OD-4 resolved: hold only in Wave 2 |

No new npm dependency. Every adapter uses Node's built-in `fetch`, `node:crypto` (`createHmac`, `timingSafeEqual`) and `AbortSignal` deadlines, behind the existing `CallOptions` contract.

### 0.2 Baseline at the pinned revision

**Gateway port.** `src/payments/port.ts:7` defines `PaymentProviderId = "stripe" | "braintree" | "adyen"`. `PaymentGatewayPort` (`src/payments/port.ts:49–65`) and `ProviderFinancePort` (`:76–80`) are the contracts Track A implements unchanged. `Failure` (`:28–31`) already has `retryable/timeout/outcome:"unknown"`, which the NMI and Authorize.Net unknown-outcome paths need. `isLivePaymentsAllowed` (`:82–85`) gates live calls on `ARCHWAY_ALLOW_LIVE_PAYMENTS === "1"`, and that covers the new providers without change.

**Route and operation storage (db/0835).** `base.cm__payment_accounts` holds the only provider enumeration on the route tables. Its inline `CHECK (payment_provider IN ('stripe', 'braintree', 'adyen'))` (`db/0835_payment_routing_and_accounts.sql:19`) has no explicit name, so PostgreSQL named it. Every routed table references it through composite foreign keys added in `db/0839` (`cm_*_route_fk` to `(org_id, payment_provider, id)` and `cm_*_merchant_fk` to `cm__payment_merchant_accounts`). Widening this one CHECK therefore widens the route domain on every table that has a `*_route_fk`. `base.cm__provider_operations` (`db/0835:59–79`) already stores `(route, operation_key, request_digest, state ∈ prepared|sent|confirmed|refused|unknown, remote_id, attempt_fence, lease_until, next_due_at)`. That is the idempotency store for NMI and Authorize.Net. No new operations table is needed for Track A.

**Tax.** `src/tax/port.ts:10` defines `TaxProviderId = "none" | "stripe_tax" | "avalara" | "taxjar" | "anrok" | "built_in_rates"`. `TaxProviderPort` (`src/tax/port.ts:16–29`) and `cm__tax_accounts` / `cm__tax_operations` (`db/0835:81–117`) handle domestic sales tax. `tax_mode` exists on two tables only, both limited to `('none', 'stripe_tax')`: `cm__shops.tax_mode` (`db/0007_pricing.sql:15`) and `cm__checkouts.tax_mode` (`db/0007_pricing.sql:141`, `src/db/schema.ts:1174`). **`cm__orders` has no `tax_mode` column.** An order reaches its checkout's mode through `cm__orders.checkout_id`.

**Customs data already in the catalog.** `cm__variants` has `weight_grams` (`src/db/schema.ts:338`), `hs_code` (`:344`, db/0831: 4 to 12 digits, dotted groups allowed) and **`country_of_origin`** (`:346`, db/0831: ISO 3166 alpha-2, upper case). Track B needs **no catalog DDL**. `src/fulfillment/rate-port.ts:22` `CustomsItem` already carries `hsCode`, per-unit `weightGrams` and `valueMinor`. `src/markets/admin.ts:8` records that duties are not modelled today ("an import duty is collected by the carrier, not by the shop"). Track B changes that.

**Risk primitives (db/0287).** These exist and Track C reuses them:

* `cm__shops.hold_high_risk_orders boolean NOT NULL DEFAULT true` (`src/db/schema.ts:126`).
* `cm__orders.risk_level` in `LOW|MEDIUM|HIGH` (`:1301`).
* `base.cm__order_risk_assessments (org_id, id, order_id, risk_level, provider text DEFAULT 'archway', facts jsonb, created_at)`. It is append-only through trigger `cm__order_risk_assessments_append_only`, with index `cm__order_risk_assessments_order_ix` (`db/0287`, `src/db/schema.ts:2080`).
* `HoldReason` includes `"high_risk_of_fraud"` (`src/db/schema.ts:1697`, `src/fulfillment/holds.ts:23`).
* `cm__fulfillment_holds` with live-handle uniqueness `cm__fulfillment_holds_live_handle_ux (org_id, fulfillment_order_id, handle) WHERE released_at IS NULL`.
* `src/orders/risk.ts:254` `assessOrder` writes the assessment. When the level is HIGH and the shop holds high-risk orders, it puts an **order-level** hold (`cm__orders.hold_reason`) (`:262`) and queues `orders/risk_assessment_changed` (`src/events/shopify/topics.ts:172`).
* `assessOrder` compares against `previous`, read by `riskPolicy` (`src/orders/risk.ts:237–240`) as the latest `cm__order_risk_assessments` row for the order **regardless of `provider`**. It then sets `cm__orders.risk_level` to its own result (`:270–278`). It places the order-level hold only when `order.holdResolution === null && order.holdReason === null` (`:262`).
* `processPaidOrder(tx, order, awaitsStripeRisk)` (`src/orders/processing.ts:70–90`) auto-fulfils. With `awaitsStripeRisk` it calls `assessOrder` and returns early when the order is held or when `holdHighRiskOrders && !stripeRiskReady` (`:77–79`). `stripeRiskReady` is true only when the order's Stripe PaymentIntent has a stored charge (`src/orders/risk.ts:202`). `releaseFulfillmentOrderHold` (`src/fulfillment/holds.ts:107–125`) calls `syncFulfillmentOrders` and then `processPaidOrder(tx, current, true)`, so every fulfilment-hold release runs `assessOrder` again.
* `syncFulfillmentOrders` (`src/fulfillment/orders.ts:382`) runs after placement, every line, stock or fulfilment change, reroutes and moves (`src/fulfillment/move.ts:42,144`), and **can insert new fulfilment orders** (`insertFulfillmentOrder`, `:402`). A hold placed on the fulfilment orders that existed at `ensureOrder` does not cover the ones it creates later. After creating fulfilment orders and writing assignments, it derives each fulfilment order's `status` from its live holds in one loop (`deriveStatus`, `src/fulfillment/orders.ts:427–438`; any live hold gives `on_hold`). A fulfilment order holds at most `HOLD_LIMIT = 10` live holds (`src/fulfillment/holds.ts:24`). `holdFulfillmentOrder` counts every live hold against it (`:73–74`), and `releaseInput` caps `holdIds` at the same number (`:99`). `holdInput` accepts any handle up to 64 characters (`:48`).
* `releaseFulfillmentOrderHold` marks the named holds released, then calls `syncFulfillmentOrders` (`src/fulfillment/holds.ts:121`) and `processPaidOrder(tx, current, true)` (`:125`). Any gate rule that `syncFulfillmentOrders` or `processPaidOrder` evaluates therefore runs again on every release, so a gate a person lifts must already be recorded as satisfied when the release runs, or the sync re-adds it (§2.7, §3.3).
* An order-level hold blocks fulfillment (`src/fulfillment/service.ts:164`) and the confirmation email. It ends only through `resolveHold` with `released|refunded` (`src/orders/holds.ts:25,88`).

**Money.** `src/money/money.ts` provides `toMinor(major, code)` (`:43`), `fromMinor` (`:54`), `sumMinor` (`:16`) and `subtractMinor` (`:22`). These are the only permitted parsers for NMI and Authorize.Net decimal strings and Zonos amounts (AGENTS.md money rule, `scripts/check-money-arithmetic.ts`).

**Ledger.** The initial scope names `cm__order_money_ledger`. **No such table exists.** db/0723 creates `base.cm__order_money_entries` (`src/db/schema.ts:4549`). Its `kind` and `target` domains are inline CHECKs (`db/0723_order_money_ledger.sql:19–20,31`). `book`, `position_delta` and `shop_run` are generated from `kind` (`:21–30,40–47`). `docs/money-ledger-step1.md` states that **nothing writes the ledger yet**: `src/money/append.ts` is the one writer and has no caller. Ledger effects below are conditional on step-2 cutover, as in the base ADR §3.

**Order totals invariant.** `scripts/check-invariants.sql:104–107` (`order_total_adds_up`) enforces `total_minor = subtotal_minor - discount_minor + shipping_minor + tax_minor`. `:131` (`order_matches_stripe_or_is_flagged`) and `:221` (`mismatched_payment_is_held`) compare the PSP total plus gift cards with `total_minor`. `src/checkout/invariants.ts` runs this file.

**Checkout CSP.** `src/checkout/checkout-page.ts:158–191` `providerDirectives` switches on `braintree` and `adyen` and **falls through to Stripe for any other value**. `PAYMENT_DOMAINS` (`:117–122`) drives `foreignPaymentHost`, which strips other providers' hosts from tenant `img-src`. `checkoutCsp` (`:194`) refuses rather than loosening (`CheckoutCspError`). The adapter registry is `PROVIDER_ADAPTERS` in `src/checkout/asset-names.ts:77`, with `ASSETS` at `:13`.

**Webhooks and replay.** `POST /webhooks/payments/:provider/:orgId` is registered at `src/webhooks/stripe.ts:940`. Provider receivers are in `src/webhooks/payments.ts` (`receiveBraintreeWebhook` `:76`, `receiveAdyenWebhook` `:126`) and implement `PaymentWebhookVerifier` (`src/payments/events.ts:28`). `NormalizedPaymentEvent` already has `{ kind: "risk"; chargeId }`. `src/ops/provider-replay-worker.ts` `replayHandlers` (`:26–31`) maps `PaymentProviderId` to a decoder, and `drainProviderEvents` (`:55`) claims due `cm__provider_events` rows only for registered providers (`:37–41`). `cm__provider_events.provider` is unconstrained `text` (`db/0001_core.sql:679–689`). Its route columns may be all-null (`cm_provider_event_route_pair`, `db/0839:463–468`).

**Settings and secrets.** `src/shop/settings.ts:215` `ARCHWAY_SETTING_GROUPS` and `:219–223` enumerate `payments.primary`, `payments.walletProvider`, `tax.provider` and the environments. Secret setting names are listed at `:516`. Private material is sealed with `sealSecret` / `openSecret` (`src/shop/secrets.ts:55,73`) into `base.cm__shop_secrets`. The initial scope says to seal secrets "in `cm__payment_accounts`". **That table holds no credentials** (`db/0835:9–26`). Secrets go to `cm__shop_secrets`, as for Braintree and Adyen.

**Privacy.** The erasure entry point is `redactCustomer` (`src/customer/privacy.ts:469`). The base ADR's `eraseCustomer` does not exist at this revision. `redactCustomer` scrubs processed `cm__provider_events` payloads by `erased_for` subject (`:888–889`).

**RLS.** `db/activation/tenant_rls.sql` enables, forces and installs `tenant_org` on every `base.cm__*` table with an `org_id uuid` column except four directory and cron tables. New tables are covered automatically at activation. Migrations follow the `db/0835:121–142` conditional block when activation already happened.

**Repository rules that bind this design.**

* `scripts/check-migration-safety.ts:206–216`: bounded `lock_timeout` of 10 s or less.
* `:239–241`: `CREATE INDEX CONCURRENTLY` with `-- migrate: no-transaction` on existing tables.
* `:263–275`: `ADD CONSTRAINT … NOT VALID` plus a separate `VALIDATE CONSTRAINT` **in the same file**. No inline `CHECK` or `REFERENCES` inside `ADD COLUMN` on an existing table.
* `src/db/schema.test.ts:153–185`: replaying every migration must leave schema and function definitions unchanged.
* `src/governance/agent-reads.test.ts:41` `CHECK_PINNED`: every new text enum column must be listed and pinned by a CHECK.
* `scripts/oss-hygiene.ts`: no local paths or internal review tags in committed text.

### 0.3 Corrections to the initial scope, adopted here

| Initial scope says | Repository or vendor reality | This record |
|---|---|---|
| `cm__order_money_ledger` (db/0723) | Table is `cm__order_money_entries`. No live writer | Totals live on order, checkout and refund columns. The ledger projection is deferred to step 2 (OD-3) |
| Add `country_of_origin` if missing | Present on `cm__variants` since db/0831 | No catalog DDL |
| Seal credentials in `cm__payment_accounts` | Secrets live in `cm__shop_secrets` through `src/shop/secrets.ts` | `nmi.*`, `authorizenet.*`, `zonos.*`, `signifyd.*`, `nofraud.*` settings groups with sealed secret fields |
| Accept.js is PCI SAQ A | Plain Accept.js tokenizes from **merchant-rendered inputs**, which is SAQ A-EP. Only the hosted form (Accept.js "AcceptUI" lightbox iframe) or Accept Hosted is iframe or redirect capture | AcceptUI hosted form only. Accept Hosted redirect is the fallback (§1.4.1) |
| `eraseCustomer` pipeline | `redactCustomer` | Extend `redactCustomer` |
| NMI webhook `t=<ts>` gives a replay window | Docs-confirmed (V-N4): `t` is a per-delivery **nonce**, not a timestamp. No signed timestamp exists | No authenticated time window. Freshness comes from `event_id` dedupe and an authenticated Query API reread (§1.3.4) |
| (Revision 1 of this record) `cm__orders.tax_mode` enforces the DDP partition on orders | `tax_mode` exists only on `cm__shops` and `cm__checkouts` (`db/0007_pricing.sql:15,141`) | Orders check `tax_minor = 0`. The checkout's `tax_mode = 'none'` is enforced on `cm__checkouts` and joined through `checkout_id` in `scripts/check-invariants.sql` (§2.2, §2.6) |
| Authorize.Net reconcile by `refId` | `refId` is echoed in responses but is not a search key | Search key is `order.invoiceNumber` (§1.4.3) |
| P6A PayPal Fastlane "in flight" | No Fastlane code or document at this revision | Listed for sequencing only. Not verified here |

---

## 1. Track A: providers #4 NMI and #5 Authorize.Net

### 1.1 Type and registry extension points

| Location | Change |
|---|---|
| `src/payments/port.ts:7` | `PaymentProviderId = "stripe" \| "braintree" \| "adyen" \| "nmi" \| "authorizenet"`. `tsc` exhaustiveness then flags every `switch` and `Record<PaymentProviderId, …>` |
| `src/db/schema.ts` | Every `$type<"stripe" \| "braintree" \| "adyen">()` on `payment_provider` (for example `checkouts` `:1131`, `refunds` `:1509`) widens to `PaymentProviderId`. Mirror the TBD+0 constraint names |
| `src/checkout/checkout-page.ts:158–191` | Make `providerDirectives` an exhaustive `switch` with a `never` default that throws `CheckoutCspError`. **The current fall-through to Stripe would give an NMI page Stripe's hosts.** Add `PAYMENT_DOMAINS.nmi` and `PAYMENT_DOMAINS.authorizenet` (§1.3.1, §1.4.1) |
| `src/checkout/asset-names.ts:13,77` | Add `providers/nmi.js` and `providers/authorizenet.js` to `ASSETS`, the `checkout.js` cover list and `PROVIDER_ADAPTERS`. No-build modules, hashed and immutable per base ADR §7 |
| `src/shop/settings.ts:63–65,215–223,277–283,516` | `payments.primary` gains `nmi`, `authorizenet`. New groups `nmi.{securityKey†, tokenizationKey, webhookSigningKey†, environment}` and `authorizenet.{apiLoginId, transactionKey†, clientKey, signatureKey†, environment}` (†: sealed secret, added to the `:516` list). Environment values: `nmi.environment ∈ {sandbox, production}`, `authorizenet.environment ∈ {sandbox, production}`. Environment-variable fallbacks: `NMI_SECURITY_KEY`, `NMI_TOKENIZATION_KEY`, `NMI_WEBHOOK_SIGNING_KEY`, `NMI_ENVIRONMENT`, `AUTHORIZENET_API_LOGIN_ID`, `AUTHORIZENET_TRANSACTION_KEY`, `AUTHORIZENET_CLIENT_KEY`, `AUTHORIZENET_SIGNATURE_KEY`, `AUTHORIZENET_ENVIRONMENT`, following `:277–283` |
| `src/shop/settings-registry.ts:174,207,215` | Options for the two providers and `when: [{name:"payments.primary", is:["nmi"]}]` sections. Presence-only display of secrets (`readSettingsPage`) |
| `src/shop/payments.ts:24,105` | `paymentGatewayRegistry` / `paymentsFromSettings` build `nmiGateway(route, creds)` and `authorizeNetGateway(route, creds)` |
| `src/payments/` | New: `nmi-adapter.ts`, `nmi-finance.ts`, `nmi-webhooks.ts`, `nmi-settlement.ts`, `fake-nmi.ts`. Same set with `authorizenet-` prefix. Mirrors the `braintree-*` and `adyen-*` layout |
| `src/webhooks/payments.ts` | `receiveNmiWebhook` and `receiveAuthorizeNetWebhook`, dispatched from the existing `/webhooks/payments/:provider/:orgId` route (`src/webhooks/stripe.ts:940`). No new route string. `src/shop/routes.test.ts` gains the two provider values |
| `src/ops/provider-replay-worker.ts:26–31` | `handlers.set("nmi", replayNmi)` and `handlers.set("authorizenet", replayAuthorizeNet)`. Both can be serviced after account retirement, like Braintree and Adyen |
| `src/ops/log-secrets.test.ts`, `src/ops/env-check.ts` | Register the nine new env names as secrets or redacted |

Capabilities (`Capability`, `src/payments/port.ts:17–27`) for both: `supportsHostedCheckout:false`, `supportsEmbeddedElements:true`, `supportsVaultMit:true`, `supportsAsyncMethods:false`, `supportsManualCapture:true`, `supportsDisputeEvidence:false`, `supportsPayoutSync:false` (batch summaries only, as Braintree, base ADR §8), `supportsPartialRefunds:true`, and `supportedCurrencies` from the merchant account configuration, defaulting to the processor's settlement currency only. Card 3DS/SCA is **unavailable** on both until an isolated issuer-challenge surface is approved, mirroring base ADR resolved item 6. Both routes are therefore refused wherever SCA is mandatory, for example EEA cards.

### 1.2 Schema expansion without downtime

#### 1.2.1 Every provider enumeration in db/0835–0843

Each `db/0835`–`db/0843` file was read in full. This is the complete inventory of SQL that names payment providers:

| # | Object | File:line | Form | Blocks NMI/Authorize.Net rows? | Wave 2 action |
|---|---|---|---|---|---|
| 1 | `cm__payment_accounts` inline CHECK (system-named, expected `cm__payment_accounts_payment_provider_check`) | 0835:19 | `payment_provider IN ('stripe','braintree','adyen')` | **Yes**: no account row, so every route FK fails | Supersede with named `cm_payment_account_provider_domain` (TBD+0). Replay-safe: the CHECK is inside `CREATE TABLE IF NOT EXISTS`, so replay never re-adds it |
| 2 | `cm__provider_sale_payment_once` (unique index) | 0837:21,120–122 | `WHERE provider IN ('stripe','braintree','adyen') AND kind='sale' AND status='succeeded' AND provider_payment_id IS NOT NULL` | No, but leaves new sales **without the once-only guard** | Add parallel `cm__provider_sale_payment_once_w2` (TBD+1) |
| 3 | `cm__provider_sale_session_once` (unique index) | 0837:22,124–126 | same, on `provider_session_id` | same | Add parallel `cm__provider_sale_session_once_w2` (TBD+1) |
| 4 | `cm_ome_tender_domain` on `cm__order_money_entries` | 0839:683–691 | `tender IS NULL OR tender IN ('stripe','gift_card','manual','braintree','adyen')` | Only once a ledger writer exists (none today) | **Deferred** to ledger step 2 (OD-3). Also re-asserted by 0841:64–78, so supersession has the OD-1 replay problem |
| 5 | `base.cm__guard_sale_payment()` + trigger `cm__sale_payment_immutable` | 0841:22–40 | Promotion allowed for `stripe` (session to `pi_`) or `provider IN ('braintree','adyen')` | Only on UPDATE of `provider_payment_id` | **Avoided by design** (§1.2.3): NMI and Authorize.Net sales insert their final transaction ID and never promote |
| 6 | trigger `cm__payment_session_collision` | 0841:46–50 | `WHEN (OLD.provider IN ('braintree','adyen') …)` | No (never fires for new providers) | None. Insert-final makes it moot |
| 7 | `cm_payment_txn_provider_domain` on `cm__payment_transactions` | 0841:80–104 | `provider IN ('stripe','braintree','adyen') AND gift_card_id IS NULL AND kind <> 'manual' OR …gift_card… OR …manual…` | **Yes** | Supersede with `cm_payment_txn_provider_domain_w2` (TBD+0, OD-1) |
| 8 | `cm_required_checkout_session_id` on `cm__orders` | 0841:126–137 | `CASE WHEN (payment_provider IN ('braintree','adyen') OR mit_claim_id IS NOT NULL) IS TRUE THEN neutral ids ELSE stripe_checkout_session_id IS NOT NULL END` | **Yes** (falls to the Stripe arm) | Supersede, `_w2` (OD-1) |
| 9 | `cm_required_amount_total_minor` on `cm__orders` | 0841:142–153 | `… IN ('braintree','adyen') … ELSE stripe_amount_total_minor IS NOT NULL` | **Yes** | Supersede, `_w2` (OD-1) |
| 10 | `cm_required_object_id` on `cm__payment_transactions` | 0841:158–169 | `provider IN ('braintree','adyen') … ELSE stripe_object_id IS NOT NULL` | **Yes** | Supersede, `_w2` (OD-1) |
| 11 | `cm_required_dispute_id` on `cm__disputes` | 0841:174–185 | same shape | **Yes** | Supersede, `_w2` (OD-1) |
| 12 | `cm_required_payment_method_id` on `cm__customer_payment_methods` | 0841:217–228 | same shape | **Yes** | Supersede, `_w2` (OD-1) |
| 13 | `cm_required_customer_id` on `cm__customer_payment_methods` | 0841:233–244 | same shape | **Yes** | Supersede, `_w2` (OD-1) |
| 14 | `cm_required_payment_intent_id` on `cm__payment_attempts` | 0841:249–260 | same shape | **Yes** | Supersede, `_w2` (OD-1) |
| 15 | `cm_required_minor` on `cm__refund_plans` | 0841:265–276 | same shape | **Yes** | Supersede, `_w2` (OD-1) |
| 16 | `cm_required_subscription_id`, `cm_required_invoice_id` | 0841:190–212 | engine-based, provider-neutral | No | None |
| 17 | `cm_{checkouts,orders,payment_transactions,refunds,disputes,return_settlements,draft_orders,payment_attempts,refund_plans,subscription_cycle_charges,subscription_billing_attempts,customer_payment_methods,agent_payment_attempts}_complete` | 0843:24–163 | `(payment_provider IN ('braintree','adyen')) IS NOT TRUE OR route complete` | No: passes vacuously, which leaves new providers **unenforced** | Add parallel `cm_*_complete_w2` (TBD+0) |
| 18 | `cm_subscription_contracts_complete` | 0843:114–123 | `billing_engine='stripe_billing' AND payment_provider='stripe' OR billing_engine='archway_mit' AND ids` | No: new providers take the MIT arm | None |
| 19 | `base.cm__provider_money_timeline_rows` | 0842:12–44 | `p.provider IN ('stripe','braintree','adyen') AND p.provider = o.payment_provider …` | **Yes, a semantic error**: a new provider's placement payment is not marked `first`, so `src/orders/edit-balance.ts` counts it as a later payment | New function `base.cm__routed_money_timeline_rows` (TBD+0) and switch `edit-balance.ts`. The frozen 0842 function stays byte-identical, following the `db/0732` to `db/0842` precedent |
| 20 | `cm_order_mit_complete`, all `cm_*_route_fk`, `cm_*_merchant_fk`, `cm_*_route_pair`, engine domains | 0839, 0843 | provider-neutral (FK to `cm__payment_accounts`) | No | None. Widening #1 widens them all |

No other trigger, function, view or index in `db/0835`–`db/0843` names a provider. Views in 0842 are `SELECT *` projections.

#### 1.2.2 Superseding the provider-neutral constraints (OD-1)

Constraints #7–#15 sit in 0841 inside `pg_temp.cm_needs_constraint` guards (`db/0841:6–20`). On replay, a guard **re-adds** a missing constraint (`NOT VALID` then `VALIDATE`), and it **raises** if a same-named constraint has a different definition. So:

* Redefining a constraint under its **existing name** makes 0841 replay raise `Unexpected definition`. Rejected.
* Adding `_w2` and dropping the old name makes 0841 replay re-add the narrow constraint. On a fresh replay database, `VALIDATE` passes and `src/db/schema.test.ts:185` fails with "changed the schema on replay". On a database holding NMI rows, the re-add fails `VALIDATE`.

The repository has one precedent: commit `8b551696` added the guard `IF to_regprocedure('base.cm__guard_sale_payment()') IS NULL` to `db/0624` as an **approved replay revision**, with old and new SHA-256 values in `scripts/lib/migration-replay-revisions.ts:59` and coverage in `scripts/lib/migrate.test.ts:662` ("0841 upgrades the original 0624 sale trigger and replaying 0624 preserves the payment guard").

**OD-1 (resolved, §7): option (a), a guard-only, guarded-`VALIDATE` replay revision of `db/0841`.** Deferring providers #4 and #5 until a release that squashes 0841 was rejected. The initial scope's "zero edits to frozen migrations" therefore has exactly one approved exception in Wave 2, and it adds guards only.

**Why every part of each block needs a guard.** Each of the nine blocks for #7–#15 has these statements:

1. A `DO` block that adds the constraint `NOT VALID` when `cm_needs_constraint` says it is missing.
2. An **unguarded top-level** `ALTER TABLE … VALIDATE CONSTRAINT <name>;` outside any `DO` block (`db/0841:90, 139, 155, 171, 187, 230, 246, 262, 278`).
3. Only for #7: a `DO` post-check (`db/0841:91–104`) that raises `Missing validated cm_payment_txn_provider_domain` unless the constraint exists and is validated, then drops the legacy system-named check it replaced, `cm__payment_transactions_check`.
4. For #8–#15: an `ALTER COLUMN stripe_* DROP NOT NULL` (`db/0841:140, 156, 172, 188, 231, 247, 263, 279`). It is idempotent and stays unguarded.

After TBD+0 drops `<name>`, guarding only (1) is not enough: on replay, (2) fails with `constraint "<name>" … does not exist` and (3) raises. The revision therefore guards (1), (2) and the `<name>` part of (3):

```sql
-- db/0841 revised shape, shown for #7. #8-#15 use the same guarded ADD and guarded VALIDATE (they have no post-check).
-- New helper beside pg_temp.cm_needs_constraint (db/0841:6-20):
CREATE OR REPLACE FUNCTION pg_temp.cm_superseded(target regclass, constraint_name text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT FROM pg_constraint WHERE conrelid = target AND conname = constraint_name || '_w2') $$;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_transactions', 'cm_payment_txn_provider_domain')
     AND pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_txn_provider_domain', $def$…unchanged…$def$) THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_txn_provider_domain CHECK (…unchanged…) NOT VALID;
  END IF;
END $$;
-- Was a top-level statement. It runs only while the _w2 successor is absent.
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_transactions', 'cm_payment_txn_provider_domain') THEN
    EXECUTE 'ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_txn_provider_domain';
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_transactions', 'cm_payment_txn_provider_domain') THEN
    IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_txn_provider_domain', $def$…unchanged…$def$)
       OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__payment_transactions'::regclass
                      AND conname = 'cm_payment_txn_provider_domain' AND convalidated) THEN
      RAISE EXCEPTION 'Missing validated cm_payment_txn_provider_domain';
    END IF;
  END IF;
  -- NOT guarded by cm_superseded: a database that never reached this point still drops the legacy check.
  IF NOT pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm__payment_transactions_check', $def$…unchanged…$def$) THEN
    ALTER TABLE base.cm__payment_transactions DROP CONSTRAINT cm__payment_transactions_check;
  END IF;
END $$;
```

Rules for the revision:

* `cm_superseded` skips **only** the statements about the constraint that `_w2` replaced: its ADD, its VALIDATE and, for #7, its existence-and-validated post-check. The `cm__payment_transactions_check` drop in the #7 post-check stays unconditional, guarded only by its existing `cm_needs_constraint` definition check, as today. The `DROP NOT NULL` statements stay unguarded.
* The `EXECUTE` string keeps the literal `ALTER TABLE <table> VALIDATE CONSTRAINT <name>` text, which the `VALIDATE` pattern in `scripts/check-migration-safety.ts:223` matches. The file keeps passing `pnpm check:guardrails`.
* Apart from the `cm_superseded` helper and these guards, every byte of `db/0841` is unchanged, including the `cm_ome_tender_domain` block (#4, deferred, not superseded in Wave 2) and the trigger definitions.
* The revised SHA-256 is registered beside the original in `scripts/lib/migration-replay-revisions.ts`, as for `0624_stripe_sale_identity.sql` (`:59`). The migration ledger keys applied files by name and accepts either hash. Hosted databases that applied the original are not re-run.
* The revision lands in the same PR as TBD+0 and never before it. The guard is inert until a `_w2` constraint exists.

**Required replay tests** in `scripts/lib/migrate.test.ts` (P6B gate, modelled on `:662`):

1. **Fresh database replay.** Apply every migration including the revised 0841 and TBD+0, then replay every file. `src/db/schema.test.ts:153–185` sees no schema or function change. The old constraint names stay absent and every `_w2` name stays present and validated.
2. **Upgrade, then TBD+0, then replay of the revised 0841.** Start from a database whose ledger records the **original** 0841 hash (set the checksum as `:672` does for 0624), apply TBD+0, then run the revised 0841. It succeeds, re-adds none of the nine old constraints, and leaves the schema unchanged.
3. **Replay over NMI rows.** After TBD+0 and TBD+1, insert NMI and Authorize.Net orders, sale transactions, refund plans and customer payment methods that the old narrow constraints would reject. Replay the revised 0841. It succeeds, validates nothing against those rows, and every row survives.

**Provider-neutral `_w2` predicates.** No `_w2` constraint names a Wave 2 provider. The route FKs (`cm_*_route_fk`, for example `cm_payment_transaction_route_fk` on `(org_id, provider, provider_account_id)` → `cm__payment_accounts (org_id, payment_provider, id)`, `db/0839:185–192`) confine every routed provider value to the `cm__payment_accounts` domain. The `cm_*_complete_w2` checks make a route mandatory for every provider except Stripe (and, on `cm__payment_transactions`, `gift_card` and `manual`). Together they mean that **adding provider #6 requires widening only `cm_payment_account_provider_domain`**, plus code, and no further supersession:

```sql
-- TBD+0 sketch. One ADD NOT VALID and one VALIDATE per constraint, each in its own autocommit.
-- Replay-safe (src/db/schema.test.ts:153-185): every ADD sits in a DO block guarded by the pg_temp.cm_needs_constraint
-- helper copied from db/0841:6-20 (shown once below, elided for the rest), VALIDATE of an already validated
-- constraint is a no-op, and every DROP is DROP CONSTRAINT IF EXISTS or a DO block that checks pg_constraint first.
-- migrate: no-transaction
SET lock_timeout = '5s';
-- The one provider enumeration that remains. Provider #6 widens only this CHECK.
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_accounts', 'cm_payment_account_provider_domain',
       $def$CHECK ((payment_provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text, 'nmi'::text, 'authorizenet'::text])))$def$) THEN
    ALTER TABLE base.cm__payment_accounts ADD CONSTRAINT cm_payment_account_provider_domain
      CHECK (payment_provider IN ('stripe', 'braintree', 'adyen', 'nmi', 'authorizenet')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_accounts VALIDATE CONSTRAINT cm_payment_account_provider_domain;
-- Drop the system-named inline check only after confirming its catalog definition, as db/0841:71-77 does for
-- cm__order_money_entries_tender_check. Absent (replay, or already dropped): nothing to do. Present with any other
-- definition: raise, never drop.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__payment_accounts'::regclass
             AND conname = 'cm__payment_accounts_payment_provider_check') THEN
    IF pg_temp.cm_needs_constraint('base.cm__payment_accounts', 'cm__payment_accounts_payment_provider_check',
         $def$CHECK ((payment_provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text])))$def$) THEN
      RAISE EXCEPTION 'Unexpected definition of cm__payment_accounts_payment_provider_check';
    END IF;
    ALTER TABLE base.cm__payment_accounts DROP CONSTRAINT cm__payment_accounts_payment_provider_check;
  END IF;
END $$;

-- Route completeness first, so no unrouted non-Stripe row can exist once the provider domain below is neutral.
ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_transactions_complete_w2
  CHECK ((provider NOT IN ('stripe', 'gift_card', 'manual')) IS NOT TRUE
         OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_transactions_complete_w2;
ALTER TABLE base.cm__orders ADD CONSTRAINT cm_orders_complete_w2
  CHECK ((payment_provider <> 'stripe') IS NOT TRUE
         OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_orders_complete_w2;
-- Same for the other 11 *_complete tables in row #17 (payment_provider <> 'stripe'). Old *_complete constraints stay unchanged (replay-safe).

ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_txn_provider_domain_w2
  CHECK ((provider NOT IN ('gift_card', 'manual') AND gift_card_id IS NULL AND kind <> 'manual')
      OR (provider = 'gift_card' AND gift_card_id IS NOT NULL AND kind <> 'manual')
      OR (provider = 'manual' AND gift_card_id IS NULL AND kind = 'manual' AND status = 'succeeded')) NOT VALID;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_txn_provider_domain_w2;
ALTER TABLE base.cm__payment_transactions DROP CONSTRAINT IF EXISTS cm_payment_txn_provider_domain;

ALTER TABLE base.cm__orders ADD CONSTRAINT cm_required_checkout_session_id_w2
  CHECK (CASE WHEN (payment_provider <> 'stripe' OR mit_claim_id IS NOT NULL) IS TRUE
              THEN (provider_session_id IS NOT NULL OR provider_payment_id IS NOT NULL OR mit_claim_id IS NOT NULL)
              ELSE stripe_checkout_session_id IS NOT NULL END) NOT VALID;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_required_checkout_session_id_w2;
ALTER TABLE base.cm__orders DROP CONSTRAINT IF EXISTS cm_required_checkout_session_id;
-- Same pattern for #9-#15: replace "payment_provider IN ('braintree','adyen')" with "payment_provider <> 'stripe'"
-- (and "provider IN ('braintree','adyen')" with "provider NOT IN ('stripe','gift_card','manual')" on cm__payment_transactions),
-- each predecessor dropped with DROP CONSTRAINT IF EXISTS after its _w2 successor is validated.
RESET lock_timeout;
```

A Stripe row with a NULL route stays legal, as today. A row naming any other provider must carry a route, and the route FK then requires a `cm__payment_accounts` row whose `payment_provider` passed `cm_payment_account_provider_domain`. An unknown provider string therefore cannot be stored on any routed table. The TBD+1 sale-identity indexes (§1.2.3) use the same exclusion form and also need no change for provider #6.

Order of operations and NULL semantics:

* Every new constraint is added `NOT VALID` and validated **before** its predecessor is dropped. No row is ever unconstrained.
* On every existing row the `_w2` CHECKs accept exactly what their predecessors accept. Today the only routed non-Stripe rows are Braintree and Adyen, where `<> 'stripe'`, `NOT IN ('stripe','gift_card','manual')` and `IN ('braintree','adyen')` agree. A NULL provider takes the `ELSE` (legacy Stripe) arm in both, because `NULL <> 'stripe'` is NULL and `IS TRUE` is false. So `VALIDATE` cannot fail on rows that satisfied the predecessor. For new provider values, `cm_payment_txn_provider_domain_w2` alone is looser than its predecessor. That is why `cm_payment_transactions_complete_w2` is validated first, and with the route FK it confines the provider domain again. It still scans under `SHARE UPDATE EXCLUSIVE`, which does not block reads or writes.
* `DROP CONSTRAINT` takes `ACCESS EXCLUSIVE` briefly. The 5 s `lock_timeout` bounds the wait. Each DROP is its own autocommit statement. Retry restarts at the first incomplete step through catalog guards (the `cm_needs_constraint` idiom, copied as `pg_temp` helpers into the new file).
* Hot tables are touched in application lock order: `cm__checkouts` → `cm__orders` → money children (`cm__payment_transactions`, `cm__refunds`, `cm__refund_plans`, `cm__disputes`, `cm__payment_attempts`) → `cm__customer_payment_methods`. One table lock at a time.
* `src/governance/agent-reads.test.ts:41` `CHECK_PINNED` already lists `payment_accounts.payment_provider` and the routed `*.payment_provider` columns as `FIXED_LIST`. The pin test reads `pg_get_constraintdef` and must accept the new constraint names.

#### 1.2.3 Insert-final sale identity

Braintree and Adyen sales may insert with a session placeholder and promote later. That is why `cm__guard_sale_payment` exists. NMI's Direct Post response and Authorize.Net's `createTransactionResponse` both return the gateway transaction ID **synchronously** (V-N1, V-A1). Wave 2 therefore writes a `cm__payment_transactions` sale row **only after** the operation is `confirmed`, with final `provider_payment_id = provider_object_id = <transaction id>`. Rows are never updated afterwards. An `unknown` outcome lives only in `cm__provider_operations` until reconciled (§1.3.3, §1.4.3).

Consequences:

* Trigger `cm__sale_payment_immutable` (0841:38–40) never fires for NMI or Authorize.Net, so `base.cm__guard_sale_payment()` is not redefined. That avoids a second replay revision.
* `cm__payment_transactions_route_immutable` (0841:56–63) and the base `cm__payment_transactions_immutable` (0841:52–54) still protect the row.
* The parallel unique indexes (#2, #3) provide once-only sales:

```sql
-- TBD+1 sketch
-- migrate: no-transaction
SET lock_timeout = '5s';
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_sale_payment_once_w2
  ON base.cm__payment_transactions (org_id, provider, provider_account_id, merchant_account_id, provider_payment_id, kind)
  WHERE provider NOT IN ('stripe', 'braintree', 'adyen', 'gift_card', 'manual')
    AND kind = 'sale' AND status = 'succeeded' AND provider_payment_id IS NOT NULL;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_sale_session_once_w2
  ON base.cm__payment_transactions (org_id, provider, provider_account_id, merchant_account_id, provider_session_id, kind)
  WHERE provider NOT IN ('stripe', 'braintree', 'adyen', 'gift_card', 'manual')
    AND kind = 'sale' AND status = 'succeeded' AND provider_session_id IS NOT NULL;
RESET lock_timeout;
```

Before trusting `IF NOT EXISTS`, use the repair loop from `db/0837:6–68`: verify `indisvalid` and the exact definition, and move an invalid build aside for `DROP INDEX CONCURRENTLY`. The predicate is disjoint from #2 and #3, so no row is covered twice. Both indexes must exist and be valid before any route for these providers is set `accepting = true`. The account bootstrap CLI refuses otherwise.

#### 1.2.4 Money timeline function

TBD+0 installs `base.cm__routed_money_timeline_rows(p_org uuid, p_order uuid)`. Its body is the db/0842 function (`:12–44`) with the routed arm changed from `p.provider IN ('stripe','braintree','adyen')` to `p.provider NOT IN ('gift_card','manual')`. The Stripe legacy, invoice, gift and Shopify branches are kept byte-for-byte. `src/orders/edit-balance.ts` switches to the new name in the same PR. The db/0842 function stays installed and unused, so replaying 0842 is a no-op on the live path. Test `src/orders/edit-balance.test.ts`: one fixture per provider asserting placement is excluded exactly once and later payments still count.

### 1.3 Provider #4: NMI (Network Merchants)

#### 1.3.1 Tokenization: Collect.js (SAQ A when inline iframes are used)

* The browser loads Collect.js from the NMI gateway host with `data-tokenization-key` (public). Collect.js mounts **gateway-hosted iframes** for card number, expiry and CVV, then returns a single-use `payment_token`. PAN and CVC never touch Commerce DOM, storage, logs or agents (base ADR §1).
* `src/checkout/assets/providers/nmi.js` implements `CheckoutAdapter` (`mount`, `update`, `confirm`, `destroy`, base ADR §7). It sends only `payment_token` to the same-origin grant/confirm path. The server calls `confirm({sessionId, token})`.
* **CSP.** NMI publishes one gateway host for test and live (V-N2). Test or live is decided **by the key, not the host**, so CSP cannot separate sandbox from production. Separation is enforced at configuration: `nmi.environment` must match the account's `live` flag (`cm__payment_accounts.live`), and `isLivePaymentsAllowed` gates dispatch. Additions over the strict base, with Commerce's existing `'self'` base kept:

| Directive | Addition (NMI module only) |
|---|---|
| `script-src` | `https://secure.networkmerchants.com` (exact host per V-N2; white-label hosts such as `secure.nmi.com` only from a closed allowlist, chosen per account) |
| `frame-src` | same host |
| `connect-src` | same host |
| `img-src` | ∅ |
| `style-src` | ∅. Collect.js `customCss` styles inside the gateway iframe. If report-only traces show injected inline styles in the parent document, the module is **refused**, never given `unsafe-inline` |
| `form-action` | `'none'`. Collect.js posts nothing from the parent page: the token comes back to a JavaScript callback and the adapter sends it to the same origin by `fetch` |

**`form-action` rule.** `providerDirectives` sets `form-action` per provider (`src/checkout/checkout-page.ts:158–191`, emitted at `:209`): `'none'` for Stripe (`:185`) and Braintree (`:169`), whose hosted fields return tokens to script, and `'self'` for Adyen (`:174`), whose redirect 3DS flow submits a form back to this origin. Wave 2 follows the same rule. A module whose card capture returns a token to a script callback gets `'none'`: NMI Collect.js inline fields and Authorize.Net AcceptUI. Only a module that submits a form from the checkout document gets `'self'`, and never a vendor host. Accept Hosted (§1.4.1) leaves by a server `303` top-level navigation, which `form-action` does not govern (`:85`), so it keeps `'none'` unless its own review finds a form post. 3DS stays unavailable on both providers (§1.1), so neither needs Adyen's `'self'` arm.

`PAYMENT_DOMAINS.nmi = ["networkmerchants.com", "nmi.com"]`, so tenant images on those domains are stripped from `img-src`. Collect.js "lightbox" mode is excluded. Only inline iframe fields are used.

#### 1.3.2 Server API

* Direct Post API `POST https://secure.networkmerchants.com/api/transact.php` with `application/x-www-form-urlencoded`. Query API `POST https://secure.networkmerchants.com/api/query.php` (V-N1). Native `fetch`. `AbortSignal.timeout(deadline)` honours `CallOptions.timeoutMs`. Writes use zero retries and safe reads at most one (base ADR §2).
* `security_key` comes only from `openSecret` and is sent in the POST body, **never in the URL**. Fetch tracing and request-body logging are disabled for these calls.
* Amounts are `fromMinor(minor, currency)` on the wire and `toMinor(text, currency)` back. A response amount that does not round-trip exactly is `provider/malformed`. NMI supports exponent 0 and 2 currencies. Others are refused before I/O.
* Operation mapping: `confirm` with `capture:auto` → `type=sale`. With `capture:manual` → `type=auth`. `capture` → `type=capture&transactionid=&amount=`. `void` → `type=void`. `refund` → `type=refund&transactionid=&amount=` (partial allowed). `retrievePayment` → Query API `transaction_id=`.
* Response mapping: `response=1` approved, `2` declined → `decline` (the `response_code` table maps to `funds|expired|other`, `final:true`), `3` error → `provider/invalid`. HTTP 5xx or transport failure → `retryable` with `outcome:"unsent"` only when no byte left the socket, otherwise `"unknown"`.

#### 1.3.3 Idempotency and unknown outcomes

NMI has no idempotency-key header (V-N3). The design:

1. Before sending, persist `cm__provider_operations (route, operation_key, operation, request_digest, state='prepared')`. `operation_key` is the base ADR §2 key. `orderid` = `ck_<checkout handle>_<attempt>`, at most 40 characters from `[A-Za-z0-9_-]`. It is unique per attempt and carried in `request_digest`.
2. Move to `sent`, then call. Send `dup_seconds` explicitly (V-N3) so NMI's duplicate window rejects an accidental resend inside the window. **That window is not idempotency**: a duplicate reject does not return the original result.
3. Approved or declined → `confirmed` or `refused` with `remote_id = transactionid`, then insert the final sale row (§1.2.3) in the settlement transaction.
4. Timeout or ambiguous → `unknown`. **Never resend.** The provider replay worker reconciles through Query API `order_id=<orderid>` within the same route. Exactly one match with equal amount, currency and type → adopt it. Zero matches stay `unknown` with backoff 1, 5, 30 and 120 minutes, then manual hold (base ADR §2: empty search results never authorize a resend). More than one match → page operations, block the checkout and hold stock.

#### 1.3.4 Webhooks

**Account rotation for NMI and Authorize.Net.** Retire the outgoing account with `retirePaymentAccount` before replacing the shop's stored signing key. Retirement saves an encrypted copy under the account ID when the configured mode matches. The receiver checks the raw bytes against the active key and each retired key in that mode. A legacy account without a saved key uses the current key. No signature match returns 401. Multiple matches or an ambiguous merchant binding return 503 without recording a delivery.

* `POST /webhooks/payments/nmi/:orgId`. Body limit 1 MiB. Raw bytes are verified before parsing.
* Header `Webhook-Signature: t=<nonce>,s=<hex>`. `s = hex(HMAC-SHA256(signingKey, "${nonce}.${rawBody}"))` over the raw body bytes (V-N4). **Docs-confirmed:** NMI's official webhook documentation states that `t=` carries a per-delivery **nonce**, not a timestamp. Reject duplicate `t` or `s` fields and a non-hex `s`. Compare with `timingSafeEqual` on equal-length decoded buffers. A recorded sandbox delivery must still confirm the header and byte layout before the adapter PR and before live rollout.
* **Freshness.** Because `t` is a nonce, there is no authenticated time window. So: dedupe by `event_id` from the signed body (`cm__provider_events` PK `(org_id, provider, event_id)`), never authorize effects from body timestamps, flag events with an apparent age over 7 days or future skew over 5 minutes for an authenticated Query API reread, and keep the dedupe identity after payload erasure (the Adyen rule, base ADR §6). If the sandbox trace ever showed a signed timestamp instead, the verifier would also reject skew beyond ±300 s. That would be a strictly tighter check, not a design change.
* Normalize to `NormalizedPaymentEvent` (`src/payments/events.ts`) with typed `provider_payment_id`, `provider_refund_id` and `provider_dispute_id` columns (db/0835). Store minimized facts. Acknowledge 200 only after commit. Responses: 401 on signature mismatch, 400 malformed, 413 oversize, 503 when storage is unavailable.
* Card sale and refund settlement relies on synchronous responses plus Query API polling through settlement. Webhooks are a hint, never the only source, as for Braintree cards (base ADR §6).

#### 1.3.5 Vault and MIT

* CIT setup: the first sale carries `customer_vault=add_customer`, `stored_credential_indicator=stored`, `initiated_by=customer` (V-N5). Persist `customer_vault_id` as `provider_customer_id` / `provider_payment_method_id` and the returned network transaction ID as `network_tx_id` (`cm__customer_payment_methods` neutral columns, db/0836), with consent in `cm__payment_consents`.
* MIT (`chargeMit`): `customer_vault_id=<id>`, `initiated_by=merchant`, `stored_credential_indicator=used`, `initial_transaction_id=<original network tx>`, `billing_method=recurring`. Contracts are `archway_mit` only (base ADR §4). Unknown MIT outcomes follow base ADR §4 "Unknown Braintree MIT outcomes", with the Query API in place of Braintree search.

#### 1.3.6 Finance

`ProviderFinancePort` through the Query API. `listPayouts` maps settled batches to `Payout{kind:"batch"}`. `listBalanceTransactions` maps settled transactions to `Movement` with `gross` from `toMinor`, and `fee:null, net:null` unless the account's report exposes them ("missing is unavailable, never zero", base ADR §2). `getBalance` returns `null`. Upsert into `cm__provider_payouts` and `cm__provider_balance_transactions` keyed by route and source ID, under `cm__provider_finance_state` leases per `(route, feed)`.

### 1.4 Provider #5: Authorize.Net

#### 1.4.1 Tokenization: hosted form only

* **Use the Accept.js hosted payment information form ("AcceptUI", V-A2).** It is a gateway-hosted lightbox iframe that returns `opaqueData { dataDescriptor, dataValue }` to a callback. Plain Accept.js reading merchant-rendered `<input>`s is SAQ A-EP and is **rejected** by base ADR §1 (hosted capture only).
* `providers/authorizenet.js` registers the response handler on the module's own scope through the documented `data-responseHandler` global name, added from the external module, not an inline script. It forwards only `opaqueData` to the grant/confirm path. The server sends `payment.opaqueData` in `createTransactionRequest`.
* CSP (the sandbox and production sets are never combined):

| Directive | Sandbox | Production |
|---|---|---|
| `script-src` | `https://jstest.authorize.net` | `https://js.authorize.net` |
| `frame-src` | `https://jstest.authorize.net` (V-A2) | `https://js.authorize.net` (V-A2) |
| `connect-src` | `https://jstest.authorize.net https://apitest.authorize.net` (V-A2) | `https://js.authorize.net https://api2.authorize.net` (V-A2) |
| `img-src` / `style-src` | ∅. Inline-style injection into the parent found by report-only traces → **refuse** the module | ∅ |
| `form-action` | `'none'` | `'none'` |

`PAYMENT_DOMAINS.authorizenet = ["authorize.net"]`.

**AcceptUI DOM and style injection caveat.** AcceptUI is a lightbox: `AcceptUI.js` injects its own container elements and overlay into the merchant document and styles them. Under Commerce's strict policy (`style-src 'self'` plus nonces only, no `unsafe-inline`, no inline script), injected `style` attributes or `<style>` elements in the parent document are blocked. If report-only traces (V-A2) show that AcceptUI needs `unsafe-inline`, wildcards, or any parent-document inline style or script to render, the AcceptUI module is refused, never loosened.

**Accept Hosted is then the primary path**, by top-level redirect to the gateway's hosted payment page. It needs no CSP additions on the checkout page: navigation is a server `303` to an allowlisted Authorize.Net host with a form token obtained server-side (`getHostedPaymentPageRequest`), and top-level navigation is outside `form-action` (`src/checkout/checkout-page.ts:85`), so `form-action` keeps `'none'`. It returns through the existing `/checkout/return` handle path. Accept Hosted needs its own review before it is enabled.

**PCI DSS v4.0.1 SAQ A eligibility.** SAQ A under PCI DSS v4.0.1 requires that every element of the payment page delivered to the buyer's browser comes from the third-party service provider, or that the merchant confirms its site is not susceptible to attacks from scripts that could affect the e-commerce system (the script-integrity eligibility criterion that replaced requirements 6.4.3 and 11.6.1 for SAQ A). For an embedded iframe (Collect.js inline fields, AcceptUI) Commerce meets this through: a closed script allowlist (`script-src 'self'` plus the one vendor host, no wildcards, no `unsafe-inline`, no `unsafe-eval`), hashed immutable first-party assets (base ADR §7, `src/checkout/page-assets.test.ts`), `frame-ancestors 'none'`, and enforced-mode CSP with zero violations in sandbox traces. The P6B gate (§5) records this as evidence. For Accept Hosted (full redirect) the card form is entirely the gateway's, and the same script-integrity criterion covers the Commerce page that issues the redirect.

#### 1.4.2 Server API

* `POST https://apitest.authorize.net/xml/v1/request.api` (sandbox) or `https://api.authorize.net/xml/v1/request.api` (production) with JSON and native `fetch` (V-A1).
* **BOM.** Strip one leading U+FEFF (bytes `EF BB BF`) before `JSON.parse`. Any other leading byte is `provider/malformed`.
* **Property order.** Build request objects with a fixed key order that mirrors the vendor schema sequence (`merchantAuthentication`, `refId`, `transactionRequest{transactionType, amount, payment, profile, solution, order, lineItems, tax, duty, shipping, poNumber, customer, billTo, shipTo, customerIP, cardholderAuthentication, retail, transactionSettings, userFields, processingOptions, subsequentAuthInformation, …}`). Snapshot-test the serialized bytes in `fake-authorizenet.ts`. The fake rejects out-of-order keys, matching vendor behaviour (V-A1).
* `merchantAuthentication{name: apiLoginId, transactionKey}` from `openSecret`. Never logged.
* Amounts are decimal strings through `fromMinor`/`toMinor`. Only exponent-2 currencies the account supports.
* Mapping: `authCaptureTransaction` (auto), `authOnlyTransaction` (manual), `priorAuthCaptureTransaction`, `voidTransaction`, and `refundTransaction`, which needs the original `refTransId`, last four card digits and expiry `XXXX` (V-A1). Refunds are allowed only on settled transactions. Before settlement, `void` is the only reversal. The adapter calls `getTransactionDetailsRequest` and refuses `refund` on unsettled transactions with `provider/unsupported`, so the caller can choose void (base ADR §8 Braintree row).
* Result mapping: `messages.resultCode=Ok` with `transactionResponse.responseCode=1` approved. `2` declined (`final:true`). `3` error → `provider/invalid`. `4` held for review, specified below.
* **`responseCode = 4` (held for review by the Authorize.Net Fraud Detection Suite).** The transaction exists at the gateway with a `transId`, but it is neither approved nor declined.
  * `cm__provider_operations.state = 'confirmed'` with `remote_id = transId`, because the provider answered and the remote object exists. The adapter returns `PaymentStatus` `processing` (not `succeeded`). The held state is recorded in the operation's response facts (`held_for_review`), not in a new state value.
  * **No `cm__payment_transactions` sale row is inserted** while held. The insert-final rule (§1.2.3) books only a settled outcome, so `cm__provider_sale_payment_once_w2` never sees a held transaction.
  * The checkout stays in its pending-payment state and the buyer sees the existing "payment is being confirmed" page (`thanksCsp` pending variant). `ensureOrder` is not called, so no order, no stock commit and no confirmation email exist yet. Stock stays reserved for the normal checkout window, about 36 minutes by default (31 minutes plus a 5-minute margin in `src/checkout/start.ts`). Extending the reservation to 72 hours would let repeated FDS holds lock up inventory and deny other buyers service.
  * Resolution comes from the `net.authorize.payment.fraud.approved` / `fraud.declined` webhooks or a `getTransactionDetailsRequest` poll (event and status names per V-A1; `transactionStatus` `FDSPendingReview` / `FDSAuthorizedPendingReview` to `capturedPendingSettlement` / `authorizedPendingCapture`, or `declined` / `voided`), every 15 minutes for up to 72 hours. A decline returns the generic payment refusal.
  * Approval while the reservation is live inserts the final sale and runs `ensureOrder` once in one transaction. At or after `expiresAt`, or after a sweep or close request, void the approved payment and refuse checkout to avoid overselling released stock. Log `payments.review_expired` for operators.
  * If FDS still holds the transaction at 72 hours, void it with `voidTransaction`, refuse checkout and log `payments.review_timeout` for operators.

#### 1.4.3 Idempotency and unknown outcomes

* `refId` is at most 20 characters (V-A1). Set it to a base32 digest prefix of `operation_key`. It is echoed for correlation only.
* **Search key.** `transactionRequest.order.invoiceNumber` (at most 20 characters, V-A1) = `ck` + 18 base32 characters derived from `(checkout handle, attempt)`. It is stored in `request_digest` and unique per attempt per route.
* `transactionSettings.duplicateWindow` is set explicitly (V-A1). Like NMI's, it is a duplicate filter, not idempotency.
* On `unknown`, the reconciler calls `getUnsettledTransactionListRequest` and then `getTransactionListRequest` for settled batches within the attempt's time window. It matches `invoiceNumber`, amount and type, then confirms with `getTransactionDetailsRequest`. **This relies on `invoiceNumber` being present in both list responses** (V-A1). If the sandbox trace shows a list response without it, the reconciler fetches `getTransactionDetailsRequest` for each candidate in the window (bounded by amount and time) before matching. Empty results still never authorize a resend. The zero, one and many rules are the same as NMI (§1.3.3).

#### 1.4.4 Vault and MIT (CIM)

* CIT: `createCustomerProfileFromTransactionRequest` after a successful first sale, or `profile.createProfile=true` on the sale (V-A3). Persist `customerProfileId` → `provider_customer_id` and `customerPaymentProfileId` → `provider_payment_method_id`. Persist `transactionResponse.networkTransId` → `network_tx_id`.
* The first CIT sends `processingOptions{isFirstRecurringPayment:true}` (or `isStoredCredentials:true` for unscheduled use).
* MIT: `profile{customerProfileId, paymentProfile{paymentProfileId}}`, `processingOptions{isSubsequentAuth:true}`, `subsequentAuthInformation{originalNetworkTransId, originalAuthAmount, reason}` (V-A3). `originalAuthAmount` comes from the stored CIT amount through `fromMinor`.

#### 1.4.5 Webhooks

* `POST /webhooks/payments/authorizenet/:orgId`. Header `X-ANET-Signature: sha512=<HEX>`. Expected value: hex of `HMAC-SHA512(key, rawBody)` over the raw body bytes. **Docs-confirmed (V-A4):** the Signature Key is a 128-character hex string and must be **hex-decoded** into its 64 raw bytes before use as the HMAC key: validate `/^[0-9a-fA-F]{128}$/` when the setting is saved and at load, then `createHmac("sha512", Buffer.from(signatureKey, "hex"))`. Using the hex text as the key produces wrong signatures. Hex-decode the header value (either case) and compare with `timingSafeEqual` on the decoded 64-byte buffers. A recorded sandbox delivery must still confirm this before the adapter PR and before live rollout.
* Dedupe by `notificationId` (`cm__provider_events.event_id`). `eventDate` is inside the signed body, so reject future skew over 5 minutes, and send anything older than 7 days to an authenticated `getTransactionDetailsRequest` reread before effects.
* Event types `net.authorize.payment.{authcapture,authorization,capture,priorAuthCapture,refund,void}.*` and `fraud.*` held events normalize to `payment` and `refund` branches. Signature mismatch 401. Other codes as in §1.3.4.

#### 1.4.6 Finance

`getSettledBatchListRequest` (with `includeStatistics`) → `Payout{kind:"batch"}`. `getTransactionListRequest` per batch → `Movement` (gross through `toMinor`, fee and net null). `getBalance` returns null. `supportsPayoutSync:false`. Bank deposits are not exposed, as for Braintree (base ADR §8).

### 1.5 Track A verification

| Test | Proves |
|---|---|
| `src/payments/fake-nmi.ts`, `fake-authorizenet.ts` (in process, stateful) | Wire contracts: form encoding, BOM, key order, `refId` ≤ 20, `invoiceNumber` ≤ 20, duplicate-window rejects, refund-before-settlement refusal, CIM and vault lifecycle, MIT fields, lost-response injection after the provider commits |
| `src/payments/p6b-nmi.test.ts`, `p6b-authorizenet.test.ts` | Port contract, unknown-outcome reconciliation (zero, one, many matches), no resend on empty search, insert-final sale row, one order per checkout under concurrent webhook and response |
| `src/checkout/csp.test.ts`, `checkout-page.test.ts` | Per provider and mode snapshots. NMI and Authorize.Net never emit foreign payment hosts. Sandbox and production are never combined. An unknown provider throws `CheckoutCspError` (exhaustive switch) |
| `src/checkout/page-assets.test.ts` | New adapters are hashed and immutable. `PROVIDER_ADAPTERS` is closed |
| Webhook tests | Signature over original bytes, modified body, duplicate fields, rotated keys, oversize, replay dedupe, erased-payload dedupe retention. NMI: `${nonce}.${rawBody}` input, no time window. Authorize.Net: hex-decoded 64-byte key, a hex-text key is refused at load, signatures in either hex case |
| `src/payments/p6b-authorizenet.test.ts` (held for review) | `responseCode = 4` books no sale row and no order. Approval inserts the sale and the order once. Decline refuses. 72-hour expiry voids |
| `src/db/schema.test.ts`, `scripts/lib/migrate.test.ts` | TBD+0 and TBD+1 replay (TBD+0's guarded ADDs, no-op VALIDATEs and `IF EXISTS` / catalog-checked DROPs leave the schema unchanged on a second run). The three required 0841 replay tests (§1.2.2): fresh-database replay, upgrade then TBD+0 then revised-0841 replay, replay over NMI and Authorize.Net rows. The revised hash is accepted and any other edit to 0841 is still refused (`:595`) |
| Provider #6 dry run (`src/db/schema.test.ts` fixture) | Widening only `cm_payment_account_provider_domain` in a scratch migration admits a routed sixth provider on every routed table, and an unrouted non-Stripe row is refused |
| `src/governance/agent-reads.test.ts` | `CHECK_PINNED` accepts the `_w2` names |
| **TBD+0 test updates** (same PR as TBD+0) | Existing tests that name a superseded constraint move to its `_w2` successor: `src/payments/p2b2.test.ts:80` asserts `constraint: "cm_required_object_id"` on a sale missing `provider_object_id` and must expect `cm_required_object_id_w2`. A repository search at the pinned revision finds no other test outside `src/db/schema.ts` that names one of the superseded constraints (#7–#15, or #1, whose successor is `cm_payment_account_provider_domain`). The TBD+0 PR repeats that search and updates any new hit. `src/db/schema.ts` mirrors the `_w2` names |
| `src/orders/edit-balance.test.ts` | Placement excluded exactly once per provider through `cm__routed_money_timeline_rows` |
| `scripts/check-invariants.sql` via `src/checkout/invariants.ts` | All invariants green after NMI and Authorize.Net sale, partial refund, void and dispute fixtures |

---

## 2. Track B: DDP landed cost and duties (`LandedCostPort` + Zonos)

### 2.1 Port contract (`src/landed-cost/port.ts`)

```ts
import type { CallOptions } from "../checkout/stripe.ts";
import type { Amount, Failure, Result, Write } from "../payments/port.ts";

export type LandedCostProviderId = "none" | "zonos";
export type Incoterm = "DDP" | "DAP";          // DDU is treated as DAP (Incoterms 2010 retired DDU)
export type LandedCostLine = {
  lineId: string; variantId: string | null; quantity: number;
  unitValueMinor: bigint; hsCode: string | null; countryOfOrigin: string | null;
  weightGrams: number | null; description: string;
};
export type LandedCostQuoteInput = Write & {
  scope: string; currency: string; shipFromCountry: string;
  destination: { country: string; region: string | null; postalCode: string | null };
  lines: LandedCostLine[]; shippingMinor: bigint; discountMinor: bigint; incoterm: Incoterm;
};
export type LandedCostQuote = {
  quoteId: string | null; expiresAt: string | null; incoterm: Incoterm; currency: string;
  dutyMinor: bigint; importTaxMinor: bigint; customsFeeMinor: bigint;
  lineDuties: Record<string, { dutyMinor: bigint; importTaxMinor: bigint }>;
  guaranteed: boolean;
};
export type LandedCostReceipt = { orderRef: string | null; guaranteed: boolean };

export interface LandedCostPort {
  readonly id: LandedCostProviderId;
  readonly accountRef?: string;
  readonly live?: boolean;
  quote(p: LandedCostQuoteInput, o: CallOptions): Result<LandedCostQuote>;
  commit(p: Write & { orderId: string; quoteId: string; snapshotId: string }, o: CallOptions): Result<LandedCostReceipt>;
  cancel(p: Write & { orderRef: string }, o: CallOptions): Result<void>;
  status(o: CallOptions): Result<{ state: "off" | "ready" | "blocked"; reasonCode: string | null }>;
}
export const noneLandedCost: LandedCostPort; // zero quote, null ids, "off", like noneTaxProvider (src/tax/port.ts)
```

The quote sums `dutyMinor + importTaxMinor + customsFeeMinor` only through `sumMinor`. No floating point anywhere. Zonos decimal strings are parsed with `toMinor` and refused on inexact representation.

### 2.2 Routing and the no-double-taxation invariant

Commerce takes one routing decision per checkout, in `prepareCheckout` (`src/checkout/start.ts:220`). The decision is frozen into the checkout snapshot beside `tax_provider` / `tax_account_id` (db/0835):

| Inputs at `prepareCheckout` | `landed_cost_mode` | Tax engine (`TaxProviderPort`) | Landed cost engine | Buyer total |
|---|---|---|---|---|
| Destination country = ship-from country | `NULL` (domestic) | Shop's `tax_provider` | not called | `subtotal − discount + shipping + tax` |
| International, `cm__shops.landed_cost_provider = 'zonos'`, destination in the shop's DDP allowlist, quote OK | `'ddp'` | **not called**. `tax_minor = 0`, `tax_mode = 'none'`, no `cm__tax_operations` row | Zonos `quote`, then `commit` after payment | `subtotal − discount + shipping + duty + import_tax + customs_fee` |
| International, provider set, destination not DDP-allowed, policy `dap_estimate` | `'dap'` | Shop's `tax_provider` (normally zero-rated export) | `quote` for display only | `subtotal − discount + shipping + tax`. The estimate is shown as "payable on delivery" and is **not** charged |
| International, policy `refuse` | refuse with `CheckoutRefused` (new `RefusalReason` `"landed_cost_unavailable"`) | n/a | n/a | n/a |
| International, provider `none` | `NULL` | Shop's `tax_provider` | not called | as today (`src/markets/admin.ts:8` behaviour) |

"Ship-from country" is the country of the fulfilment location chosen for the snapshot. Commerce never uses the shop's mailing address for this.

**No-double-taxation invariant (I-B1).** For one checkout or order, destination consumption tax (VAT, GST or sales tax) comes from exactly one engine:

* On a **checkout**: `landed_cost_mode = 'ddp'` ⇒ `coalesce(tax_minor, 0) = 0` **and** `tax_mode = 'none'`. Import VAT/GST lives only in `import_tax_minor`.
* On an **order**: `landed_cost_mode = 'ddp'` ⇒ `tax_minor = 0`. `cm__orders` has no `tax_mode` column (§0.2). The order's checkout, reached through `cm__orders.checkout_id`, must satisfy the checkout rule above.
* On both: `landed_cost_mode IS DISTINCT FROM 'ddp'` ⇒ `duty_minor = import_tax_minor = customs_fee_minor = 0`.

Enforcement has three layers:

* **SQL.** `cm_checkout_landed_cost_partition` on `cm__checkouts` checks `tax_minor` and `tax_mode` on the row. `cm_order_landed_cost_partition` on `cm__orders` checks `tax_minor` only (TBD+3, §2.6). A CHECK cannot read another table, so the order-to-checkout `tax_mode` link is enforced by the invariant below, and at write time by the frozen DDP checkout columns copied into the order inside `ensureOrder`.
* **Types.** `prepareCheckout` returns a discriminated union `{mode:"domestic"; tax} | {mode:"ddp"; landed}`, so no code path holds both.
* **Invariants.** A new `landed_cost_partition` rule in `scripts/check-invariants.sql`. It reports any checkout that breaks the checkout rule, any order that breaks the order rule, and any DDP order whose checkout is not DDP with `tax_mode = 'none'`:

  ```sql
  -- landed_cost_partition (orders through their checkout)
  select 'landed_cost_partition' as rule, o.org_id, o.id
  from base.cm__orders o
  left join base.cm__checkouts c on c.org_id = o.org_id and c.id = o.checkout_id
  where o.landed_cost_mode = 'ddp'
    and (o.tax_minor <> 0 or c.id is null or c.landed_cost_mode is distinct from 'ddp' or c.tax_mode <> 'none'
         or coalesce(c.tax_minor, 0) <> 0)
  ```

A shop that registered for destination VAT under a tax engine (for example Stripe Tax with a UK registration) cannot enable DDP for that country. Configuration validation refuses an overlap between the DDP allowlist and active tax registrations (`src/tax/registrations.ts`).

**DDP versus DAP.** DDP collects duties, taxes and fees at checkout and Zonos remits them (with optional guarantee). DAP collects nothing extra. The buyer pays the carrier on delivery, and the page shows a mandatory disclosure. The shop setting `landedCost.nonDdpPolicy ∈ {dap_estimate, dap_silent, refuse}` chooses between the two non-DDP behaviours.

**Quote freshness.** The Zonos quote is bound to the cart fingerprint (`src/checkout/live-quote.ts:32` `cartFingerprint`), shipping offer, destination and currency. A changed input or expired `expiresAt` requires a requote and renewed buyer acceptance of the changed total before `confirm` (base ADR §3 requote rule).

**PSP amount.** The gateway charges the full total including landed cost. For Stripe Checkout sessions the landed cost is one extra non-taxable line ("Duties and import taxes"), and automatic tax is off because `tax_mode = 'none'`. For token gateways the `Purchase.amount` total includes it. The existing `order_matches_stripe_or_is_flagged` and `mismatched_payment_is_held` rules (`scripts/check-invariants.sql:131,221`) then hold unchanged.

**Timeout and circuit policy.** The `landedCost.failMode` setting:

* `fail_closed` (default): a Zonos error or a timeout over the 2,500 ms deadline refuses DDP checkout for that destination.
* `fallback_dap`: on the same failures the checkout continues as DAP with disclosure.

`fallback_dap` applies **only at `prepareCheckout`**, before `landed_cost_mode` is written. Once a checkout's `landed_cost_mode = 'ddp'` is frozen (§2.6 immutability trigger), a failed or timed-out **requote** (quote expired, cart, shipping offer, destination or currency changed) never switches that checkout to DAP: `confirm` **refuses** with `CheckoutRefused` reason `"landed_cost_unavailable"`, whatever `landedCost.failMode` says, and the buyer starts a new checkout, which takes a fresh routing decision. There is no silent `fallback_dap` mid-checkout. The immutability trigger would refuse the mode change anyway, and a buyer who accepted a DDP total is never moved to "payable on delivery" without seeing it.

A per-account circuit opens after 5 consecutive failures within 60 s and half-opens after 30 s. Circuit state is process-local and never used for financial decisions.

### 2.3 Totals, invariants and refunds

**Columns** (all `bigint NOT NULL DEFAULT 0`, which PostgreSQL 18 adds as a metadata-only constant default; nonnegativity via separate `NOT VALID` + `VALIDATE` CHECKs):

* `cm__checkouts`: `landed_cost_provider text`, `landed_cost_account_id uuid`, `landed_cost_quote_id uuid`, `landed_cost_mode text`, `duty_minor`, `import_tax_minor`, `customs_fee_minor`.
* `cm__orders`: the same, plus `landed_cost_order_ref text` (the Zonos order ID) and `landed_cost_guaranteed boolean NOT NULL DEFAULT false`.
* `cm__refunds`: `duty_minor`, `import_tax_minor`, `customs_fee_minor`.
* `cm__shops`: `landed_cost_provider text`, `landed_cost_account_id uuid`.

**Checkout and order total (I-B2):**

```
total_minor = subtotal_minor − discount_minor + shipping_minor + tax_minor
            + duty_minor + import_tax_minor + customs_fee_minor
```

Computed in `src/money/` with `sumMinor` / `subtractMinor` only. `scripts/check-invariants.sql:104–107` `order_total_adds_up` gains the three terms. Today they are 0 on every row through the default, so the rule's result is unchanged for existing data. The same rule is added for checkouts with a non-null `total_minor`.

New invariants in `scripts/check-invariants.sql`:

* `landed_cost_partition`: I-B1 on checkouts (`tax_minor` and `tax_mode`), on orders (`tax_minor`), and on each DDP order's checkout through `checkout_id` (`tax_mode = 'none'`), as sketched in §2.2.
* `landed_cost_refund_within_collected`: per order, `sum(succeeded+pending refunds.duty_minor) ≤ orders.duty_minor`, and the same for `import_tax_minor` and `customs_fee_minor`.
* `landed_cost_order_committed`: a paid DDP order older than 1 hour has `landed_cost_order_ref` set, or an open `cm__landed_cost_operations` row in `prepared|sent|unknown`, or a `waive` row (§2.7 choice (b)), or is cancelled.
* `landed_cost_unconfirmed_not_shipped`: no DDP order has a fulfilment unless its **landed-cost gate is satisfied** (§2.7): a `commit` operation in `confirmed`, or the order's one `waive` row whose linked refund (same order, `succeeded`) is recorded. A fulfilment created before the waive's `created_at` is still a violation, so a waive cannot launder an earlier escape:

  ```sql
  -- landed_cost_unconfirmed_not_shipped
  select 'landed_cost_unconfirmed_not_shipped' as rule, o.org_id, o.id
  from base.cm__orders o
  join base.cm__fulfillments f on f.org_id = o.org_id and f.order_id = o.id and f.status <> 'cancelled'
  where o.landed_cost_mode = 'ddp'
    and not exists (select from base.cm__landed_cost_operations c
                    where c.org_id = o.org_id and c.order_id = o.id and c.operation = 'commit' and c.state = 'confirmed')
    and not exists (select from base.cm__landed_cost_operations w
                    join base.cm__refunds r on r.org_id = w.org_id and r.order_id = w.order_id and r.id = w.waive_refund_id
                    where w.org_id = o.org_id and w.order_id = o.id and w.operation = 'waive'
                      and r.status = 'succeeded' and w.created_at <= f.created_at)
  ```
* `landed_cost_gate_holds_present`: every fulfilment order with `status NOT IN ('closed', 'cancelled')` of a DDP order whose gate is **not** satisfied has a live `landed_cost:<provider>` hold. This holds at every instant, unlike a time-window rule, and with `createFulfillment` refusing `on_hold` it is what keeps the previous rule true.
* `landed_cost_waive_refunded`: for every `waive` row, the order's succeeded refunds cover the collected `duty_minor`, `import_tax_minor` and `customs_fee_minor` in full (per component, the same sums as `landed_cost_refund_within_collected`). A waive without the full landed-cost refund is reported.

**Order edits.** `src/orders/edit-balance.ts` balances merchandise. A DDP order edit that changes lines or shipping must requote landed cost and add the signed delta to the edit balance. Until that path is built and tested, **editing a DDP order's lines or shipping is refused** (`assertRecalculable`-style guard). Address-only edits that change the destination country are refused too.

**Refunds and duty drawback (OD-2, resolved).** `cm__refunds.amount_minor` remains the cash refunded. The three new columns mirror the existing `cm__refunds.shipping_minor` / `tax_minor` component accounting (`db/0710_refund_lines.sql:9`, `db/0712_refund_accounting.sql`, `src/orders/refund-calc.ts:464–545`): they are **parts of `amount_minor`**, not additions to it, and each is capped by the amount collected for that component minus earlier refunds of it, exactly as `maxShippingMinor = shippingMinor − alreadyRefundedShippingMinor` (`src/orders/refund-calc.ts:478–493`) and `remainingOrderTax` (`:519`) do today. Before P7A DDL, implementation re-reads those lines and copies the relation exactly, including how pending refunds count. The default policy is `landedCost.refundPolicy = 'refund_on_return'`, configurable per shop:

| Situation | Merchandise and shipping | Duty + import tax | Customs or brokerage fee |
|---|---|---|---|
| Cancel before fulfilment (Zonos `cancel` succeeds) | refundable | **refundable in full**: not yet remitted | refundable |
| Return after delivery, `refund_on_return` | refundable | refundable at shop expense. Drawback, if any, comes back to the merchant through Zonos later | non-refundable unless the shop opts in |
| Return after delivery, `refund_after_drawback` | refundable | refunded only when the provider confirms drawback (`cm__landed_cost_operations` `drawback` op `confirmed`) | non-refundable |
| Partial return | line share via `allocate` in `src/money/allocate.ts` using `lineDuties` from the quote snapshot | line share | non-refundable |

The refund planner (`src/orders/refund.ts` `checkRefund`) caps each landed-cost component at the collected amount minus earlier refunds of that component. A shop-funded duty refund made while drawback is pending is recorded as an outflow with no provider reimbursement, so reconciliation never expects money back for it.

**Ledger (OD-3, resolved: deferred to ledger step 2).** No ledger writer exists (§0.2). When step 2 enables one, landed cost should enter as `kind='sale'` entries with a widened `target` domain (`'duty' | 'import_tax' | 'customs_fee'`). `book` and `position_delta` derive from `kind` only, so the generated expressions stay unchanged, which follows the base ADR §3 warning against a new `kind`. Refund legs map to `units_refunded` / `concession` per existing group shapes. Widening `target` (inline system-named CHECK `cm__order_money_entries_target_check`, `db/0723:31`) belongs to the step-2 migration and is out of this block.

### 2.4 Catalog and customs data

Wave 2 reuses `cm__variants.hs_code`, `country_of_origin` and `weight_grams` (db/0831) and needs no catalog DDL. Order lines snapshot these at checkout in the `cm__checkouts.lines` JSON, so later catalog edits cannot change a committed declaration. A DDP quote with any line missing `hs_code` or `country_of_origin` either lets Zonos classify (if `landedCost.allowProviderClassification = true`, with Zonos' returned HS code stored in the quote snapshot) or refuses DDP for that cart (default). Validation of the existing formats is unchanged.

### 2.5 Zonos adapter (`src/landed-cost/zonos-adapter.ts`)

* `POST https://api.zonos.com/graphql`, header `credentialToken: <ZONOS_API_TOKEN>` (sealed `zonos.apiToken`), `zonos.accountNumber` (`ZONOS_ACCOUNT_NUMBER`), `zonos.environment ∈ {sandbox, production}` (V-Z1; endpoint, `credentialToken` header and `landedCostCalculate` are docs-confirmed, the sandbox trace is still required). Native `fetch`, typed hand-written query strings, and a response schema validated field by field (no codegen dependency).
* Operations. The initial scope names `landedCostCalculate`, `orderCreate`, `orderCancel`, `landedCostGuarantee`. `landedCostCalculate` is docs-confirmed. **The exact order-create, cancel and guarantee mutation names and all inputs must be pinned from Zonos' published schema in sandbox (V-Z1) before code.** The adapter maps:
  * `quote` → landed-cost calculation for the parties, items and shipment.
  * `commit` → order creation referencing the quote.
  * `cancel` → order cancellation.
  * guarantee → the guarantee flag on the quote, or a separate call, per V-Z1.
* Idempotency: every call goes through `cm__landed_cost_operations` with the `prepared → sent → confirmed | refused | unknown` state machine of `cm__provider_operations`. An `unknown` commit is reconciled by querying Zonos orders by our order reference and is never re-created blindly. A paid order never waits on Zonos: commit is a durable post-payment operation like tax commit (base ADR §3).
* Webhooks (optional, for order status and drawback): `POST /webhooks/landed-cost/zonos/:orgId`, stored in `cm__provider_events` with `provider='zonos'` and null route columns. The authentication scheme is pinned in V-Z2. **Until V-Z2 is pinned, no Zonos webhook is accepted** and polling is used.
* Secrets go to `cm__shop_secrets` through `sealSecret`. Settings group `zonos.*` and `landedCost.*` are registered in `src/shop/settings.ts` / `settings-registry.ts` under the "Taxes and duties" section (`src/shop/settings-registry.ts:61`).

### 2.6 Schema and forced RLS (TBD+2, TBD+3)

New tables, all `org_id uuid NOT NULL`, PK `(org_id, …)`, created inside the db/0835-style `DO $rls$` block that enables and forces RLS and installs `tenant_org` when `cm__orders` or `cm__products` already force it. Otherwise `db/activation/tenant_rls.sql` covers them automatically by its `cm__` + `org_id uuid` discovery.

```sql
-- TBD+2 sketch (new tables: constraints inline are allowed on a table created in the same file)
CREATE TABLE IF NOT EXISTS base.cm__landed_cost_accounts (
  org_id uuid NOT NULL REFERENCES base.cm__shops (org_id), id uuid NOT NULL,
  landed_cost_provider text NOT NULL, account_ref text NOT NULL, live boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true, retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cm_landed_cost_account_provider CHECK (landed_cost_provider IN ('zonos')),
  PRIMARY KEY (org_id, id), UNIQUE (org_id, landed_cost_provider, id));
CREATE TABLE IF NOT EXISTS base.cm__landed_cost_quotes (
  org_id uuid NOT NULL, id uuid NOT NULL, landed_cost_provider text NOT NULL, landed_cost_account_id uuid NOT NULL,
  checkout_id uuid NOT NULL, remote_quote_id text, incoterm text NOT NULL, currency char(3) NOT NULL,
  duty_minor bigint NOT NULL, import_tax_minor bigint NOT NULL, customs_fee_minor bigint NOT NULL,
  line_snapshot jsonb NOT NULL, guaranteed boolean NOT NULL DEFAULT false, expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cm_landed_cost_quote_incoterm CHECK (incoterm IN ('DDP', 'DAP')),
  CONSTRAINT cm_landed_cost_quote_amounts CHECK (duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0),
  PRIMARY KEY (org_id, id),
  -- Target of cm_checkout_landed_cost_quote_fk (TBD+3): binds a checkout's quote reference to quotes made for that checkout.
  CONSTRAINT cm_landed_cost_quote_checkout_ux UNIQUE (org_id, id, checkout_id),
  FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id)
    REFERENCES base.cm__landed_cost_accounts (org_id, landed_cost_provider, id),
  FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id));
CREATE TABLE IF NOT EXISTS base.cm__landed_cost_operations (
  org_id uuid NOT NULL, landed_cost_provider text NOT NULL, landed_cost_account_id uuid NOT NULL,
  operation_key text NOT NULL, operation text NOT NULL, request_digest text NOT NULL, state text NOT NULL,
  remote_id text, order_id uuid, attempt_fence integer NOT NULL DEFAULT 1, lease_until timestamptz,
  next_due_at timestamptz, last_error_code text,
  -- Audit of the terminal 'waive' resolution (§2.7 choice (b)). All four are set exactly on 'waive' rows.
  waived_by text, waive_reason text, waive_refund_id uuid, dap_disclosed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cm_landed_cost_op_state CHECK (state IN ('prepared', 'sent', 'confirmed', 'refused', 'unknown')),
  CONSTRAINT cm_landed_cost_op_kind CHECK (operation IN ('quote', 'commit', 'cancel', 'drawback', 'waive')),
  -- 'waive' is local and terminal: no provider call, born confirmed, always about one order.
  CONSTRAINT cm_landed_cost_op_waive_local CHECK (operation <> 'waive' OR (state = 'confirmed' AND order_id IS NOT NULL AND remote_id IS NULL)),
  CONSTRAINT cm_landed_cost_op_waive_audit CHECK ((operation = 'waive') = (
    waived_by IS NOT NULL AND btrim(waived_by) <> '' AND waive_reason IS NOT NULL AND btrim(waive_reason) <> ''
    AND waive_refund_id IS NOT NULL AND dap_disclosed_at IS NOT NULL)),
  PRIMARY KEY (org_id, landed_cost_provider, landed_cost_account_id, operation_key),
  FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id)
    REFERENCES base.cm__landed_cost_accounts (org_id, landed_cost_provider, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  -- The waive's refund belongs to the same order (cm__refunds has UNIQUE (org_id, order_id, id)).
  FOREIGN KEY (org_id, order_id, waive_refund_id) REFERENCES base.cm__refunds (org_id, order_id, id));
-- At most one waive per order. A BEFORE UPDATE OR DELETE trigger refuses any change to a 'waive' row (append-only audit).
CREATE UNIQUE INDEX IF NOT EXISTS cm_landed_cost_op_waive_once
  ON base.cm__landed_cost_operations (org_id, order_id) WHERE operation = 'waive';
-- Existing tables: columns without inline CHECK/REFERENCES (scripts/check-migration-safety.ts:275), one ALTER per table,
-- in lock order cm__shops -> cm__checkouts -> cm__orders -> cm__refunds.
ALTER TABLE base.cm__checkouts
  ADD COLUMN IF NOT EXISTS landed_cost_provider text, ADD COLUMN IF NOT EXISTS landed_cost_account_id uuid,
  ADD COLUMN IF NOT EXISTS landed_cost_quote_id uuid, ADD COLUMN IF NOT EXISTS landed_cost_mode text,
  ADD COLUMN IF NOT EXISTS duty_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS import_tax_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS customs_fee_minor bigint NOT NULL DEFAULT 0;
```

TBD+3 adds, each as `ADD CONSTRAINT … NOT VALID` followed by `VALIDATE CONSTRAINT` in the same file:

* `cm_{shop,checkout,order}_landed_cost_fk`: composite FK to `cm__landed_cost_accounts (org_id, landed_cost_provider, id)`.
* `cm_{shop,checkout,order}_landed_cost_pair`: `num_nonnulls(landed_cost_provider, landed_cost_account_id) IN (0,2)`.
* `cm_{checkout,order}_landed_cost_mode`: `landed_cost_mode IS NULL OR landed_cost_mode IN ('ddp','dap')`.
* `cm_{checkout,order,refund}_landed_cost_nonneg`: the three columns are nonnegative.
* `cm_{checkout,order}_landed_cost_partition` (I-B1):

  ```sql
  -- cm__checkouts (tax_mode exists here, db/0007_pricing.sql:141; tax_minor is nullable, src/db/schema.ts:1157)
  ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_partition
    CHECK ((landed_cost_mode = 'ddp') IS NOT TRUE OR (coalesce(tax_minor, 0) = 0 AND tax_mode = 'none')) NOT VALID;
  ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_zero_unless_ddp
    CHECK ((landed_cost_mode = 'ddp') IS TRUE OR (duty_minor = 0 AND import_tax_minor = 0 AND customs_fee_minor = 0)) NOT VALID;

  -- cm__orders (NO tax_mode column; tax_minor is NOT NULL). The checkout's tax_mode is checked through
  -- checkout_id by the landed_cost_partition invariant (§2.2).
  ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_landed_cost_partition
    CHECK ((landed_cost_mode = 'ddp') IS NOT TRUE OR tax_minor = 0) NOT VALID;
  ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_landed_cost_zero_unless_ddp
    CHECK ((landed_cost_mode = 'ddp') IS TRUE OR (duty_minor = 0 AND import_tax_minor = 0 AND customs_fee_minor = 0)) NOT VALID;
  -- each followed by its VALIDATE CONSTRAINT in the same file
  ```

* `cm_checkout_landed_cost_quote_fk` on `cm__checkouts (org_id, landed_cost_quote_id, id)` referencing `cm__landed_cost_quotes (org_id, id, checkout_id)` (the `cm_landed_cost_quote_checkout_ux` key in TBD+2). A checkout can therefore reference only a quote made for **that** checkout, never another checkout's quote. The FK is `MATCH SIMPLE`, so a checkout with `landed_cost_quote_id IS NULL` is not checked, and `cm_checkout_ddp_quoted` (below) covers the DDP case:

  ```sql
  ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_quote_fk
    FOREIGN KEY (org_id, landed_cost_quote_id, id) REFERENCES base.cm__landed_cost_quotes (org_id, id, checkout_id) NOT VALID;
  ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_landed_cost_quote_fk;
  ```
* Triggers `cm__checkouts_landed_cost_immutable` and `cm__orders_landed_cost_immutable`, modelled on `cm__checkouts_route_immutable` (`db/0839:713–718`), through `base.refuse_column_change`:
  * **Checkouts.** `(landed_cost_provider, landed_cost_account_id, landed_cost_mode)` freeze once `landed_cost_mode` is non-null, like the payment route. `(landed_cost_quote_id, duty_minor, import_tax_minor, customs_fee_minor)` stay **mutable while `status = 'open'`**, so a requote before payment (§2.2 quote freshness) can replace the quote and its amounts. They freeze once `status <> 'open'` (`completed` or `expired`, `src/db/schema.ts:1151`), which is when payment is confirmed or the checkout ends.
  * **Orders.** All landed-cost columns except `landed_cost_order_ref` and `landed_cost_guaranteed` freeze once `landed_cost_mode` is non-null. Orders exist only after payment. `landed_cost_order_ref` may go from NULL to a value once, set by the commit.

**Write order for the checkout ↔ quote reference.** `cm__landed_cost_quotes.checkout_id` references the checkout, and `cm__checkouts.landed_cost_quote_id` references the quote. Neither FK is deferrable. Every quote and requote therefore writes in this order, in one transaction under the checkout's row lock:

1. The checkout row already exists (created by `prepareCheckout` with `landed_cost_mode` set and `landed_cost_quote_id = NULL`).
2. `INSERT` the `cm__landed_cost_quotes` row with `checkout_id` = that checkout.
3. `UPDATE cm__checkouts SET landed_cost_quote_id = <new quote>, duty_minor = …, import_tax_minor = …, customs_fee_minor = …, total_minor = …`. This is allowed because the checkout is still `open`.

A requote inserts a new quote row and repeats step 3. Earlier quote rows are kept (quotes are append-only and referenced by snapshot). A DDP checkout with `landed_cost_quote_id IS NULL` cannot be confirmed: `confirm` refuses it, and a TBD+3 CHECK `cm_checkout_ddp_quoted` requires `(landed_cost_mode = 'ddp' AND status <> 'open') IS NOT TRUE OR landed_cost_quote_id IS NOT NULL`.

`CHECK_PINNED` (`src/governance/agent-reads.test.ts:41`) gains `checkouts.landed_cost_mode`, `orders.landed_cost_mode`, `shops.landed_cost_provider`, `landed_cost_accounts.landed_cost_provider`, `landed_cost_quotes.incoterm`, `landed_cost_operations.state` and `landed_cost_operations.operation`. `src/db/schema.ts` mirrors every column.

### 2.7 Fulfilment gate until the landed-cost commit is confirmed

A paid DDP order has collected duties, import taxes and fees from the buyer. If the Zonos order creation (`commit`) ends `refused`, or stays unconfirmed past its deadline, and the parcel ships anyway, it travels as DAP: the carrier collects duties from a buyer who already paid them. Commerce therefore **never ships a DDP order before its landed-cost commit is `confirmed`**, except as DAP after an audited waive that refunded the landed cost (choice (b) below).

**Gate state.** A DDP order's landed-cost gate is **satisfied** when either:

* a `commit` operation for the order is `confirmed` (choice (a) re-commits count, since they are `commit` rows too), or
* the order has its one audited `waive` row (choice (b) below, `cm_landed_cost_op_waive_once`).

Otherwise the gate is **active**. One function, `landedCostGate(tx, order) → "none" | "active" | "satisfied"`, computes this under the order lock. It is the only definition that `ensureGateHolds`, the hold-release refusal, `processPaidOrder` and the §2.3 invariants use. Domestic and DAP orders return `"none"`.

**The hold.** It mirrors the Track C fraud hold (§3.3) and reuses `cm__fulfillment_holds` with no DDL:

* Handle `landed_cost:<provider>` (for Zonos, `landed_cost:zonos`), reason `other` (`HoldReason`, `src/db/schema.ts:1697`), `held_by = 'archway:gate'`, with a fixed operator-facing note "Waiting for duties and taxes to be registered with the landed-cost provider". `cm__fulfillment_holds_live_handle_ux` makes placing it idempotent. The `landed_cost:` prefix is reserved (§3.7), so no app or person can place or release this handle through the public hold API.
* **Placed through `syncFulfillmentOrders` in `ensureOrder`** (`src/checkout/orders.ts:216`). The transaction that creates a DDP order inserts the `commit` row in `cm__landed_cost_operations` (`state='prepared'`) **before** its `syncFulfillmentOrders` call (`:524`), so that call's `ensureGateHolds` sees an active gate and places the hold on the fulfilment orders it creates.
* **Placed before status is derived, in every `syncFulfillmentOrders`** (`src/fulfillment/orders.ts:382`). The shared helper `ensureGateHolds(tx, order, snapshot)`, which also applies the fraud hold (§3.3), runs inside `syncFulfillmentOrders` **after** fulfilment orders are inserted (`insertFulfillmentOrder`, `:402`) and assignments are written, and **before** the status loop (`deriveStatus`, `:427–438`). It inserts the missing gate holds on every fulfilment order that is not `closed` or `cancelled`, and adds them to the snapshot's `holds` map. `deriveStatus` then counts them, so a fulfilment order created or split by a reroute, move or edit enters `status = 'on_hold'` **in the same sync transaction** and is never `open`, even briefly, for a concurrent `createFulfillment`. The helper reads gate state under the order lock that `syncFulfillmentOrders` already requires. It inserts holds directly (§3.7) and never calls `holdFulfillmentOrder`, which would recurse into `syncFulfillmentOrders` and count against `HOLD_LIMIT`. It queues `fulfillment_orders/placed_on_hold` for each hold it inserts. It **never inserts a hold while the gate is satisfied**, so a sync after a confirmed commit or a waive re-adds nothing.
* **Released only by a gate action, in the transaction that satisfies the gate.** There are two:
  * **Commit confirmed.** The commit worker records `confirmed` with `remote_id` and sets `cm__orders.landed_cost_order_ref`.
  * **Waive (choice (b)).** The audited operator action described below inserts the `waive` row.

  In the same transaction, after recording the satisfying row, the action calls the internal `releaseGateHolds(tx, order, "landed_cost:", by)`. It marks exactly the live `landed_cost:<provider>` handles released, then runs the same tail as `releaseFulfillmentOrderHold` (`src/fulfillment/holds.ts:121–128`): `syncFulfillmentOrders`, then `processPaidOrder(…, true)` on the re-read order, then `fulfillment_orders/hold_released`. Because the gate is already satisfied when that sync runs, `ensureGateHolds` re-adds nothing, `processPaidOrder` sees no active landed-cost gate, and the order auto-fulfils **once** if nothing else holds it. A later sync, release or webhook finds the gate satisfied and the hold released, so it neither re-holds nor ships again. Release never touches `cm__orders.hold_reason` and never calls `resolveHold`.
* **The public release refuses gate handles.** `releaseFulfillmentOrderHold`, reached through the hold-release API or the admin Release button, refuses any request whose matching holds include a `landed_cost:*` handle (409 `GATE_HOLD_MANAGED`: "duties are not registered yet: requote and re-commit, or record a DAP waive"). This applies to every caller, app or staff, whatever the gate state. Staff use the audited gate actions, which are the only privileged path. This is what closes the escape-path deadlock. A person who "just released" the hold before revision 3 would have had it re-added by the sync at `src/fulfillment/holds.ts:121`, and `processPaidOrder` at `:125` would have refused to ship. Now the person records the resolution, and the release follows from it.

**Deadlines.** The commit worker retries `unknown` through reconciliation (§2.5) with backoff 1, 5, 30 and 120 minutes. The commit is **failed** when it ends `refused`, or when it is not `confirmed` within `landedCost.commitDeadlineHours` (default 24) or before the quote's `expires_at`, whichever comes first. A failed commit sets the order's attention flag (`attentionReason`, segment `landed_cost`) and raises an operator item. The hold stays.

**Terminal failure policy.** A failed commit is resolved only by an explicit, audited choice by the shop or an operator. Commerce never picks one automatically:

| Choice | What happens | Who pays |
|---|---|---|
| **(a) Requote and re-commit** | Commerce requests a new quote for the same lines, destination and shipment. The new commit uses a new `operation_key`. If the new landed cost exceeds what the buyer paid, the shop absorbs the difference and the buyer is never charged again. When the new commit is `confirmed`, the gate is satisfied and the commit worker releases the hold as above. The order's frozen buyer-facing amounts do not change, and the new quote ID and the shop-funded delta are recorded on the commit operation | The shop, for any increase |
| **(b) Refund landed cost, disclose DAP, waive and ship** | One audited operator action, `waiveLandedCostGate(tx, order, { actor, reason, refundId })`, under the order lock. (1) It requires a `succeeded` refund on this order whose landed-cost components bring the refunded `duty_minor`, `import_tax_minor` and `customs_fee_minor` up to the collected amounts (§2.3 component columns; the refund is issued first through the normal refund path). (2) It requires that the DAP disclosure ("duties and taxes will be collected on delivery") has been sent to the buyer, and records `dap_disclosed_at`. (3) It inserts the terminal `cm__landed_cost_operations` row `operation = 'waive'`, `state = 'confirmed'`, with `waived_by`, `waive_reason`, `waive_refund_id` and `dap_disclosed_at` (`cm_landed_cost_op_waive_audit`), `operation_key = 'waive:<order id>'` and `request_digest` over `(order, refund, actor, reason)`. (4) It calls `releaseGateHolds`, so the order ships **once**, as DAP. A second call finds the waive and refuses (409, already waived). Any outstanding `prepared|sent|unknown` commit is cancelled at the provider through the normal `cancel` operation, and a commit that is confirmed late after a waive changes nothing in fulfilment. **Or cancel** the order and refund it in full through the existing cancel path. A cancelled order never ships, so no waive is needed | The buyer pays duties on delivery (DAP), or the order is cancelled |

Until one choice is made, the order stays held. `landed_cost_unconfirmed_not_shipped` (§2.3) proves that no DDP order shipped without a confirmed commit or an earlier audited waive with its linked succeeded refund. `landed_cost_waive_refunded` proves every waive refunded the landed cost in full.

---

## 3. Track C: fraud decisions and chargeback guarantee (`FraudProviderPort`)

### 3.1 Reuse first, no duplicate risk state

| Existing primitive | Wave 2 use |
|---|---|
| `cm__order_risk_assessments` (append-only, `provider text`) | Every provider decision appends one row with `provider IN ('signifyd','nofraud')` and `facts` limited to reason codes and descriptions (`RiskFact`, `src/db/schema.ts:2078`). Level mapping: `approve → LOW`, `review → MEDIUM`, `decline → HIGH` |
| `cm__orders.risk_level` | Derived by one deterministic rule: the **maximum severity across the latest assessment row of each contributing source** (§3.3, "Risk level precedence"). No writer sets it from a single row any more |
| `cm__shops.hold_high_risk_orders` | Governs whether `decline` (HIGH) places the **order-level** hold, exactly as in `src/orders/risk.ts:262` |
| `cm__fulfillment_holds` with reason `high_risk_of_fraud` | A **gate-holding** evaluation (§3.3) holds every fulfilment order that is not closed or cancelled with `handle = 'fraud:<provider>'`, including fulfilment orders that `syncFulfillmentOrders` creates later (§3.3). `cm__fulfillment_holds_live_handle_ux` makes placing it idempotent. `approve`, or an audited operator override (`state = 'overridden'`), releases exactly those handles through the internal `releaseGateHolds` (§2.7), whose tail is that of `releaseFulfillmentOrderHold` (`src/fulfillment/holds.ts:107–128`). The `fraud:` prefix is reserved (§3.7) |
| `orders/risk_assessment_changed` (`src/events/shopify/topics.ts:172`) | Emitted once per appended assessment through `queueEvent`, as `assessOrder` does |
| `cm__disputes` | Guarantee claims reference the dispute row. There is no new dispute table |

New state appears only where nothing existing can hold it: provider configuration (`cm__fraud_accounts`), the provider case lifecycle and guarantee disposition (`cm__fraud_evaluations`), and idempotent outbound calls (`cm__fraud_operations`).

**Hold safety.** `cm__orders.hold_reason` is free text accumulated by `addReason`, and `resolveHold('released')` clears **all** of it (`src/orders/holds.ts:4`). An automatic fraud approval must never clear a payment-mismatch hold, so approval **never** calls `resolveHold`. Approval releases only the `fraud:<provider>` fulfilment holds. An order-level hold placed for a fraud `decline` is ended only by a person (`resolveHold`). Wave 2 has no automatic cancel path (OD-4, resolved: hold only).

### 3.2 Port contract (`src/fraud/port.ts`)

```ts
export type FraudProviderId = "none" | "signifyd" | "nofraud";
export type FraudDecision = "approve" | "review" | "decline";
export type GuaranteeDisposition = "pending" | "approved" | "declined" | "submitted" | "won" | "lost";
export type FraudSubject = Write & {
  orderId: string | null; checkoutId: string; amount: Amount; createdAt: string;
  paymentSignals: { avs: string | null; cvv: string | null; bin: string | null; last4: string | null;
    gateway: PaymentProviderId; providerPaymentId: string | null };
  deviceSessionId: string | null; buyerIp: string | null;
  // PII is sent to the provider under contract and is NOT persisted by Commerce (see 3.6)
  buyer: { email: string | null; phone: string | null };
  billing: MailingAddress | null; shipping: MailingAddress | null;
  lines: { sku: string | null; title: string; quantity: number; unitMinor: bigint }[];
};
export type FraudResult = { caseId: string; decision: FraudDecision; score: number | null;
  guarantee: GuaranteeDisposition | null; reasonCodes: string[] };
export interface FraudProviderPort {
  readonly id: FraudProviderId;
  evaluatePreAuth?(p: FraudSubject, o: CallOptions): Result<FraudResult>;   // only where Commerce calls confirm()
  submitSale(p: FraudSubject, o: CallOptions): Result<FraudResult>;
  recordFulfillment(p: Write & { caseId: string; fulfillmentId: string; carrier: string | null; tracking: string | null }, o: CallOptions): Result<void>;
  recordReturn(p: Write & { caseId: string; refundId: string; amount: Amount }, o: CallOptions): Result<void>;
  recordCancellation(p: Write & { caseId: string }, o: CallOptions): Result<void>;
  submitClaim?(p: Write & { caseId: string; disputeId: string; reason: string }, o: CallOptions): Result<{ claimId: string }>;
  retrieve(p: { caseId: string }, o: CallOptions): Result<FraudResult>;
}
```

### 3.3 Lifecycle

**Post-auth (default).** This adds no checkout latency and is the standard mode for both vendors.

1. `ensureOrder` (`src/checkout/orders.ts:216`) commits the order. In the same transaction, **before** its `syncFulfillmentOrders` call (`:524`), it inserts `cm__fraud_evaluations (state='queued', mode='post_auth', hold_until_decision)` and an outbox job keyed by `(order_id, fraud_account_id)`. `hold_until_decision` is **snapshotted** from the shop's `fraud.holdUntilDecision` setting (default `true` when a guarantee is enabled) at evaluation creation, and never changes afterwards, so a later settings change cannot release or gate an order that is already being evaluated. A linked `pre_auth` evaluation keeps the value snapshotted when it was created. When the snapshot is `true`, the `:524` sync's `ensureGateHolds` places `high_risk_of_fraud` fulfilment holds (`handle='fraud:<provider>'`) on the fulfilment orders it creates, before their status is derived (§2.7). When it is `false`, no hold is placed until a `decline` arrives.
2. A worker claims the job (`FOR UPDATE SKIP LOCKED`, short transaction, no network I/O under locks), calls `submitSale` through `cm__fraud_operations` (idempotent `prepared → sent → confirmed|refused|unknown`), then locks the order and evaluation, rechecks `revision`, and applies the result.
3. Result application (one transaction, under the order lock):
   * Append a `cm__order_risk_assessments` row with `provider = '<fraud provider>'`, recompute `cm__orders.risk_level` by the precedence rule below, and emit `orders/risk_assessment_changed` for the appended row.
   * Update the evaluation (`state = 'decided'`, `decision`, `revision + 1`), then run `syncFulfillmentOrders`, whose `ensureGateHolds` applies the gate-holding rule below to the new state.
   * `approve`: the evaluation stops being gate-holding. Release the `fraud:<provider>` holds through `releaseGateHolds` and nothing else.
   * `review`: gate-holding only when `hold_until_decision = true`. Keep the holds, or place none. Wait for the webhook or poll.
   * `decline`: **always** gate-holding, whatever `hold_until_decision` says. Keep the holds, or place them now on an order that had none because its snapshot was `false`. Add the order-level hold only as described in "Late declines" below. `fraud.declineAction` has the single Wave 2 value `hold_only` (OD-4, resolved): Commerce never cancels or refunds automatically.
   * An evaluation already in `overridden` (§3.3 "Operator override") is terminal. A later provider result is stored and appended as a risk assessment, which keeps `risk_level` truthful, and raises the attention flag if it is a `decline`. It never changes `state` and never re-gates.
4. Webhook or poll updates go through the same application step with fencing: `cm__fraud_evaluations.revision` increases monotonically. An event carrying an older provider revision or timestamp is stored and ignored. Terminal guarantee dispositions (`won`, `lost`) never regress.
5. Fulfilment, return and cancellation events are forwarded (`recordFulfillment`, `recordReturn`, `recordCancellation`) as durable operations. Failures never block fulfilment.

**Risk level precedence.** Today `riskPolicy` reads the latest assessment row **of any provider** as `previous` (`src/orders/risk.ts:237–240`), and `assessOrder` writes its own result into `cm__orders.risk_level` (`:270–278`). Every fulfilment-hold release calls `processPaidOrder(…, true)` → `assessOrder` (`src/fulfillment/holds.ts:125`, `src/orders/processing.ts:77–78`). So releasing the fraud hold after a provider decision would append an `archway` row and overwrite a provider's `HIGH` with Commerce's own `LOW`, or the reverse. Wave 2 fixes this with two changes:

1. **Per-provider deduplication.** `riskPolicy`'s `previous` lookup filters `provider = 'archway'`. `assessOrder` compares only against its own last row, so re-running it with unchanged facts appends nothing, whatever a fraud provider wrote in between. `insertAssessment` writes `provider = 'archway'` explicitly.
2. **One deterministic rule for `cm__orders.risk_level`:** the **maximum severity (`HIGH > MEDIUM > LOW`) across the latest assessment row of each source** that has written for the order (`archway` plus any fraud provider). One shared function, `deriveRiskLevel(tx, orgId, orderId)`, computes it under the order lock with `select distinct on (provider) risk_level … order by provider, created_at desc, id desc`, then takes the maximum. Both `assessOrder` and fraud result application call it, and no other code writes `risk_level`.

Consequences:

* A fraud `decline` (`HIGH`) cannot be lowered by a later `archway` `LOW`, and an `archway` `HIGH` (for example a payment mismatch signal) cannot be lowered by a fraud `approve`.
* When a fraud provider resolves `review → approve`, its new `LOW` row replaces its own earlier `MEDIUM` or `HIGH` row as that provider's latest. The derived level drops only as far as the `archway` latest row allows. An independent `archway` `HIGH` keeps the order `HIGH`.
* `orders/risk_assessment_changed` keeps one event per appended row. Its `previous_risk_level` is the same provider's previous row, and `provider_title` names that provider (`riskAssessmentBody`, `src/orders/risk.ts:228`, gains a provider argument instead of the fixed "Archway"). The order's derived level is carried as an additional key, recorded in `src/orders/contracts/orders-risk_assessment_changed.json`.

**Gate-holding evaluations.** One function, `fraudGate(tx, order) → "none" | "active" | "satisfied"`, defines when a fraud evaluation holds fulfilment. `ensureGateHolds`, guard 2 below, `riskReady`, the hold-release refusal (§3.7), P7B rollback (§5.2) and the fraud invariants (§3.5) all use it, and nothing else decides it. An evaluation is **gate-holding** by this table:

| Evaluation `state` / `decision` | `hold_until_decision = true` | `hold_until_decision = false` |
|---|---|---|
| `queued`, `submitted` | holds | does not hold |
| `decided`, `decision = 'review'` | holds | does not hold |
| `decided`, `decision = 'decline'` | **holds** | **holds** |
| `decided`, `decision = 'approve'` | does not hold | does not hold |
| `overridden` (audited, terminal) | does not hold | does not hold |
| `failed` | holds until an audited transition to `overridden` | does not hold |
| `cancelled` | does not hold | does not hold |

A decline holds until a person records an override (below) or the order is cancelled (`processPaidOrder` never fulfils a cancelled order, `src/orders/processing.ts:71`). `fraudGate` is `"active"` when any evaluation linked to the order is gate-holding. It is `"satisfied"` when the order has at least one evaluation and none is gate-holding. It is `"none"` when the order has no evaluation. `fraud.holdUntilDecision = false` now does what it says: the order neither gets `fraud:<provider>` holds nor waits in `processPaidOrder` while the provider decides, and only a `decline` gates it.

**Fulfilment gating for fulfilment orders created later.** `syncFulfillmentOrders` creates or splits fulfilment orders after `ensureOrder` (reroutes, moves, edits; `src/fulfillment/orders.ts:382,402`, `src/fulfillment/move.ts:42,144`). A hold placed only at `ensureOrder` would leave those unprotected and void the chargeback guarantee. Two independent guards close this:

1. **Placed before status is derived in `syncFulfillmentOrders`.** The shared `ensureGateHolds(tx, order, snapshot)` helper (§2.7) runs inside `syncFulfillmentOrders`, under the order lock it already holds, **after** fulfilment orders are inserted and assignments written and **before** the `deriveStatus` loop (`src/fulfillment/orders.ts:427–438`). For each gate-holding evaluation it inserts `fraud:<provider>` on every fulfilment order that is not closed or cancelled and lacks a live one, and adds it to the snapshot's `holds`. New and split fulfilment orders therefore enter `on_hold` in the same transaction that creates them. The live-handle unique index makes this idempotent. Gate holds are inserted directly and are outside `HOLD_LIMIT` (§3.7), so a merchant's ten holds can never crowd a gate hold out.
2. **Gate auto-fulfilment in `processPaidOrder` (guard 2).** `processPaidOrder` (`src/orders/processing.ts:70`) returns before `autoFulfill` whenever `fraudGate(tx, order) = "active"` or `landedCostGate(tx, order) = "active"`, **regardless of `awaitsStripeRisk` and of `holdResolution`**. This check sits beside the existing `holdReason` check (`:71`), so the `holdResolution === 'released'` bypass at `:77` cannot skip it. An `overridden` or approved evaluation is not gate-holding, so guard 2 lets that order through.

**How a fraud decision satisfies the `stripeRiskReady` gate.** Today `processPaidOrder` with `awaitsStripeRisk` waits while `holdHighRiskOrders && !stripeRiskReady` (`:79`), and `stripeRiskReady` is true only when the order's Stripe PaymentIntent has a stored charge (`src/orders/risk.ts:202`). An NMI or Authorize.Net order never has one. Wave 2 replaces it with `riskReady` in `assessOrder`'s result:

* `riskReady = stripeRiskReady OR fraudGate(tx, order) = "satisfied"`. "Satisfied" covers a decided `approve`, an audited `overridden`, and an undecided evaluation whose snapshot is `hold_until_decision = false`, as long as no evaluation of the order is gate-holding.
* A Stripe order with no fraud provider behaves exactly as today. A non-Stripe order with an active fraud provider becomes ready when the provider approves, when a person overrides, or at once when the shop chose not to hold until decision. A non-Stripe order without a fraud provider keeps today's behaviour for Braintree and Adyen.
* `processPaidOrder` checks `riskReady` where it checked `stripeRiskReady`. The Stripe webhook call site (`src/webhooks/stripe.ts:196`) keeps reading `stripeRiskReady`, because it reacts to a Stripe charge specifically.
* `assessOrder` decides its own order-level hold from **its own** `archway` result, never from the derived `risk_level`. A provider `HIGH` that a person overrode therefore keeps `risk_level = HIGH`, which stays truthful, but does not make the release path re-hold the order.

**Late declines and resolved order holds.** `assessOrder` places an order-level hold only when `holdResolution === null && holdReason === null` (`src/orders/risk.ts:262`), and the fulfilment check treats a hold as active only while `holdReason !== null && holdResolution === null` (`src/fulfillment/service.ts:164`). A decline that arrives **after** a person already resolved the order hold once (`holdResolution IS NOT NULL`) must not write `holdReason`: the hold would be both unenforced and impossible to resolve again. The rule is:

* `holdResolution IS NULL` and `hold_high_risk_orders` → add `Fraud provider declined: <provider> case <id>` through `addReason` (it joins any payment-mismatch reason already there).
* `holdResolution IS NOT NULL`, or `hold_high_risk_orders = false` → write no `holdReason`. The decline relies on the `fraud:<provider>` fulfilment holds, which a decline always keeps and `ensureGateHolds` re-applies to new fulfilment orders. The order's attention flag (`attentionReason`, segment `fraud`) says why. A person ends it with the audited **operator override** below, or by cancelling and refunding the order through the existing paths.

**Operator override (audited, terminal).** Before revision 3, the only exit for a declined order was a person releasing the `fraud:<provider>` handles. That release runs `syncFulfillmentOrders` (`src/fulfillment/holds.ts:121`), whose `ensureGateHolds` re-adds the hold because the evaluation is still a decline, and then `processPaidOrder` (`:125`), whose guard 2 refuses to ship. The exit was a deadlock. Revision 3 makes the person's decision a recorded state, so the gate is satisfied **before** the release runs:

* `overrideFraudEvaluation(tx, evaluationId, { actor, reason })`, an admin action, runs under the order lock. It is allowed only on a gate-holding evaluation (a decline, or `queued`/`submitted`/`review` with `hold_until_decision`). It sets `state = 'overridden'`, `override_actor`, `override_reason`, `overridden_at = now()` and `revision + 1` (`cm_fraud_eval_override_audit`, §3.5; the row itself is the audit record, and the override columns never change once set), and in the same transaction calls `releaseGateHolds(tx, order, "fraud:", actor)` (§2.7). That function's `syncFulfillmentOrders` finds no gate-holding evaluation and re-adds nothing. Its `processPaidOrder(…, true)` passes guard 2, finds `riskReady` true through `fraudGate = "satisfied"`, and auto-fulfils **once** if nothing else holds the order.
* The override never touches `cm__orders.hold_reason` and never calls `resolveHold`. If the decline also wrote an order-level hold (first bullet of "Late declines"), the person resolves that hold separately through `resolveHold`. Until they do, `processPaidOrder` returns at its `holdReason` check (`:71`), and the order ships once, at that resolution.
* `overridden` is terminal: no later provider event moves the evaluation out of it (step 3 above), and the guarantee disposition stays whatever the provider reports. Overriding a decline normally forfeits the chargeback guarantee, and the admin action says so before it is confirmed.
* Rollback (§5.2) uses the same action per evaluation, with the rollback as its recorded reason. It is never automatic.

**Pre-auth (optional per shop).** Available only on routes where Commerce itself calls `PaymentGatewayPort.confirm` (Braintree, Adyen, NMI, Authorize.Net). It is **unavailable for Stripe-hosted Checkout**, where Stripe confirms and Stripe Radar applies.

* `evaluatePreAuth` runs after `createSession` and before `confirm`, with a hard deadline `fraud.preAuthTimeoutMs` (default 1,500, range 300 to 3,000).
* `decline` → `confirm` is never called and the checkout returns a generic payment refusal (no fraud detail to the buyer).
* `review` → configurable `fraud.preAuthReview ∈ {allow_and_hold, decline}`. `allow_and_hold` creates the evaluation with `hold_until_decision = true` whatever `fraud.holdUntilDecision` says, so the order it lets through is gated until the review resolves.
* Timeout or error → `fraud.preAuthFailMode ∈ {open, closed}`, default `open`. On fail-open, a post-auth evaluation is queued for the resulting order.
* Pre-auth decisions are stored as `cm__fraud_evaluations (mode='pre_auth', checkout_id, order_id NULL)` and linked to the order at `ensureOrder`.

**Device fingerprinting and CSP.** The fraud module adds hosts **only** when the shop's frozen fraud route enables it. The checkout snapshot freezes `fraud_provider` like `payment_provider`, so the policy cannot change mid-session. Additions are applied by a separate `fraudDirectives(provider, live)` merged into `checkoutCsp` (`src/checkout/checkout-page.ts:194`). The module's domains go into `PAYMENT_DOMAINS`-style stripping.

| Module | script-src | connect-src | frame-src | img-src |
|---|---|---|---|---|
| Signifyd device fingerprint (V-S3) | `https://cdn-scripts.signifyd.com` | `https://*.signifyd.com` plus any device-intelligence hosts the traces show, each named exactly | per traces, else ∅ | per traces, else ∅ |
| NoFraud device JS (V-F3) | `https://services.nofraud.com` | per traces | per traces | per traces |

The session ID is generated server-side (128-bit random), emitted as an escaped `data-fraud-session` attribute and passed to the vendor script by the external adapter module. There is no inline script and no `unsafe-inline`. Wildcards are allowed only where V-S3/V-F3 traces prove them necessary, and then only under the vendor's registrable domain. Report-only traces in each supported browser, followed by enforced sandbox runs with zero violations, are required before enablement (base ADR §7 rule). `src/checkout/csp.test.ts` asserts the fraud hosts appear only when enabled, never on `thanksCsp`, and never in the other mode.

### 3.4 Provider adapters (native `fetch`, zero dependencies)

**Signifyd (API v3, V-S1).**

* Base `https://api.signifyd.com/v3`, HTTP Basic with the team API key (sealed `signifyd.apiKey`).
* Pre-auth: `POST /orders/events/checkouts`. Post-auth: `POST /orders/events/sales`, or `/transactions` to attach the payment to a prior checkout. Lifecycle: `/orders/events/fulfillments`, the returns endpoints, cancellations. Claims: the claims endpoint, for chargebacks on guaranteed orders.
* Decision mapping: `ACCEPT → approve`, `HOLD`/pending → `review`, `REJECT → decline`. Guarantee `APPROVED|DECLINED|PENDING` → `approved|declined|pending`. Claim outcomes → `submitted|won|lost`.
* Webhook `POST /webhooks/fraud/signifyd/:orgId`. **Docs-confirmed (V-S2):** Signifyd v3 sends header `X-SIGNIFYD-SEC-HMAC-SHA256` carrying the Base64 `HMAC-SHA256(teamApiKey, rawBody)` over the raw body bytes. Base64-decode the header and compare with `timingSafeEqual` on equal-length buffers. A recorded sandbox delivery must still confirm it before the adapter PR and before live rollout. Dedupe on the provider event ID or a digest of `(caseId, checkpointAction, updated timestamp)` when none exists.

**NoFraud (V-F1).**

* Base `https://api.nofraud.com` (production) or `https://apitest.nofraud.com` (sandbox) per V-F1, with the API token sealed as `nofraud.apiKey`.
* `POST /api/v1/transactions` with AVS and CVV result codes, BIN, last 4, customer, addresses, line items and device session.
* Decisions `pass → approve`, `review → review`, `fail` or `fraud → decline` (the full vocabulary is pinned by V-F1; an unknown value maps to `review`, never `approve`).
* Review resolution comes by webhook (`POST /webhooks/fraud/nofraud/:orgId`, authentication per V-F2) or by polling the status endpoint (`GET /api/v1/status_by_url/…` as named in the initial scope, pinned by V-F1) every 15 minutes for up to 72 hours. After that, the evaluation stays `review` and the order stays held for a person.

**Receipts.** Fraud webhooks are stored in `cm__provider_events` with `provider IN ('signifyd','nofraud')` and **null** route columns (allowed by `cm_provider_event_route_pair`, `db/0839:463–468`, and not matched by the `cm_provider_event_route_fk` MATCH SIMPLE FK). A **separate** drainer `src/ops/fraud-replay-worker.ts` uses its own lease job name (`fraud-replay-lease`, not the `stripe-replay-lease` / `archway:stripe-replay-worker:` lock of `src/ops/provider-replay-worker.ts:43–46`), so fraud backlog never delays payment settlement. `drainProviderEvents` already ignores providers it has no handler for (`:37–41,60`). Routes `/webhooks/fraud/:provider/:orgId` are registered in `src/shop/routes.test.ts`.

**Chargeback handoff.** When `applyDispute` / `applyProviderDispute` (`src/checkout/disputes.ts:42,60`) opens a dispute on an order whose evaluation has `guarantee='approved'`, Commerce enqueues `submitClaim` (Signifyd) with the dispute ID. It sets `guarantee='submitted'` and updates to `won|lost` from provider events. PSP evidence submission (`submitEvidence`) is independent and unchanged. A won guarantee claim never alters `cm__disputes` money state, because it is a reimbursement from the fraud provider. Reconciliation reports it separately.

### 3.5 Schema (TBD+4) and forced RLS

```sql
-- TBD+4 sketch
CREATE TABLE IF NOT EXISTS base.cm__fraud_accounts (
  org_id uuid NOT NULL REFERENCES base.cm__shops (org_id), id uuid NOT NULL,
  fraud_provider text NOT NULL, account_ref text NOT NULL, live boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true, retired_at timestamptz,
  guarantee_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cm_fraud_account_provider CHECK (fraud_provider IN ('signifyd', 'nofraud')),
  PRIMARY KEY (org_id, id), UNIQUE (org_id, fraud_provider, id));
CREATE UNIQUE INDEX IF NOT EXISTS cm_fraud_active_account
  ON base.cm__fraud_accounts (org_id, fraud_provider, live) WHERE retired_at IS NULL;

CREATE TABLE IF NOT EXISTS base.cm__fraud_evaluations (
  org_id uuid NOT NULL, id uuid NOT NULL,
  fraud_provider text NOT NULL, fraud_account_id uuid NOT NULL,
  checkout_id uuid, order_id uuid, risk_assessment_id uuid,
  mode text NOT NULL, state text NOT NULL, idempotency_key text NOT NULL,
  provider_case_id text, decision text, guarantee text, score integer,
  reason_codes text[] NOT NULL DEFAULT '{}',
  revision integer NOT NULL DEFAULT 0, provider_revision text,
  hold_applied boolean NOT NULL DEFAULT false, decided_at timestamptz,
  -- Snapshotted from the shop's fraud.holdUntilDecision when the evaluation is created; never updated (§3.3).
  hold_until_decision boolean NOT NULL,
  -- Audited operator override (§3.3). Set exactly when state = 'overridden'.
  override_actor text, override_reason text, overridden_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cm_fraud_eval_mode CHECK (mode IN ('pre_auth', 'post_auth')),
  CONSTRAINT cm_fraud_eval_state CHECK (state IN ('queued', 'submitted', 'decided', 'failed', 'cancelled', 'overridden')),
  CONSTRAINT cm_fraud_eval_override_audit CHECK ((state = 'overridden') = (
    override_actor IS NOT NULL AND btrim(override_actor) <> ''
    AND override_reason IS NOT NULL AND btrim(override_reason) <> '' AND overridden_at IS NOT NULL)),
  CONSTRAINT cm_fraud_eval_decision CHECK (decision IS NULL OR decision IN ('approve', 'review', 'decline')),
  CONSTRAINT cm_fraud_eval_guarantee CHECK (guarantee IS NULL OR guarantee IN ('pending', 'approved', 'declined', 'submitted', 'won', 'lost')),
  CONSTRAINT cm_fraud_eval_subject CHECK (checkout_id IS NOT NULL OR order_id IS NOT NULL),
  CONSTRAINT cm_fraud_eval_reasons CHECK (cardinality(reason_codes) <= 32),
  -- Every element matches [A-Za-z0-9_.:-]+. The comma count proves no element holds a comma or is NULL
  -- (array_to_string skips NULLs), so the joined string maps back to the array exactly.
  CONSTRAINT cm_fraud_eval_reason_format CHECK (
    array_to_string(reason_codes, ',') ~ '^([A-Za-z0-9_.:-]+(,[A-Za-z0-9_.:-]+)*)?$'
    AND length(array_to_string(reason_codes, ',')) - length(replace(array_to_string(reason_codes, ','), ',', ''))
        = greatest(cardinality(reason_codes) - 1, 0)),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, fraud_account_id, idempotency_key),
  FOREIGN KEY (org_id, fraud_provider, fraud_account_id) REFERENCES base.cm__fraud_accounts (org_id, fraud_provider, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id),
  FOREIGN KEY (org_id, risk_assessment_id) REFERENCES base.cm__order_risk_assessments (org_id, id));
CREATE UNIQUE INDEX IF NOT EXISTS cm_fraud_eval_case_ux
  ON base.cm__fraud_evaluations (org_id, fraud_account_id, provider_case_id) WHERE provider_case_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cm_fraud_eval_order_post_ux
  ON base.cm__fraud_evaluations (org_id, fraud_account_id, order_id) WHERE mode = 'post_auth' AND order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cm_fraud_eval_due_ix
  ON base.cm__fraud_evaluations (org_id, state, updated_at) WHERE state IN ('queued', 'submitted');
-- fraudGate(tx, order) lookup. A trigger refuses leaving 'overridden', any change to hold_until_decision,
-- and any change to the override columns once set (modelled on base.refuse_column_change).
CREATE INDEX IF NOT EXISTS cm_fraud_eval_order_ix
  ON base.cm__fraud_evaluations (org_id, order_id) WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS base.cm__fraud_operations (
  org_id uuid NOT NULL, fraud_provider text NOT NULL, fraud_account_id uuid NOT NULL,
  operation_key text NOT NULL, operation text NOT NULL, request_digest text NOT NULL, state text NOT NULL,
  remote_id text, evaluation_id uuid, attempt_fence integer NOT NULL DEFAULT 1, lease_until timestamptz,
  next_due_at timestamptz, last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cm_fraud_op_state CHECK (state IN ('prepared', 'sent', 'confirmed', 'refused', 'unknown')),
  CONSTRAINT cm_fraud_op_kind CHECK (operation IN ('pre_auth', 'sale', 'fulfillment', 'return', 'cancellation', 'claim', 'retrieve', 'erasure')),
  PRIMARY KEY (org_id, fraud_provider, fraud_account_id, operation_key),
  FOREIGN KEY (org_id, fraud_provider, fraud_account_id) REFERENCES base.cm__fraud_accounts (org_id, fraud_provider, id),
  FOREIGN KEY (org_id, evaluation_id) REFERENCES base.cm__fraud_evaluations (org_id, id));

ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS fraud_provider text, ADD COLUMN IF NOT EXISTS fraud_account_id uuid;
ALTER TABLE base.cm__checkouts ADD COLUMN IF NOT EXISTS fraud_provider text, ADD COLUMN IF NOT EXISTS fraud_account_id uuid;
-- then, each NOT VALID + VALIDATE in this file: cm_shop_fraud_fk, cm_shop_fraud_pair, cm_checkout_fraud_fk, cm_checkout_fraud_pair
```

All three tables are created in the db/0835-style RLS block and covered by `db/activation/tenant_rls.sql` discovery. The verification suite runs every Track C test with forced RLS and unset, wrong and correct `app.org_id` (base ADR §1). `CHECK_PINNED` gains `fraud_accounts.fraud_provider`, `fraud_evaluations.{mode,state,decision,guarantee}`, `fraud_operations.{state,operation}`, `shops.fraud_provider` and `checkouts.fraud_provider`. `fraud_evaluations.reason_codes` is a text array. It is listed in `CHECK_PINNED` and pinned by `cm_fraud_eval_reason_format` in the sketch above (every element is a non-empty, non-NULL string over `[A-Za-z0-9_.:-]`), together with the 32-element cap `cm_fraud_eval_reasons`.

**Fraud invariants** (new rules in `scripts/check-invariants.sql`, all computed through the §3.3 gate-holding table):

* `fraud_gate_holds_present`: every fulfilment order with `status NOT IN ('closed', 'cancelled')` of an order that has a gate-holding evaluation has a live `fraud:<provider>` hold for that evaluation's provider. With `createFulfillment` refusing `on_hold`, this is what proves no gated order ships.
* `fraud_gate_not_auto_fulfilled`: no fulfilment of an order was created while an evaluation that is gate-holding **now** was already in its current gate-holding state. That state began at the evaluation's `created_at` when it is `queued` or `submitted`, and at `decided_at` (the time of the current decision, rewritten on each decision) when it is a `review` or `decline`. A fulfilment shipped after an approve, and before a later provider decline, is therefore not reported, while any fulfilment after a still-standing decline is. An overridden evaluation is not gate-holding, so the fulfilment that follows an override is legal.
* `fraud_override_audited` is a CHECK, not a query: `cm_fraud_eval_override_audit` makes `state = 'overridden'` impossible without a non-empty `override_actor`, a non-empty `override_reason` and `overridden_at`.

### 3.6 Privacy, minimization and erasure

* **Persisted:** provider case ID, decision, guarantee, score, reason codes from a closed vocabulary, revision, timestamps. **Never persisted:** email, phone, addresses, IP, device fingerprint payloads, BIN together with last 4, or raw provider responses.
* `cm__fraud_evaluations` therefore holds no direct PII. `cm__order_risk_assessments.facts` gets only reason descriptions from the closed vocabulary.
* Webhook receipts in `cm__provider_events` store a minimized envelope (case ID, decision, revision). The raw body is used for signature verification only and is discarded after normalization. `erased_for` is set to the order's customer subject so `redactCustomer` (`src/customer/privacy.ts:888–889`) scrubs any residue after processing.
* `redactCustomer` is extended to enqueue a provider-side deletion request (`cm__fraud_operations` `operation='erasure'`, included in `cm_fraud_op_kind` in §3.5) for each case linked to the customer's orders, **only if** the vendor documents a deletion API (V-S4, V-F4). Otherwise the obligation is recorded as an operator action in the erasure report. Dedupe identities (case ID, event ID) are kept as non-PII facts for the financial record lifetime.
* The same rules apply to Zonos: party addresses go to Zonos only. `cm__landed_cost_quotes.line_snapshot` holds item data (HS code, origin, value, weight) and no party data.

### 3.7 Gate handles, `HOLD_LIMIT` and reserved prefixes

Gate holds (`fraud:<provider>`, `landed_cost:<provider>`) share `cm__fulfillment_holds` with merchant and app holds, and the public hold API is Shopify-shaped. Revision 2 proposed limiting person-placed holds on a gated order to `HOLD_LIMIT − 2`. That would have changed a merchant's limit depending on gate state, and it did nothing to stop an app from placing or releasing a gate handle. It is replaced by this design, grounded in `src/fulfillment/holds.ts`:

* **Gate holds bypass `holdFulfillmentOrder`.** `ensureGateHolds` inserts gate holds directly (legacy ID from `allocateLegacyIds`, `held_by = 'archway:gate'`). It never calls `holdFulfillmentOrder` (`:55`), so the `HOLD_LIMIT` refusal at `:73–74` can never stop a gate hold, and no recursion into `syncFulfillmentOrders` occurs.
* **Gate holds do not count against `HOLD_LIMIT`.** `holdFulfillmentOrder`'s count at `:73–74` counts only live holds whose handle does not start with a reserved prefix. Merchants and apps keep exactly ten holds per fulfilment order, whatever the gates do. A fulfilment order can carry at most two extra gate holds, one fraud and one landed-cost, because a checkout freezes one `fraud_provider` and one landed-cost provider. The duplicate-handle check at `:75` is unchanged.
* **Reserved prefixes in `holdInput`.** `holdInput` (`:38–51`) refuses a `handle` that starts with `fraud:` or `landed_cost:`, compared case-insensitively after trimming (400, field `handle`, code `RESERVED`). No app or person can forge a gate hold, or pre-place a look-alike that `cm__fulfillment_holds_live_handle_ux` would make `ensureGateHolds` skip.
* **Gate holds cannot be released through the public API.** `releaseFulfillmentOrderHold` refuses the whole request (409 `GATE_HOLD_MANAGED`, nothing released) when its matching holds include a gate handle, whether the hold was named by `holdIds`, `handle` or `externalId`, or chosen as "the one hold there is" when none was named (`:111–117`). This applies to apps and staff alike. Gate holds end only through `releaseGateHolds`, called by the gate actions: a confirmed commit or a waive (§2.7), and an approve or an override (§3.3). Each of those records the satisfying state first. The `holdIds` cap in `releaseInput` (`:99`) therefore still bounds only holds a caller may release, which are at most `HOLD_LIMIT`, and stays unchanged.
* **Preflight.** Before P7A or P7B is enabled for a shop, a read-only query lists live holds whose handle already starts with a reserved prefix. They would predate the reservation. Enablement is refused for that shop until a person releases them under the old rules.
* **Shopify-compatibility departure.** Shopify lets any app use any handle, counts every hold toward the limit, and lets the placing app release its holds. Here two handle prefixes are reserved, gate holds sit outside the count, and gate holds are released only by gate actions. The P7A PR (landed-cost gate) and the P7B PR (fraud gate) each add a row for this departure to `docs/fulfillment-depth.md`, beside the existing `release-named` and `hold-whole` departures. This is a P7A/P7B checklist item (§5).

---

## 4. Proposed migration plan (numbers TBD, pending migration registrar allocation)

**No DDL will be written until (1) independent design review sign-off on this revision, and (2) the migration registrar allocates exact numbers (proposed `db/0850–0854`) after the concurrent platform migration block `db/0845–0849` lands.** If the allocated range is occupied or the base has moved past it, stop and replan (base ADR §5 rule). `node scripts/check-migration-order.ts <base-sha>` must pass.

Every file starts with `-- migrate: no-transaction`, sets `SET lock_timeout = '5s';` and ends with `RESET lock_timeout;`. Each existing-table `ADD CONSTRAINT` is `NOT VALID` and followed by `VALIDATE CONSTRAINT` in the **same file** (`scripts/check-migration-safety.ts:263–265`). There are no inline `CHECK` or `REFERENCES` in `ADD COLUMN` on existing tables (`:275`), and every index on an existing table is `CONCURRENTLY` (`:239`). Each block is guarded for restart with catalog definition checks (the `pg_temp.cm_needs_constraint` and db/0837 index-repair idioms). No frozen file is edited except the approved guard-only, guarded-`VALIDATE` `db/0841` replay revision (OD-1, §1.2.2), which ships in the TBD+0 PR with its revised hash and the three replay tests.

| Slot | Name (proposed) | Contents | Stop conditions |
|---|---|---|---|
| `db/0841` revision | (existing file, approved replay revision) | `pg_temp.cm_superseded` helper. For each of #7–#15: guarded ADD, `VALIDATE` moved into a `DO` block that `EXECUTE`s it only while `<name>_w2` is absent, and (for #7) a guarded post-check that still drops `cm__payment_transactions_check` unconditionally. Revised SHA-256 in `scripts/lib/migration-replay-revisions.ts` | Any of the three replay tests (§1.2.2) fails. Any byte changed beyond the guards and helper |
| TBD+0 | `payment_gateways_wave2_domain` | `cm_payment_account_provider_domain` then drop the system-named inline check. 13 parallel provider-neutral `cm_*_complete_w2` (validated first). `cm_payment_txn_provider_domain_w2` and the 8 `cm_required_*_w2` supersessions (provider-neutral `<> 'stripe'` / `NOT IN ('stripe','gift_card','manual')`). `base.cm__routed_money_timeline_rows` | Lock timeout. Any catalog definition mismatch |
| TBD+1 | `payment_gateways_wave2_sale_identity` | `cm__provider_sale_payment_once_w2`, `cm__provider_sale_session_once_w2` CONCURRENTLY with invalid-build repair | Invalid index after build. Duplicate preflight finds rows (none expected: no NMI or Authorize.Net rows exist before this file) |
| TBD+2 | `landed_cost_accounts_and_columns` | `cm__landed_cost_accounts`, `cm__landed_cost_quotes` (with `cm_landed_cost_quote_checkout_ux UNIQUE (org_id, id, checkout_id)`), `cm__landed_cost_operations` (with the terminal `waive` kind, its audit columns `waived_by`, `waive_reason`, `waive_refund_id`, `dap_disclosed_at`, `cm_landed_cost_op_waive_local`, `cm_landed_cost_op_waive_audit`, `cm_landed_cost_op_waive_once` and the waive append-only trigger) in the RLS block. Nullable or constant-default columns on `cm__shops`, `cm__checkouts`, `cm__orders`, `cm__refunds`, one ALTER per table in lock order | Lock timeout |
| TBD+3 | `landed_cost_constraints` | FK (including `cm_checkout_landed_cost_quote_fk` on `(org_id, landed_cost_quote_id, id)` → quotes `(org_id, id, checkout_id)`), pair, mode, nonnegativity, I-B1 partition CHECKs (checkout: `tax_minor` + `tax_mode`; order: `tax_minor` only), `cm_checkout_ddp_quoted` (NOT VALID + VALIDATE). Immutability triggers (checkout amounts and quote ID mutable while `open`) | VALIDATE failure means a writer bug: stop and investigate. Never use `NOT VALID` alone |
| TBD+4 | `fraud_provider_accounts_and_evaluations` | `cm__fraud_accounts`, `cm__fraud_evaluations` (with `hold_until_decision boolean NOT NULL`, the `overridden` state, `override_actor`, `override_reason`, `overridden_at`, `cm_fraud_eval_override_audit`, `cm_fraud_eval_order_ix` and the override immutability trigger), `cm__fraud_operations` in the RLS block. `fraud_provider` / `fraud_account_id` on `cm__shops` and `cm__checkouts` with FK and pair checks | Lock timeout |

`src/db/schema.ts` mirrors every column, constraint name and index in the same PR as its file (`docs/migrations.md` rule). `src/db/schema.test.ts` replay must stay green for each file.

---

## 5. Phased implementation and verification

Each phase is one or more PRs, gated independently. A phase starts only after the previous phase's gate and this record's approval.

| Phase | Scope | DDL | Gate evidence |
|---|---|---|---|
| **P6A** | PayPal Fastlane, in flight outside this revision. Not verified here | none | Its own record |
| **P6B** | NMI + Authorize.Net (§1) | `db/0841` replay revision (OD-1), TBD+0, TBD+1 | All §1.5 rows, including the three 0841 replay tests. Sandbox: sale, auth/capture, void, partial refund, Authorize.Net held-for-review (`responseCode = 4`) approve and decline, vault CIT and MIT, lost response then reconcile, webhook rotation, batch finance. Recorded sandbox webhook deliveries confirming V-N4 and V-A4. CSP report-only then enforced, zero violations, with `form-action 'none'` on both modules. **PCI DSS v4.0.1 SAQ A evidence:** the script-integrity eligibility record (closed script allowlist, no `unsafe-inline`/`unsafe-eval`/wildcards, hashed first-party assets, enforced CSP traces) for Collect.js inline fields and for AcceptUI, or the decision to ship Accept Hosted instead if AcceptUI fails strict CSP (§1.4.1). Base ADR §9 performance check: 1,000 operations, p95 regression ≤ 10 %, zero duplicates |
| **P7A** | `LandedCostPort` + Zonos DDP (§2) | TBD+2, TBD+3 | `FakeZonos` (quote expiry, unknown commit, cancel, drawback). I-B1 and I-B2 property tests in `src/money/property.test.ts` style. `scripts/check-invariants.sql` green across domestic, DDP, DAP and refused fixtures. Stripe and token-gateway totals match (`order_matches_stripe_or_is_flagged`). Refunds: cancel before fulfilment, partial return, `refund_after_drawback`, component caps like `shipping_minor` / `tax_minor`. DDP order edits refused. `landed_cost_partition` through `checkout_id`. Fulfilment gate (§2.7): a DDP order cannot ship before commit `confirmed`, including fulfilment orders created by a reroute or split. Refused and expired commits stay held until choice (a) or (b). Gate holds are placed before status is derived: a fulfilment order created by a reroute or split is `on_hold` when the sync transaction commits, never `open`. **Escape-path test (`src/landed-cost/p7a.test.ts`):** a failed commit, then choice (b) (landed-cost refund succeeded, DAP disclosure recorded, `waiveLandedCostGate`), then release. The `waive` row carries actor, reason, refund and `dap_disclosed_at`. `syncFulfillmentOrders` does not re-add `landed_cost:zonos`. The order ships exactly once, and a second sync, a second release attempt, a second waive (refused) and a late confirmed commit create no second fulfilment. A public release of `landed_cost:zonos` is refused with 409 `GATE_HOLD_MANAGED` while the gate is active, and a waive without a succeeded landed-cost refund is refused. Choice (a) re-commit releases and ships once too. Requote before payment follows the quote-then-checkout write order. A checkout cannot reference another checkout's quote (`cm_checkout_landed_cost_quote_fk`). A failed requote on a frozen DDP checkout refuses `confirm` under both `failMode` values. Reserved handles: `holdInput` refuses `landed_cost:` handles, gate holds are outside `HOLD_LIMIT` (ten merchant holds plus a gate hold coexist), and the `docs/fulfillment-depth.md` departure row is added |
| **P7B** | `FraudProviderPort` + Signifyd + NoFraud (§3) | TBD+4 | `FakeSignifyd`, `FakeNoFraud` (signed webhooks, out-of-order revisions, review then approve, decline with `hold_high_risk_orders` on and off, guarantee claim won and lost). Hold safety: an approve never clears a payment-mismatch hold. Risk precedence: a hold release that re-runs `assessOrder` never lowers a provider `HIGH`, and `review → approve` never lowers an `archway` `HIGH`. Later fulfilment orders (reroute, split, edit) get `fraud:<provider>`, and enter `on_hold` in the same sync, while an evaluation is gate-holding, and `processPaidOrder` never auto-fulfils then. `hold_until_decision`: a `false` snapshot places no hold and does not wait for `queued`/`review`, a `decline` gates it anyway, and changing the shop setting after creation changes nothing for that evaluation. **Override test (`src/fraud/p7b.test.ts`):** a declined order, and separately a late-declined order whose order hold was already resolved. The operator override records `overridden`, actor and reason, releases `fraud:<provider>`, the sync does not re-add it, and the order ships exactly once. A second sync, a second release attempt and a later provider decline create no second fulfilment and do not re-gate. An override with an empty actor or reason is refused by `cm_fraud_eval_override_audit`. A public release of `fraud:<provider>` is refused with 409 `GATE_HOLD_MANAGED`, and `holdInput` refuses `fraud:` handles. The `docs/fulfillment-depth.md` departure row is added. A decline after a resolved order hold writes no `holdReason`. An NMI order becomes ready on fraud approve (`riskReady`). Decline never cancels or refunds (`hold_only`). Pre-auth deadline and fail-open/closed. CSP only when enabled. Erasure leaves no PII |

### 5.1 Verification matrix

| Concern | Tests (new unless noted) | Phase |
|---|---|---|
| Wire contracts | `src/payments/fake-nmi.ts`, `fake-authorizenet.ts`, `src/landed-cost/fake-zonos.ts`, `src/fraud/fake-signifyd.ts`, `src/fraud/fake-nofraud.ts`. Stateful, enforcing real ordering and limits (AGENTS.md test-double rule) | P6B, P7A, P7B |
| Port behaviour | `src/payments/p6b-*.test.ts`, `src/landed-cost/p7a.test.ts`, `src/fraud/p7b.test.ts` | all |
| CSP | `src/checkout/csp.test.ts`, `checkout-page.test.ts` (existing, extended): per provider, mode and module snapshots, foreign-host stripping, exhaustive provider switch, nonce rules unchanged, `thanksCsp` unchanged | P6B, P7B |
| Asset integrity | `src/checkout/page-assets.test.ts`, `src/checkout/interactive-blocks.test.ts` (existing) | P6B, P7B |
| RLS | Every new table under forced RLS with unset, wrong and correct `app.org_id` for reads and writes. `scripts/lib/migrate-rls.test.ts` (existing) covers the activation path | all |
| Migration safety | `pnpm check:guardrails`, `node scripts/check-migration-order.ts <base>`, `src/db/schema.test.ts` replay, `scripts/lib/migrate.test.ts` (0841 revision) | all |
| Money | `src/money/ledger*.test.ts` unchanged and green. New I-B1/I-B2 properties. `scripts/check-money-arithmetic.ts` baseline not raised | P7A |
| Invariants | `scripts/check-invariants.sql` via `src/checkout/invariants.ts` and the pressure suite | all |
| Agent reads | `src/governance/agent-reads.test.ts` `CHECK_PINNED` entries for every new enum column | all |
| Routes and governance | `src/shop/routes.test.ts` (`/webhooks/payments/{nmi,authorizenet}/:orgId`, `/webhooks/fraud/:provider/:orgId`, `/webhooks/landed-cost/zonos/:orgId`). `src/governance/mq7a-registry.test.ts` for any governed setting writes. `src/events/manifest.test.ts`: no new topics (reuses `orders/risk_assessment_changed`) | all |
| Privacy | `src/customer/erasure-*.test.ts` (existing family, extended): fraud and landed-cost residues scrubbed. Dedupe identities survive | P7A, P7B |
| Secrets | `src/ops/log-secrets.test.ts`, `src/ops/env-check.test.ts`: the new env names are redacted and never logged | P6B, P7A, P7B |
| CI scope | `node --test .github/scripts/ci-scope.test.ts`: `BACKEND_EXEMPT_RULES` stays fail-closed for new `src/landed-cost/`, `src/fraud/` paths | all |
| Admin | `pnpm --filter @archway-ai/commerce-admin test` for any settings UI | all |

### 5.2 Rollback

* **P6B.** Set `accepting=false` on the new routes and stop new selection. Keep webhooks, replay, polling, refunds and finance servicing. `_w2` constraints stay (they are equal or stricter).
* **P7A.** Set `cm__shops.landed_cost_provider = NULL` so new checkouts are domestic or DAP. Existing DDP orders keep their frozen columns, their commit, cancel and drawback servicing, and their §2.7 gate holds until each commit is confirmed or resolved by choice (a) re-commit or (b) audited `waive` (or cancellation). A person releasing the handle directly is refused (§3.7), so the waive is the rollback exit for an order whose commit cannot complete.
* **P7B.** Set `fraud_provider = NULL`, so new checkouts create no evaluation. Keep submission, webhook, polling and claim servicing, so open evaluations can still be decided and approvals still release their holds. An order whose evaluation stays gate-holding is released only by the audited operator override (§3.3), one evaluation at a time, with the rollback recorded as `override_reason`. Because the override sets `state = 'overridden'` before `releaseGateHolds` runs, the sync does not re-add the hold and the order ships once. A direct release of the handle is refused (§3.7). Nothing is released automatically.

---

## 6. Vendor facts to verify before each adapter

None of these were confirmed in vendor sandboxes for this record. Rows marked **docs-confirmed** were checked early against the vendor's current official documentation. That settles the design choice the row governs, but it does **not** replace the trace. Every row, docs-confirmed or not, must be confirmed by a recorded sandbox trace, and the adapter's fake must encode the confirmed behaviour, before the adapter PR. Live rollout additionally needs a production-mode trace of each webhook signature.

| ID | Fact assumed | Changes design if false |
|---|---|---|
| V-N1 | NMI Direct Post `…/api/transact.php` and Query API `…/api/query.php` hosts, form encoding, synchronous `transactionid`, `response` 1/2/3 | Insert-final (§1.2.3) needs synchronous IDs |
| V-N2 | Collect.js script, frame and connect host(s). The same host for test and live. Inline iframe fields without parent inline styles | CSP rows. Sandbox separation by key only |
| V-N3 | No idempotency key. `dup_seconds` duplicate window. Query by `order_id` | Unknown-outcome reconciliation |
| V-N4 | **Docs-confirmed:** `Webhook-Signature: t=<nonce>,s=<hex>`. `t` is a per-delivery nonce, not a timestamp. `s = hex(HMAC-SHA256(signingKey, "${nonce}.${rawBody}"))`. Sandbox trace still required | Freshness window (§1.3.4): none, so dedupe and authenticated reread |
| V-N5 | Vault and stored-credential field names (`customer_vault`, `customer_vault_id`, `initiated_by`, `stored_credential_indicator`, `initial_transaction_id`, `billing_method`) | MIT compliance |
| V-A1 | JSON endpoints, BOM, strict key order, `refId` ≤ 20, `invoiceNumber` ≤ 20, `duplicateWindow`, refund needs settled `refTransId`. **`order.invoiceNumber` is present in `getUnsettledTransactionListRequest` and `getTransactionListRequest` results.** `responseCode = 4` statuses (`FDSPendingReview`, `FDSAuthorizedPendingReview`) and `net.authorize.payment.fraud.{held,approved,declined}` events | Reconciliation key (per-candidate detail fetch if `invoiceNumber` is absent), refund/void rules, held-for-review handling (§1.4.2) |
| V-A2 | AcceptUI script, frame and connect hosts per environment. Runs without `unsafe-inline` | Choice between AcceptUI and Accept Hosted fallback |
| V-A3 | CIM calls, `processingOptions`, `subsequentAuthInformation{originalNetworkTransId, originalAuthAmount, reason}` | MIT compliance |
| V-A4 | **Docs-confirmed:** `X-ANET-Signature: sha512=<HEX>` is HMAC-SHA512 over the raw body with the 128-hex-character Signature Key **hex-decoded** to 64 raw bytes (`Buffer.from(key, "hex")`, validated `/^[0-9a-fA-F]{128}$/`). Sandbox trace still required | Verifier (§1.4.5) |
| V-Z1 | **Docs-confirmed:** GraphQL endpoint `https://api.zonos.com/graphql`, `credentialToken` header, landed-cost calculation through `landedCostCalculate`. **Still open:** exact order-create, cancel and guarantee operation names and inputs, and sandbox separation. Sandbox trace required for all | Adapter surface |
| V-Z2 | Zonos webhook authentication | Whether webhooks are accepted (§2.5) |
| V-S1 | Signifyd v3 event endpoints, Basic auth, decision and guarantee vocabularies, claims endpoint | Adapter surface, mapping |
| V-S2 | **Docs-confirmed:** v3 header `X-SIGNIFYD-SEC-HMAC-SHA256`, Base64 HMAC-SHA256 of the raw body keyed by the team API key. Sandbox trace still required | Verifier (§3.4) |
| V-S3 | Device fingerprint script host and the full set of runtime hosts (including any third-party device-intelligence domains) | CSP row. Whether enablement is possible without wildcards |
| V-S4, V-F4 | Provider-side data deletion API | Erasure propagation (§3.6) |
| V-F1 | NoFraud hosts, `POST /api/v1/transactions` schema, decision vocabulary, status endpoint | Adapter surface, mapping |
| V-F2 | NoFraud webhook authentication | Verifier or poll-only |
| V-F3 | NoFraud device JS hosts | CSP row |

---

## 7. Resolved decisions (approved by the payments owner)

The payments owner approved OD-1 to OD-4 after the first independent design review. They are recorded here as decisions, not options. None of them authorizes DDL before the gates in §4.

* **OD-1 (P6B DDL).** Approved option (a): a guard-only, guarded-`VALIDATE` replay revision of `db/0841`, following the `db/0624` precedent in commit `8b551696`. Each of the nine blocks for #7–#15 skips its ADD, its `VALIDATE` (moved into a `DO` block that `EXECUTE`s it only while `<name>_w2` is absent) and, for #7, its post-check. The #7 legacy `cm__payment_transactions_check` drop stays unconditional. All three replay tests in `scripts/lib/migrate.test.ts` are required: fresh-database replay, upgrade then TBD+0 then revised-0841 replay, and replay over NMI rows (§1.2.2). Deferring providers #4 and #5 was rejected.
* **OD-2 (P7A DDL).** Approved: `cm__refunds.duty_minor`, `import_tax_minor` and `customs_fee_minor` mirror the `shipping_minor` / `tax_minor` component accounting. They are parts of `amount_minor`, each capped by the collected amount minus earlier refunds of that component (§2.3). The default `landedCost.refundPolicy` is `refund_on_return`, configurable per shop. Implementation re-reads `src/orders/refund-calc.ts` / `refund.ts` before P7A DDL to copy the relation exactly.
* **OD-3 (not blocking).** Approved: landed-cost ledger entries (`kind='sale'` with a widened `target`) are deferred to ledger step 2 and are not in this migration block.
* **OD-4 (P7B decline automation).** Approved: **hold only** for Wave 2. `fraud.declineAction = 'hold_only'` is the only value. Automatic cancel and refund is deferred to a separate governed-action design with registry entries and explicit approval rules. Today, ending an order hold as `refunded` requires the refund to have completed first (`src/orders/holds.ts:5–8`), and that stays true.

## 8. Resolved choices in this record

1. Widen the route domain once, at `cm__payment_accounts`. Supersede the 0841 conditional checks and the 0843 completeness checks with provider-neutral forms (`<> 'stripe'`, `NOT IN ('stripe','gift_card','manual')`) plus mandatory routes, so provider #6 widens only `cm_payment_account_provider_domain`.
2. NMI and Authorize.Net sales insert their final identity and never promote, so `cm__guard_sale_payment` stays untouched.
3. Hosted capture only: Collect.js inline iframes and the Accept.js hosted form. Plain Accept.js inputs are rejected.
4. One destination-tax engine per checkout (I-B1), enforced in SQL, types and invariants. DDP bypasses `TaxProviderPort`.
5. Landed cost lives on checkout, order and refund columns. The ledger projection waits for ledger step 2.
6. Fraud decisions reuse `cm__order_risk_assessments`, `risk_level`, `hold_high_risk_orders` and `high_risk_of_fraud` fulfilment holds. Automatic approval releases only its own fulfilment holds and never calls `resolveHold`.
7. `cm__orders.risk_level` is the maximum severity across the latest assessment row of each source. `assessOrder` deduplicates against its own `archway` rows only.
8. Gate holds (`fraud:<provider>`, `landed_cost:<provider>`) are inserted by `syncFulfillmentOrders` before fulfilment-order status is derived, so every fulfilment order created later is `on_hold` at once, and `processPaidOrder` never auto-fulfils an order with an active gate. Gate handle prefixes are reserved, sit outside `HOLD_LIMIT`, and are released only by gate actions that first record the satisfying state (confirmed commit, waive, approve, override).
9. A DDP order never ships before its landed-cost commit is `confirmed`. A failed commit is resolved only by an explicit requote-and-recommit at the shop's expense, by an audited terminal `waive` after a landed-cost refund and DAP disclosure, or by cancellation.
10. Fraud and landed-cost receipts share `cm__provider_events` with null routes and drain in a separate worker and lease.
11. Zero new npm dependencies. Native `fetch` and `node:crypto` only.
12. Fraud gating follows a snapshotted `hold_until_decision`: undecided and `review` evaluations hold only when it is `true`, a `decline` always holds, and only an audited terminal `overridden` state (actor and reason required) lets a person ship a declined order.
