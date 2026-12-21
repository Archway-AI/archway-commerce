# Multi-provider payments

**Proposed against 26f056ed5b73274a6027f819e830ab837f92c7e7.** Approve the contracts before implementing schema changes. Freeze one acquiring account per checkout, choose tax independently and give each subscription exactly one billing engine. A shop can change its next checkout without changing who can refund yesterday's order.

## 1. Context and invariants

Today `src/shop/payments.ts` builds Stripe, tax and finance clients together. A session can outlive a settings change. An invoice can arrive after a card update. A timeout can hide a successful charge. Consequently every remote write needs a durable owner, a recoverable operation identity and a way to recognize settlement independently of delivery order.

Land P1 (Stripe global wallets and local APMs, zero DDL), P2A (ports and storage), P2B (settlement, tax and client), P2C (merchant-initiated transactions or MIT), P3A (Braintree cards, Vault, PayPal and Venmo), then P3B (Adyen global and enterprise methods, settlement FX and network-token MIT). No split across acquirers, automatic failover, token export, forced contract migration or replacement of Shopify 2026-10 Admin and Storefront IDs, errors, money fields or topics. Gift cards remain combinable with one gateway.

* Preserve double-entry accounting and the rollout boundary in [money ledger](money-ledger-step1.md). Only `src/money/` computes, converts, rounds and allocates amounts. Extend `src/money/money.ts` beside `money`, `toStripeAmount` and `fromStripeAmount`. Validate currency exponent, exact representability and safe integer range at the wire. Use bigint minor units internally and decimal strings for JSON. Never net presentment against settlement currency.
* Require PostgreSQL 18 forced RLS for rollout. [Migrations](migrations.md) describes optional activation today. Verify policies on old and new tables under a non-bypass role before enabling a tenant. Bind `app.org_id` transaction-locally from trusted resolution, including workers. Refuse an absent or mismatched binding before reading. An empty rule report can mean invisible rows.
* Acquire customer → cart → checkout → counters → inventory → discount codes, skipping unused locks. Lock multiple orders with `lockOrdersMoney` in ID order before money children. Claim work in a short separate transaction. Never wait for network I/O under these locks. Recheck ownership, revision and expected state after I/O.
* Target PCI SAQ-A eligibility through hosted capture. Only provider-controlled fields or redirects receive PAN and CVC. Commerce forms, agent APIs, analytics, logs, traces and storage never receive them. Reject raw card input at the client contract, disable body logging and review page integrity and eligibility before enablement ([Stripe security](https://docs.stripe.com/security/guide), [Adyen script controls](https://docs.adyen.com/development-resources/pci-dss-compliance-guide/script-security/)). No automatic compliance claim.

## 2. Gateway, routing and settlement

Proposed TypeScript contracts below share a module scope. Each instance binds an immutable `Route`. Preserve `CallOptions` from `src/checkout/stripe.ts` on every network call.

```ts
type PaymentProviderId = "stripe" | "braintree" | "adyen"
type Route = Readonly<{orgId:string; paymentProvider:PaymentProviderId; accountId:string; merchantAccountId:string; live:boolean}>
type CallOptions = {timeoutMs:number; retries:0|1}
type Amount = {minor:bigint; currency:string}
type Write = {key:string}
type Capability = Readonly<{
  supportsHostedCheckout:boolean; supportsEmbeddedElements:boolean; supportsVaultMit:boolean
  supportsAsyncMethods:boolean; supportsManualCapture:boolean; supportsDisputeEvidence:boolean
  supportsPayoutSync:boolean; supportsPartialRefunds:boolean; supportedCurrencies:readonly string[]
}>
type Failure =
  | {kind:"decline"; code:"funds"|"authentication"|"expired"|"other"; final:boolean}
  | {kind:"retryable"; code:"timeout"|"rate"|"unavailable"; outcome:"unsent"|"unknown"}
  | {kind:"provider"; code:"configuration"|"unsupported"|"invalid"|"conflict"|"malformed"; unknown:boolean}
type Result<T> = Promise<{ok:true; value:T}|{ok:false; error:Failure}>
type State = "open"|"action"|"processing"|"authorized"|"paid"|"declined"|"expired"|"voided"
type Payment = {state:State; amount:Amount; sessionId:string|null; paymentId:string|null;
  chargeId:string|null; actionRef?:string; checkoutId:string}
type Vault = {customerId:string; methodId:string; mandateRef:string; networkTxId:string|null;
  schemeRef:string|null; consentId:string}
type Session = {id:string; clientRef:string; redirectUrl?:string}
type Purchase = Write & {checkoutId:string; amount:Amount; method:string; capture:"auto"|"manual";
  returnUrl:string; consentId?:string; snapshotId:string}
type Refund = {id:string; paymentId:string; amount:Amount; status:"pending"|"succeeded"|"failed"}
interface PaymentGatewayPort {
  readonly route:Route
  readonly capabilities:Capability
  minimum(currency:string, settlement:string):bigint|null
  createSession(p:Purchase,o:CallOptions):Result<Session>
  retrieveSessionStatus(id:string,o:CallOptions):Result<Payment>
  expireSession(p:Write & {sessionId:string},o:CallOptions):Result<Payment>
  confirm(p:Write & {sessionId:string; token:string},o:CallOptions):Result<Payment>
  retrievePayment(id:string,o:CallOptions):Result<Payment>
  findOperation(key:string,o:CallOptions):Result<Payment|Refund|null>
  capture(p:Write & {paymentId:string; amount:Amount},o:CallOptions):Result<Payment>
  void(p:Write & {paymentId:string},o:CallOptions):Result<Payment>
  refund(p:Write & {paymentId:string; amount:Amount},o:CallOptions):Result<Refund>
  vault(p:Write & {sessionId:string; consentId:string},o:CallOptions):Result<Vault>
  chargeMit(p:Write & {checkoutId:string; amount:Amount; vault:Vault; cycleId:string},o:CallOptions):Result<Payment>
  submitEvidence(p:Write & {disputeId:string; fileRefs:string[]},o:CallOptions):Result<void>
}
```

Filter by enabled account, method, country, currency, minimum, capture policy and recurring consent before reserving. Unsupported methods return `unsupported` before I/O. Use `src/checkout/minimum.ts` `stripeMinimumMinor` only for Stripe and pass the selected minimum to `giftShareFor`. A zero balance follows the free path. An unknown minimum requires explicit adapter approval. `snapshotId` resolves immutable lines, delivery, discounts, tax and totals. For a PSP without sessions create a Commerce session ID and persist its attempt mapping before issuing a scoped browser grant.

Require a positive finite integer deadline in milliseconds covering all attempts, cancel transport on expiry, disable SDK auto-retries, use zero for writes and at most one bounded retry for safe reads. Persist `(route,key,operation,request_digest,state,remote_id)` before sending. Transition prepared → sent → confirmed or refused, with sent → unknown on ambiguous failure. Store an opaque vault reference in the digest input, never raw client grants. Same key with different facts fails. Unknown writes block replacement, including after lease expiry. Reconcile by remote ID, reference, webhook or settlement report. Resend identical bytes only within a proven provider idempotency guarantee. Empty search results alone never authorize resend. Otherwise hold for manual resolution. Log internal correlation ID, provider, operation, latency and allowlisted error code only. Discard SDK messages, addresses, tokens and raw responses.

### Account selection and settings

Extend `paymentsFromSettings` and `paymentsFor` in `src/shop/payments.ts` with `registry(orgId:string): ReadonlyMap<string,PaymentGatewayPort>` keyed by internal merchant child UUID. Resolve defaults once inside `prepareCheckout` (`src/checkout/start.ts`), persist `payment_provider`, `provider_account_id` and `merchant_account_id` with the snapshot before `startCheckout` calls the PSP. Stripe cards plus Braintree PayPal means a method choice **before** creation. Absent choice uses the primary. An explicit unsupported choice fails. A different gateway requires confirmed closure and a new checkout. Never route from a browser-supplied account. Replace global Stripe session lookup in `src/shop/resolve.ts` for new status, consent and return URLs with a random, globally unique Commerce handle bound to the checkout and matched against the resolved shop. Preserve legacy session URLs only for Stripe. All orders, edits, exchanges, attempts, refunds, disputes, renewals and recovery follow their source route. No lookup through today's primary.

Keep one unretired credential connection per org, provider and mode. Its immutable `merchant_ref` identifies the provider principal. Under it, `cm__payment_merchant_accounts` stores one immutable child per external processing account. Map each enabled currency and region to exactly one child in shop settings. Resolve the child under the selected connection before checkout. Reject ambiguous or missing mappings. Braintree sends the child's external reference as `merchantAccountId`, Adyen as the regional `merchantAccount`. Stripe uses a single child with the same external reference as its connection. Freeze both UUIDs on `Route`. Derive `live` from the immutable parent. Subsequent calls use the saved child even after a mapping changes.

**Go live.** Insert the `live = true` connection with acceptance off and provision its children. Verify credentials, principal, mode, webhook keys and processing entitlements. In one transaction lock shop routing, enable live acceptance, switch primary and wallet selections to verified live routes, then set `retired_at = now()` and `accepting = false` on the test connection. Keep its credentials readable for historical sandbox billing, receipts, refunds and reconciliation. Retirement blocks new selection only. Rotate keys only for the same principal and mode. Keep previous verification keys through the retry window. Reuse the original row for the same external identity. Never delete referenced credentials. Suspend and alert on missing credentials.

Follow [settings groups](settings-two-groups.md). `src/shop/payments-admin.ts` `readPayments` and `/settings/payments` show merchant labels, availability, capture and test status. In `src/shop/settings.ts` and `src/shop/settings-registry.ts` register `payments.primary`, `payments.walletProvider`, `tax.provider` and platform sections at `payment-provider` (`/settings/archway/payment-provider`). Example `when: [{name:"payments.primary",is:["braintree"]},{name:"payments.walletProvider",is:["braintree"]}]` uses OR. Keep servicing accounts accessible through a separate account selector. Retain `stripe.*`. Add `braintree.{merchantId,merchantAccountId,publicKey,privateKey,environment}` and `adyen.{merchantAccount,clientKey,apiKey,hmacKey,environment,livePrefix}`. Restrict endpoints to adapter constants and validated prefixes. Store private, server and signing material through `src/shop/secrets.ts` `sealSecret`/`openSecret` in `base.cm__shop_secrets`. Preserve portable `$secretRef` references, rebind per destination org, reject unresolved references. `src/shop/settings-pages.ts` `readSettingsPage` exposes presence only. Invalidate scoped caches on rotation.

Require `ARCHWAY_ALLOW_LIVE_PAYMENTS === "1"` at configuration and dispatch for live calls. Only when absent may `ARCHWAY_ALLOW_LIVE_STRIPE === "1"` enable Stripe alone. Explicit denial wins. Reject mixed mode within a checkout or route, including its credentials and remote objects. Reject unknown environments. Retired test and active live rows can coexist in one org. Continue authenticated receipt storage when dispatch is suspended.

### Finance

Generalize `src/finance/port.ts` and `src/finance/sync.ts` (`syncFinance`, `upsertPayout`, `linkOrders`, `ensureFresh`) per [finance](finance.md).

```ts
type Page<T> = {rows:T[]; next:string|null}
type Cursor = {since:string; cursor:string|null}
type Payout = {id:string; created:string; amount:Amount; state:string; kind:"payout"|"batch"}
type Movement = {id:string; payoutId:string|null; paymentId:string|null; type:string; created:string;
  presentment:Amount|null; gross:Amount; fee:Amount; net:Amount; fx:string|null}
interface FinancePort {
  getBalance(o:CallOptions):Result<Amount[]|null>
  listPayouts(p:Cursor,o:CallOptions):Result<Page<Payout>>
  listBalanceTransactions(p:Cursor & {payoutId?:string},o:CallOptions):Result<Page<Movement>>
}
```

Lease and checkpoint per route and feed. Overlap the previous completed reporting day, upsert by stable source ID and advance cursor only with committed rows. Preserve last good cache with stale time on failure. Stripe keeps balance and payout pagination. [Braintree summaries](https://developer.paypal.com/braintree/docs/guides/reports/settlement-batch-summaries/node/) group by settlement date, account, currency and grouping dimensions. Store batch totals separately from bank payouts. Missing itemization or balance is unavailable, never zero. [Adyen Settlement details](https://docs.adyen.com/reporting/settlement-reconciliation/transaction-level/settlement-details-report/) use account, batch, journal type, PSP and modification references plus source line identity. Stage by report checksum, reject ambiguous replacements, reconcile per settlement currency before promotion. Prefer Balance Platform transaction IDs where enabled and select one feed per account to prevent overlap. Retain source FX and fee signs. Link only by scoped payment or charge. Unmatched movements stay open for reconciliation.

## 3. Tax belongs to the sale

Remove tax operations from the gateway contract. Reuse `TaxQuoteInput` and `TaxQuote` from `src/tax/quote.ts`, registration types from `src/tax/registrations.ts` and the status projection from `src/tax/status.ts`.

```ts
type TaxProviderId = "none"|"stripe_tax"|"avalara"|"taxjar"|"anrok"|"built_in_rates"
type TaxReceipt = {transactionId:string|null; taxMinor:bigint}
type Credit = {lineId:string; netMinor:bigint; ownTaxMinor:bigint; taxMinor:bigint}
interface TaxProviderPort {
  readonly id:TaxProviderId
  calculateTax(p:TaxQuoteInput & Write,o:CallOptions):Result<TaxQuote & {expiresAt:string|null}>
  commitSaleTax(p:Write & {orderId:string; calculationId:string|null; snapshotId:string},
    o:CallOptions):Result<TaxReceipt>
  reverseTax(p:Write & {transactionId:string; refundId:string; currency:string; lines:Credit[]},
    o:CallOptions):Result<TaxReceipt>
  getTaxStatus(o:CallOptions):Result<{state:"off"|"ready"|"blocked"; reasonCode:string|null}>
  manageRegistrations?(p:Write & ({op:"add"; input:AddRegistrationInput}|
    {op:"expire"; id:string}|{op:"list"; filter:RegistrationStatusFilter}),
    o:CallOptions):Result<TaxRegistrationRecord[]>
}
```

Bind the provider, tax account and rules version at quote. `none` explicitly returns zero, null IDs and off. Exempt or empty quotes skip remote booking. `stripe_tax` wraps `quoteTax`, `stripeTaxStatus` and `stripeTaxRegistrations` with separately resolved credentials. Keep Stripe-managed automatic tax for existing sessions and invoices, importing their receipt once. Do not also commit it through the API. For Braintree or Adyen use explicit quotes with any approved engine. Avalara, TaxJar and Anrok must each map immutable line and shipping references, address, tax date, exemption, inclusive pricing, currency and adjustments, support duplicate-safe receipt lookup and partial credits, and pass the same fixtures before selection. A provider without quote IDs gets a local snapshot ID. Future `built_in_rates` pins jurisdiction, effective rate table and rounding version and records local receipts. None of these four needs a Stripe client. Hide unsupported registration writes.

`quoted → committed → partially reversed → reversed`. Requote any changed or expired snapshot before confirmation and require renewed buyer acceptance of changed totals. Block on missing address, unconfigured engine, stale quote or unmatched totals. After payment, enqueue a durable operation keyed by sale or edit allocation. Commit after settlement, then reverse each succeeded refund leg against its original transaction, even after settings changes. Unknown outcomes remain due, retry by the same key and alert on refusal. Never unwind a paid order on tax timeout. Generalize `recordSaleTax`, `recordOrderSaleTax`, `reverseRefundTax` and `sweepStripeTax` in `src/checkout/tax-sale.ts`. Preserve `src/tax/order-tax.ts` `assertRecalculable`, `quoteOrderTax` and `src/tax/historical-line-tax.ts` `recoverHistoricalLineTaxes`. Missing historical splits enter review, never today's rates.

### Ledger compatibility

At this revision the ledger is a step-one model. Production settlement still writes the existing order and payment records. Keep shadow comparisons separate until the entry conditions in [money ledger](money-ledger-step1.md) pass. Only `src/money/append.ts` may append, with `lockOrderMoney` taking FOR NO KEY UPDATE first. References below to ledger effects are conditional on that cutover.

The original `db/0723` ledger definition generates stored `book` from `kind`. `src/money/ledger.ts` `bookOf` and SQL both assign value, cash, reservation and the residual `stripe_tax` book. Its `position_delta` is zero. `shop_run` also recognizes this kind. Adding a fifth kind or rewriting the generation expression risks silently changing historical reports. Keep all three expressions, group checks, `cm_ome_stripe_tax_bucket` and physical `kind = book = 'stripe_tax'` for **all recorded tax**. Project `book = 'tax'` only in a new read model. Preserve `tax_owner='stripe_kept'` exclusively for Stripe-retained tax and `engine` for explicit engines. Use a local receipt UUID as `tax_txn` for new engines, scoped to the original account. Preserve existing transaction keys, `tax_ref` and `cm__money_flags` rule names. Zero included tax on recording entries. Never count this book as cash.

Widen `tender` to include `braintree` and `adyen` alongside `stripe`, `gift_card` and `manual`. Use a stable internal payment UUID as `tender_ref` on new PSPs to satisfy the restricted alphabet and avoid cross-provider collisions. Keep `stripe_refundable` as the physical nullable rail-refund flag and expose it as `provider_refundable` in the projection. Write explicit false for session-only or unrefundable payments, true only with usable identity. Retain legacy null handling, gift and manual behavior. Replace literal Stripe branches in `plan`, `derive` and outside refund, dispute, reservation and booking paths with an exhaustive gateway predicate. Copy original tender and flag on reversal per `MIRROR`. In `src/money/ledger.ts:482–487` keep omitted tender equivalent to Stripe and retain its refundable default. Preserve `replay_key = pay:${tender}:${ref}` after that fallback. Hash the original legacy command without injecting new fields or materializing defaults. Assert byte-identical hashes and replay keys on old fixtures. Apply the gateway refundability guard at line 566 and use the original tender for allocated and excess refunds at 654 and 657 and dispute reserves at 710. Keep `non_stripe_refundable_payment`, `not_stripe_refundable` and `stripe_tax_due` unchanged.

Keep `allocate`, line shares, gross reservations, bucket limits, rounding remainder and `ownTaxMinor` versus engine `taxMinor` in `src/money/`. Compare append/replay, per-tender room, P2, P7 flags and P9 inclusive values against `base.cm_money_rule_rows` and existing views. A mismatch stops rollout. Never update historical ledger entries.

## 4. One engine per subscription

```ts
type BillingEngine = "stripe_billing"|"archway_mit"
type Cycle = {orgId:string; contractId:string; cycleIndex:number; revision:number}
type ClaimState = "ready"|"claimed"|"sent"|"unknown"|"challenged"|"retry_due"|"paid"|"failed"|"skipped"
type Claim = Cycle & {state:ClaimState; key:string; attempt:number; leaseUntil:string|null;
  fence:number; snapshotId:string; nextAttemptAt:string|null}
```

All existing contracts and Stripe-hosted subscriptions stay `stripe_billing`. Keep `src/subscriptions/contract-create.ts` `syncCheckoutContract`, `src/subscriptions/webhooks.ts` `prepareSubscriptionEvent`, `applyInvoicePaid` and `createRecurringOrder` behind that discriminator. Only Stripe invoices drive those renewals. Card recovery for `stripe_billing` happens only inside Stripe. No `chargeMit` claim may reference a `stripe_billing` contract. Require an immutable `archway_mit` engine for MIT claims at insert and dispatch, including manual retries. Preserve Stripe invoice claims as a separate operation. Preserve `src/subscriptions/contracts.ts` `syncContract`, Stripe restore, orphan cleanup and invoice retries. New Braintree Vault and Adyen Recurring contracts use `archway_mit`. Future Stripe MIT requires explicit enrollment with no Stripe subscription. Never switch engines on update. Reject cross-engine invoice events.

**Customer-initiated transaction (CIT).** Show cadence, trial, amount or calculation, cancellation and off-session terms. Record versioned consent, time, scope and revocation. Use hosted verification and required 3DS/SCA even for a zero-value setup when required. Bind `stored_credential` to the authenticated customer, merchant, scheme and initial reference. Store opaque method, mandate and network references only after authoritative verification. `src/subscriptions/payment-methods.ts` `ensureSavedCard` and `applyPaymentMethodEvent` must enforce ownership, event freshness and revocation. Keep token access server-side and protect reusable references at rest. A missing required reference or expired consent blocks activation. Never assume an exemption.

* [Braintree sale](https://developer.paypal.com/braintree/docs/reference/request/transaction/sale/node/) uses `paymentMethodToken` and `transactionSource: "recurring"` for eligible subsequent charges. Retain `networkTransactionId` when returned. Let the vault supply scheme linkage where supported. Before P3A enables writes, verify the first CIT against Braintree documentation and sandbox traces for each processor. Confirm when `transactionSource` is `recurring_first`, `unscheduled` or omitted for vault setup. Block unverified flows.
* [Adyen token payments](https://docs.adyen.com/online-payments/tokenization/make-token-payments) bind `shopperReference` to `storedPaymentMethodId` (legacy `recurringDetailReference`), retain `networkTxReference` when provided and send `ContAuth` with `recurringProcessingModel: "Subscription"`. Prefer provider-managed network token lifecycle. Never store the underlying network card number.

**Scheduler.** Both scheduled and governed billing use `src/subscriptions/cycle-charges.ts` `billCycle` and `insertClaim` with engine dispatch in `src/subscriptions/executors.ts` `subscriptionExecutors`.

1. Scan due active MIT contracts per org with `FOR UPDATE SKIP LOCKED`. Recheck revision, date, skip, consent and inventory. Use a fixed cycle index independent of delivery date. Claim the unique `(org_id,contract_id,cycle_index)`, snapshot price, address, delivery, discounts and tax, and commit. Root key is a digest of that tuple. Contenders read the existing claim. Missing quote or stock leaves it unsent.
2. `ready → claimed → sent` by compare-and-set on a 60-second lease and increasing fence. Persist attempt zero and `pay_sent_at` before dispatch. An expired unsent lease is reclaimable. An expired sent lease becomes `unknown`, even on crash before socket write. Only the current fence may dispatch once. Never transfer permission to send an unresolved attempt.
3. On success lock the claim, insert one `cm__subscription_billing_attempts` success, one recurring checkout and order, one sale and outbox group, advance date and mark paid in one transaction. A webhook racing the response observes the same result. Unknown or processing stays blocked until verified. Braintree duplicate detection and merchant order IDs alone cannot guarantee idempotency. Prefer a missed cycle to a second debit.
4. A proven final soft decline records failure and schedules retries at days 1, 3 and 7 from due time. Only after definitive non-charge insert attempt `n` in `cm__subscription_cycle_charge_attempts` with key digest of root and n. Keep amount and root fixed. No concurrent attempts. Hard decline or exhaustion fails the contract. Authentication required records `challenged`, suspends automatic retries and issues a single-use, customer-bound 15-minute recovery link. Resume the original action or verify a replacement CIT and close the previous attempt definitively before retry. Never replay a consumed token.
5. Keep billing attempt outcomes `success|failure|challenged` separate from claim state. Namespace event IDs per provider, cycle, attempt and outcome, emit `subscription_billing_attempts/{success,failure,challenged}` once per transition and `subscription_contracts/{create,update,pause,activate,cancel,fail}` through `queueContractEvent` and `queueContractTransition`. Extend contract dispatch for `subscription_contracts/expire` and emit `subscription_billing_cycles/skip` and `subscription_billing_cycles/unskip` on committed cycle transitions (registered in `src/events/shopify/topics.ts`). Duplicate events never advance the cycle twice.

**Unknown Braintree MIT outcomes.** Queue the fenced claim for reconciliation immediately. Search transactions every five minutes by merchant and order reference, checking amount, currency, customer and time against the attempt. Page payments operations after 15 minutes or immediately on conflicting matches. Require acknowledgement within 30 minutes of detection and escalate unresolved cases to the processor within one hour. Record evidence and operator identity. Settle a verified success through the normal claim transaction. An empty search proves nothing. Only a documented definitive non-charge can unlock a governed retry under the original cycle lock and a new attempt key. Keep ambiguous claims blocked across shifts.

**Lifecycle.** Lock contract and check version on pause, resume, cancel, skip, unskip, `next_billing_date` and `src/subscriptions/drafts.ts` `commitDraft`. Serialize against claims. Pause stops future claims, resume restores the next unconsumed date, skip records and advances one cycle, unskip restores only an uncharged date. Refuse conflicting edits while sent or unresolved. Cancellation prevents new charges while reconciliation finishes. Apply line, quantity, shipping and discount changes atomically to the next unclaimed snapshot, decrement limited discounts once per paid cycle. MIT draft commit is local. Preserve [subscription rules](subscriptions.md) and `src/subscriptions/checkout.ts` `trialDaysOf`, `trialShippingWaived` and `recurringShippingPlan`. Bill mixed signup payable lines only, no payment or attempt for free signup, first due at trial end, preserve waived shipping and route renewal delivery before settlement.

## 5. Expand and contract

Inventory from `src/db/schema.ts` and the underlying migration constraints. Names are in `base`. U means unique with `org_id` first unless marked global. ! means currently required. R adds nullable `payment_provider text`, `provider_account_id uuid` and `merchant_account_id uuid`, except where existing `provider` serves as the discriminator. G means unique on org, provider, connection, merchant child and the named remote identity, filtered to non-null identities. Use text for remote identifiers, bigint for minor units, timestamptz for instants. Preserve every old index during expansion.

| Table | Existing coupling and enforcement | Addition or compatibility rule |
|---|---|---|
| `cm__shops` | `stripe_account_id` global unique, `legacy_stripe_webhook` ! false, `cm__shops_one_legacy_webhook` unique where true, `tax_mode` ! none or stripe_tax | Connection-only default and optional wallet connection with parent FKs, child mappings per §2, `tax_provider` and tax account. Legacy webhook switch remains Stripe only |
| `cm__checkouts` | `stripe_session_id` global unique, same `tax_mode`, `tax_calculation_id`, `tax_transaction_id`, `mode` payment/subscription/recurring | R, globally unique opaque `checkout_handle`, G `provider_session_id`, `provider_payment_id`, tax provider, account, quote snapshot and billing engine. Preserve mode |
| `cm__orders` | `stripe_amount_total_minor` ! nonnegative, `stripe_checkout_session_id` ! U, `stripe_payment_intent_id` U, `stripe_charge_id` (`cm__orders_charge_ix`), `stripe_invoice_id` (`cm__orders_invoice_ux` U where present) | R, `provider_amount_total_minor`, separate G `provider_session_id`, `provider_payment_id` and `provider_invoice_id`, indexed `provider_charge_id`, unique org + MIT claim ID. Carry tax identity. Preserve manual zero and manual session marker |
| `cm__payment_transactions` | `provider` ! defaults stripe, also gift_card/manual. `stripe_object_id` ! with `provider_event_id` U as pair, `cm__payment_transactions_object_ix` by object and created time. `provider_currency`, `provider_payment_id`, `stripe_session_id` and two sale indexes below | Extend provider check, keep gift card FK and manual success branches. R via provider, `provider_object_id` with scoped event/object uniqueness and history index, `provider_session_id` and `provider_charge_id`. Retain append-only guards |
| `cm__refunds` | `stripe_refund_id` U, `payment_intent` overrides order for edits, `tax_reversal_id`, `tax_correction_id`, `tax_reversal_legs`, pending/succeeded/failed | R, G `provider_refund_id`, `provider_payment_id`, original tax receipt per leg. Preserve gift transaction FK |
| `cm__disputes` | `stripe_dispute_id` ! U, `stripe_charge_id`, `payment_intent`, chargeback/inquiry, won/lost/closed, generated identity `legacy_id` U | R, G `provider_dispute_id`, `provider_charge_id`, `provider_payment_id`, raw status code alongside normalized state. Preserve GIDs |
| `cm__provider_events` | PK `(org_id,provider,event_id)`, text provider, type, payload, received_at, processed_at, last_error, erased_for | Keep PK and provider. Add R via provider, typed lookup fields below, envelope version, `attempt_count`, `next_attempt_at`, lease and terminal disposition. Index due unprocessed rows |
| `cm__subscription_contracts` | `stripe_subscription_id` ! U, `stripe_customer_id`, `stripe_payment_method_id`, `stripe_payment_method_synced_at` | R, `billing_engine text NOT NULL DEFAULT 'stripe_billing'` (instant constant default on PG 18), G `provider_subscription_id` only where externally billed, `provider_customer_id`, `provider_payment_method_id`, `provider_payment_method_synced_at`, method FK, revision and cycle index |
| `cm__subscription_drafts` | `stripe_restore_due_at` and staged commit recovery | R, engine, `provider_restore_due_at` and expected revision. MIT has no remote restore |
| `cm__subscription_discounts` | `stripe_coupon_id` required when active, `stripe_detached_at`, `cm__subscription_discounts_one_active` U contract where active | Engine, `provider_coupon_id` and `provider_detached_at`. Permit local active allocation only for MIT. Keep one active |
| `cm__subscription_cycle_charges` | `stripe_invoice_id` U with contract, U contract + cycle_index, idempotency_key, pay_sent_at, pay_unanswered_at | R, engine, scoped contract + `provider_invoice_id` unique, `provider_payment_id`, claim state, fence, lease, revision, snapshot, attempt and next retry. Reuse child attempts unique by claim + attempt_number and claim + idempotency_key |
| `cm__subscription_billing_attempts` | `stripe_invoice_id` !, U event_id, `cm__billing_attempts_renewal_invoice` on org/order/invoice where success | R, engine, `provider_invoice_id`, `provider_payment_id`, claim FK, attempt number. Parallel success lookup, U claim where success and claim present |
| `cm__customer_payment_methods` | `stripe_payment_method_id` ! U, `stripe_customer_id` !, required brand/last4/exp_month/exp_year, revoked_reason MANUALLY_REVOKED | R, G `provider_payment_method_id`, `provider_customer_id`, `provider_mandate_ref`, `network_tx_id`, `scheme_ref`, `stored_credential` consent FK and eligibility state. Keep card summary constraints. Disable non-card MIT until a typed wallet projection exists |
| `cm__return_settlements` | `stripe_payment_intent_id` and `stripe_checkout_session_id` U where present via `cm__return_settlements_pi_ux` and `cm__return_settlements_session_ux` | R, separate G `provider_payment_id` and `provider_session_id`. Preserve `cm__return_settlements_gov_ux` |
| `cm__finance_state` | One Stripe lease and balance cache per org (`db/0716_finance.sql:66–76`) | Seed `cm__provider_finance_state` by route and feed before handoff |
| `cm__payouts` | PK org + `stripe_payout_id` (po_ prefix), `stripe_created_at` !, `cm__payouts_created_ix`, generated `legacy_id` U | Parallel `cm__provider_payouts` with R, G `provider_payout_id`, `provider_created_at`, kind, status and amount |
| `cm__balance_transactions` | PK org + `stripe_balance_transaction_id` (txn_ prefix), `stripe_type` !, `stripe_created_at` !, `stripe_payout_id` FK with org, `cm__balance_transactions_created_ix` and `cm__balance_transactions_payout_ix`, generated `legacy_id` U | Parallel `cm__provider_balance_transactions` with R, G `provider_balance_txn_id`, `provider_type`, `provider_created_at`, scoped `provider_payout_id` FK and Movement fields. Map `charge_id/payment_intent_id/refund_id/dispute_id` to scoped equivalents |
| `cm__order_money_entries` | `tender`, `tender_ref`, `stripe_refundable`, `tax_owner`, `tax_txn`, `tax_ref` and generated `book`, `position_delta`, `shop_run` | Section 3 projection, expanded tender check only. Preserve `cm_ome_tender` and command replay |
| `cm__outbox` | This checkout has no `cm__webhook_outbox`. `cm__outbox_refund_notice_ux` U payload ->> stripeRefundId where topic refunds/create and key present | Keep old Stripe key, reuse existing `cm__outbox_refund_once_ux` (`db/0715:15`) U payload ->> refundId for the same topic where present. One local refund ID per logical notice, even with multiple legs |
| `cm__agent_payment_attempts` | `provider_key` !, `provider_payment_id`, `charge_id`, `cm__agent_payment_attempts_checkout_uq` U checkout and `cm__agent_payment_attempts_open_ix` pending/unknown/succeeded | R, `provider_charge_id`, preserve provider key and settlement_context erasure |
| `cm__reconcile_findings` | `stripe_minor`, `stripe_status`, `payment_intent`, `cm__reconcile_findings_open_ux` U identity where resolved_at null | R, `provider_minor`, `provider_status`, `provider_payment_id`. Scope new identity by account and digest, preserve historical identity. Map legacy kind codes order_without_stripe_payment, refund_not_at_stripe, dispute_not_at_stripe, tax_sale_missing_at_stripe and tax_reversal_missing_at_stripe to neutral labels |
| `cm__payment_attempts`, `cm__refund_plans`, `cm__draft_orders` | Respectively `stripe_payment_intent_id` ! with U event_id, `stripe_minor` ! nonnegative, `stripe_checkout_session_id` | R and respectively `provider_payment_id`, `provider_minor`, G `provider_session_id`. Preserve old plan result JSON |

### Runtime dependencies

* `base.cm__order_money_entries` (`db/0723_order_money_ledger.sql:9,49,94–95`) has an inline domain check named by PostgreSQL as `cm__order_money_entries_tender_check`. Confirm its definition, validate the wider named replacement, then remove only the old domain check. `cm_ome_tender` requires a tender on certain kinds. Keep it, `cm_ome_stripe_tax_bucket`, generated expressions and §3 flag names.
* `base.cm__provider_money_timeline_rows` in `db/0842` marks placement for `src/orders/edit-balance.ts`. The frozen `db/0732` retains `base.cm__money_timeline_rows` so replay cannot overwrite the provider function. The provider predicate covers `provider IN ('stripe', 'braintree', 'adyen')` with matching order route and original object, payment or session identity. Preserve legacy Stripe matches including invoice markers, gift and Shopify branches. Match MIT placement by original claim. Test that edits exclude placement exactly once and still count later payments.
* `base.cm_preorg_checkout_session_orgs` (`db/0749_rls_lookups.sql:169–178`, `src/db/preorg.ts:55`) stays for Stripe URLs. Add `base.cm_preorg_checkout_handle_orgs(text, uuid)` for `checkout_handle` with the same STABLE SECURITY DEFINER, fixed `pg_catalog, pg_temp` search path, qualified names, `cm_require_all_rows`, optional org and `cm_bound_org()` filters and LIMIT 2. Require exactly one shop match. Mirror existing EXECUTE restrictions in `db/activation/grant_app_role.sql`, `db/activation/revoke_public_lookups.sql` and `db/activation/rollback_tenant_rls.sql`. Update `docs/migrations.md:44` from thirteen to fourteen lookups.
* Preserve the stored Stripe `cm__provider_events.payload` shape and type predicates for old and new events. Keep `data.object.payment_intent` for early refunds and charge lookup (`db/0002`, `db/0014`), that path and `data.object.payment_method_details.card.fingerprint` for risk (`db/0287:69–70`), and `data.object.id` and payment intent for refunds (`db/0730`). Store envelope metadata separately. Braintree and Adyen populate applicable typed text columns `provider_payment_id`, `provider_charge_id`, `provider_refund_id` and `provider_dispute_id`. Index each non-null value by route. Add no provider-specific JSON indexes.
* `cm__sale_payment_immutable` (`db/0624_stripe_sale_identity.sql:55–58`) has no provider filter. Its session-to-`pi_` restriction blocks other providers. Branch on immutable provider. Keep Stripe's exact old session equality and `starts_with` guard. For Braintree and Adyen allow one promotion on a succeeded sale from NULL or its session ID to a distinct, verified, non-null authoritative payment ID on that route. Reject further changes. Mirror `cm__payment_session_immutable` for `provider_session_id`. Extend `cm__payment_transactions_immutable` (`db/0004_money_r2.sql:35`) without losing any current columns. Protect `provider`, `provider_account_id`, `merchant_account_id`, `provider_object_id`, `provider_session_id` and `provider_charge_id`. Record late charge associations separately.

### Finance handoff

Keep `cm__finance_state.sync_lease_until` as the sole lease during mirroring. Before switching either readers or writers, pause scheduled and on-demand claims, drain workers, confirm lease release or expiry and lock the legacy row. Recopy final payouts and movements, `available`, `pending`, `synced_at`, `attempted_at`, sanitized `last_error` and `updated_at` under the verified Stripe route. The base has no persisted page cursor. Seed each feed with null page cursor and its actual watermark (`src/finance/sync.ts:177–191`). Use newest payout creation minus `PAYOUT_OVERLAP_MS` and last successful sync minus one hour for recent transactions. Preserve initial windows for missing history and per-payout `transactions_synced_at` for unfinished detail work. Compare balances, counts and due rows. On mismatch retain legacy ownership. On parity commit the route's ownership switch with clear new leases, fence legacy claims, then enable provider readers and workers. Resume with overlap and idempotent upserts. Reverse only after the same drain and checkpoint comparison.

Keep payout and transaction status domains in the legacy cache. Copy existing legacy IDs to the new tables and allocate new IDs from the respective original identity sequences to avoid GID collisions. One row per source in the new read model. Mirror Stripe writes and never union duplicates. Separate batch summaries from actual payouts in the API.

### Reserved sequence

Only `db/0835–0843` is reserved. The following SQL fragments are design sketches. No schema change is authorized by this record.

| Slot | Change and stopping condition |
|---|---|
| `db/0835` | `-- migrate: no-transaction`. Create connections, merchant children, tax accounts and operations. Add nullable shop, checkout, order, draft order, payment transaction, payment attempt, refund, refund plan, dispute, return, agent, reconcile and event fields including typed event IDs. Stop on lock timeout |
| `db/0836` | Expand subscriptions and vault. Give contracts, cycle charges and billing attempts the same constant engine default. Create consents, snapshots, parallel payouts, movements and `cm__provider_finance_state`. Check conditional RLS on all new tables |
| `db/0837` | Preflight duplicates. Build concurrent unique indexes for checkout handles, remote identities, event/object pairs, refunds, sales and `cm__subscription_contracts (org_id, id, billing_engine)`. Reuse existing outbox indexes |
| `db/0838` | Concurrent indexes for all four typed event references, replay, cycle success, renewal, due claims, charges, object history, payouts and movements. Verify predicates and validity |
| `db/0839` | Add and immediately validate route FKs and pair checks on initially null tuples, both child engine FKs, provider, amount, engine, coupon, tender, card and conditional identity checks. Retain narrower checks. Freeze routes on first binding |
| `db/0840` | Install `cm_preorg_checkout_handle_orgs` and align activation grants, revocation, rollback and lookup count. Test bound and unbound resolution. Start dual writes and online copy before cutover |
| `db/0841` | After reader upgrade, transaction writer drain and identity backfill, replace `cm__sale_payment_immutable`, add session protection and extend `cm__payment_transactions_immutable`. Drop superseded provider, coupon and `cm__order_money_entries_tender_check` checks only after replacement validation. Relax legacy NOT NULL under validated conditional checks including orders. No column drops |
| `db/0842` | Install `base.cm__provider_money_timeline_rows` for placement detection and security-invoker ledger and finance projections with scoped grants. Require parity and the finance handoff above before switching reads |
| `db/0843` | Only after dual writes, all old writers drained, backfill and zero gaps, add **and validate** final completeness checks in this one file. Block release on any mismatch |

Use `-- migrate: no-transaction` for the sequence. Bracket each file with `SET lock_timeout = '5s';` and `RESET lock_timeout;`. In `0835` and `0836` group column additions into one autocommitted ALTER per existing table in application order (customers → carts → checkouts → orders → money children, skipping untouched tables). Release each lock before taking the next. Never wrap hot tables in one transaction. Use catalog guards for restart, verifying definitions and skipping completed steps as in `db/0799_cart_order_metafields.sql`. The sketches show first application. In `0839` and `0843` each existing-table CHECK or FK gets its own ADD NOT VALID and separate VALIDATE in the same file. `scripts/check-migration-safety.ts:220–265` matches table and constraint within one input. A later file cannot satisfy that check.

All proposed migrations must be unique and above the actual PR base. If the range is occupied or the base has advanced past it, stop for replanning.

```sql
-- migrate: no-transaction
SET lock_timeout = '5s';
CREATE TABLE base.cm__payment_accounts (
  org_id uuid NOT NULL REFERENCES base.cm__shops(org_id), id uuid NOT NULL,
  payment_provider text NOT NULL, merchant_ref text NOT NULL, live boolean NOT NULL,
  accepting boolean NOT NULL DEFAULT false, retired_at timestamptz,
  CHECK (retired_at IS NULL OR NOT accepting),
  PRIMARY KEY (org_id,id), UNIQUE (org_id,payment_provider,id),
  UNIQUE (payment_provider,live,merchant_ref)
);
CREATE UNIQUE INDEX cm_payment_active_connection
 ON base.cm__payment_accounts (org_id, payment_provider, live) WHERE retired_at IS NULL;
CREATE TABLE base.cm__payment_merchant_accounts (
  org_id uuid NOT NULL, payment_provider text NOT NULL, provider_account_id uuid NOT NULL,
  id uuid NOT NULL, external_ref text NOT NULL,
  PRIMARY KEY (org_id,id),
  UNIQUE (org_id,payment_provider,provider_account_id,id),
  UNIQUE (org_id,provider_account_id,external_ref),
  FOREIGN KEY (org_id,payment_provider,provider_account_id)
    REFERENCES base.cm__payment_accounts(org_id,payment_provider,id)
);
ALTER TABLE base.cm__checkouts ADD COLUMN payment_provider text,
  ADD COLUMN provider_account_id uuid, ADD COLUMN merchant_account_id uuid,
  ADD COLUMN provider_session_id text, ADD COLUMN checkout_handle text;
RESET lock_timeout;
```

The partial unique index enforces `UNIQUE (org_id, payment_provider, live) WHERE retired_at IS NULL`. Global `UNIQUE (payment_provider, live, merchant_ref)` allows the same Stripe `acct_` in test and live. Each R references the parent triple and child quadruple shown below, substituting `provider` where present. Connection settings reference the parent triple only. Use the full route for provider operations plus key, finance state plus feed and remote finance identities plus source ID. Keep the route immutable and verify it against the locked source record.

For each new tenant table follow `db/0802_legacy_org_rls.sql:9` and `db/0803_legacy_money_rls.sql:16–35` before granting access. Test `pg_class.relforcerowsecurity` on `base.cm__products` (activation excludes the shops directory). If products or shops is forced, lock in activation order NOWAIT, ENABLE and FORCE ROW LEVEL SECURITY and install `tenant_org` with identical USING and WITH CHECK expressions `org_id = (SELECT nullif(current_setting('app.org_id',true),'')::uuid)`. Otherwise use `db/activation/tenant_rls.sql` at activation. Verify coverage and rollback for both installation orders. Require forced policies before provider rollout.

Store operation, digest, state, remote ID, attempt fence, lease and due time in `cm__provider_operations`. Tax uses an independent `cm__tax_accounts` registry and `cm__tax_operations` keyed by org, tax account and operation key, with a receipt snapshot. `cm__payment_consents` and `cm__payment_snapshots` PK (org_id,id) store versioned consent evidence and encrypted, erasable customer details separate from immutable money facts. `cm__provider_finance_state` PK (org_id,payment_provider,provider_account_id,merchant_account_id,feed) holds lease, cursor, last success and sanitized error. Finance PKs use G. Grant only scoped service roles. Reject cross-org, wrong provider and swapped parent routes through composite FKs or a locked parent comparison on insert.

```sql
-- migrate: no-transaction
SET lock_timeout = '5s';
CREATE UNIQUE INDEX CONCURRENTLY cm_contract_engine_ux
 ON base.cm__subscription_contracts (org_id, id, billing_engine);
CREATE UNIQUE INDEX CONCURRENTLY cm__provider_sale_payment_once
 ON base.cm__payment_transactions(org_id,provider,provider_account_id,merchant_account_id,provider_payment_id,kind)
 WHERE provider IN ('stripe','braintree','adyen') AND kind='sale'
 AND status='succeeded' AND provider_payment_id IS NOT NULL;
CREATE UNIQUE INDEX CONCURRENTLY cm__provider_sale_session_once
 ON base.cm__payment_transactions(org_id,provider,provider_account_id,merchant_account_id,provider_session_id,kind)
 WHERE provider IN ('stripe','braintree','adyen') AND kind='sale'
 AND status='succeeded' AND provider_session_id IS NOT NULL;
RESET lock_timeout;
```

Retain `cm__stripe_sale_payment_once` and `cm__stripe_sale_session_once` on org/provider/payment or Stripe session/kind for succeeded Stripe sales, session non-null on the latter. Preserve the Stripe-only `cm__fill_sale_identity` and `cm__payment_session_immutable`. Apply the provider-specific promotion rule above. Require account and at least one identity on new PSP sales. Serialize on checkout or claim and attach both identities when known. A conflict must resolve to the same order, amount and currency or enter review. Never book a second sale for a later charge ID.

```sql
-- migrate: no-transaction
SET lock_timeout = '5s';
ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_route_fk
 FOREIGN KEY (org_id,payment_provider,provider_account_id)
 REFERENCES base.cm__payment_accounts(org_id,payment_provider,id) NOT VALID;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_route_fk;
ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_merchant_fk
 FOREIGN KEY (org_id,payment_provider,provider_account_id,merchant_account_id)
 REFERENCES base.cm__payment_merchant_accounts(org_id,payment_provider,provider_account_id,id) NOT VALID;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_merchant_fk;
ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_route_pair
 CHECK (num_nonnulls(payment_provider,provider_account_id,merchant_account_id) IN (0,3)) NOT VALID;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_route_pair;
ALTER TABLE base.cm__subscription_cycle_charges ADD CONSTRAINT cm_cycle_engine_fk
 FOREIGN KEY (org_id, contract_id, billing_engine)
 REFERENCES base.cm__subscription_contracts(org_id,id,billing_engine) NOT VALID;
ALTER TABLE base.cm__subscription_cycle_charges VALIDATE CONSTRAINT cm_cycle_engine_fk;
ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_attempt_engine_fk
 FOREIGN KEY (org_id, contract_id, billing_engine)
 REFERENCES base.cm__subscription_contracts(org_id,id,billing_engine) NOT VALID;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_attempt_engine_fk;
ALTER TABLE base.cm__order_money_entries ADD CONSTRAINT cm_ome_tender_domain
 CHECK (tender IN ('stripe','gift_card','manual','braintree','adyen')) NOT VALID;
ALTER TABLE base.cm__order_money_entries VALIDATE CONSTRAINT cm_ome_tender_domain;
RESET lock_timeout;
```

Existing non-null `provider` columns need a pair check on the two new UUIDs only. During expansion both can be null. Require both for gateway rows in `0843`, keeping local tenders unrouted. On both contract children use `billing_engine text NOT NULL DEFAULT 'stripe_billing'` so existing rows match the parent and NULL cannot bypass either FK. Derive the sole permitted operation from the engine. The `db/0743` invoice claim remains valid for `stripe_billing` even while its invoice ID is null. Only `archway_mit` permits `chargeMit`. Reject engine changes. Check MIT claim ownership before inserting an attempt. Require a valid provider enum, matching account and complete neutral identity for routed records. For Stripe and legacy null routes retain required legacy fields marked ! above, except Stripe MIT subscription/invoice IDs. Require those only under `stripe_billing`. Keep old manual, gift and free paths. For other routes require the neutral counterparts when the original was required, except MIT has a claim instead of an invoice or subscription ID. Never fabricate Stripe IDs. Use explicit null tests and `IS TRUE` to prevent SQL UNKNOWN bypasses. Replace the payment provider disjunction, active coupon check and ledger tender check in separate bounded statements after inspecting actual catalog definitions. No implicit default to Stripe for new gateway writes.

For example, `0843` can require complete routes on all contracts once the final scan finds no gaps. Apply equivalent checks to other gateway obligations with explicit local exceptions.

```sql
-- migrate: no-transaction
SET lock_timeout = '5s';
ALTER TABLE base.cm__subscription_contracts ADD CONSTRAINT cm_contract_route_complete
 CHECK (payment_provider IS NOT NULL AND provider_account_id IS NOT NULL
        AND merchant_account_id IS NOT NULL) NOT VALID;
ALTER TABLE base.cm__subscription_contracts VALIDATE CONSTRAINT cm_contract_route_complete;
RESET lock_timeout;
```

**Account bootstrap.** Before dual writes, run an out-of-migration CLI per org and mode. `cm__shops.stripe_account_id` is nullable (`db/0001_core.sql:31`). Verify configured ownership and resolve missing `acct_*` via Stripe `accounts.retrieve` with the scoped credential. With no key, keep any known ID non-accepting until verified. With neither key nor known ID, reserve `pending:<org UUID>:<mode>` on a non-accepting connection. Never bind historical money to a placeholder. Retire it and create the verified row when configured. Quarantine ownership or mode conflicts and block `0843` on any unresolved gateway obligation. Shops without gateway activity need no checkout route.

**Online transition.** Require a dedicated `BYPASSRLS` role and preflight full visibility on every source and target before online backfill (`docs/migrations.md:121`). Application dual writes in one transaction, including Stripe session promotion, tax and finance. Old writers can still leave holes during expansion. Drain them and repeat org-scoped PK batches of 500 with `SKIP LOCKED`, short commits, saved cursor and final full gap scan. Fill only null additions from proven Stripe ownership. Preserve manual, imported, gift and synthetic identifiers as local facts. Quarantine ambiguous rows. Do not update append-only historic ledger data. Read complete neutral tuples first, fall back only for proven legacy Stripe rows with no route, fail closed on disagreement. Compare counts, sums by currency, orphan joins, duplicates and shadow responses before enabling writes. Stop on one difference. Disable new selection on rollback, keep dual readers, adapters, leases, replay and servicing active. Never roll back to a Stripe-only binary once new data exists. Defer destructive cleanup to a future major release.

## 6. Authenticated payment events

Register `POST /webhooks/payments/:provider/:orgId`. Keep `POST /webhooks/stripe/:orgId` and `POST /webhooks/stripe` as aliases through `src/shop/resolve.ts` `resolveStripeWebhookShop` and `src/webhooks/stripe.ts` `webhookRoutes`. Extend the resolver’s route classification before reading the body. The unnamed alias requires the single legacy shop. Treat the URL as a candidate only. Resolve its allowlisted provider, bind org, limit body to 1 MiB, reject duplicate signature fields and verify against the candidate org and provider’s current and retained endpoint keys, requiring a unique connection and verified merchant child. Check merchant, environment and object ownership before effects. Shared credentials across orgs are forbidden. Unknown route 404, malformed 400, authentication mismatch 401, oversize 413, unavailable storage 503. Valid duplicates get the original success response.

| Wire | Verification and replay policy | Durable acknowledgement |
|---|---|---|
| [Stripe](https://docs.stripe.com/webhooks) | Raw bytes and `Stripe-Signature` via SDK `constructEvent`, HMAC-SHA256 of timestamp, dot and original bytes against any valid v1 signature. Reject skew beyond ±300 seconds. Check livemode, account where supplied and environment. Dedupe event.id across aliases | 200 empty after commit |
| [Braintree](https://developer.paypal.com/braintree/docs/guides/webhooks/parse/node/) | Form-urlencoded `bt_signature` and `bt_payload`, decode once and call Node `gateway.webhookNotification.parse` on the exact field strings. Reject SDK signature failure. Use signed notification timestamp, kind, object ID and digest of signed payload as receipt identity. Reject future skew over five minutes. Quarantine events older than 25 hours for authenticated reread, covering hourly production retries through 24 hours | 200 empty within 30 seconds after commit |
| [Adyen Standard](https://docs.adyen.com/development-resources/webhooks/secure-webhooks/verify-hmac-signatures/) | For every `notificationItems[].NotificationRequestItem` validate `additionalData.hmacSignature` using the official validator. Base64 HMAC-SHA256 with hex-decoded key over colon-joined pspReference, originalReference, merchantAccountCode, merchantReference, value, currency, eventCode, success. Empty missing values; join the eight fields with `:` without escaping, matching official `HmacValidator.getDataToSign` for `NotificationRequestItem` (backslash/colon escaping applies only to legacy HPP key-value maps). Commerce generates every Adyen reference free of `:` and `\`. Constant-time compare. Bind merchant and dedicated mode key | Require HTTP 200 `text/plain` body `[accepted]` within 10 seconds. This is our compatibility contract. [Current Adyen guidance](https://docs.adyen.com/development-resources/webhooks/handle-webhook-events/) permits other successful responses |

Adyen `eventDate` and extra metadata are outside that signed tuple. There is no authenticated timestamp window. Never authorize effects from those fields. Flag apparent skew over five minutes ahead or seven days old for reread. Use a durable digest of the signed tuple for receipt ID, then enforce business transition uniqueness on account, eventCode, pspReference and outcome. Same reference with conflicting results requires authoritative reconciliation. Standard JSON normally has one item. Verify the entire array, reject empty or invalid batches, then insert one row per distinct item in a single transaction with conflict-ignore. One bad item or storage failure means no new rows and no success acknowledgement. Alert on repeated poison batches. Process committed siblings independently. Exclude non-Standard header-signed feeds from this endpoint. Keep replay identities after payload erasure for the financial record lifetime.

```ts
type Envelope = {route:Route; eventId:string; occurredAt:string; version:1}
type NormalizedPaymentEvent = Envelope & (
  | {kind:"payment"; payment:Payment}
  | {kind:"refund"; refund:Refund}
  | {kind:"dispute"; id:string; paymentId:string; amount:Amount;
     state:"open"|"won"|"lost"|"closed"; dueAt:string|null}
  | {kind:"method"; customerId:string; methodId:string; state:"attached"|"updated"|"revoked"}
  | {kind:"billing"; engine:"stripe_billing"; subscriptionId:string; invoiceId:string|null;
     state:"changed"|"cancelled"|"paid"|"failed"|"challenged"}
  | {kind:"finance"; payoutId:string}
  | {kind:"risk"; chargeId:string}
  | {kind:"ignored"; reason:"unsupported"|"foreign"}
)
```

Stripe Checkout completed (inspect payment status), async success/failure, expiry and PaymentIntent changes map to payment. Refund, dispute, payment_method, subscription, invoice, charge risk and payout events map to their named branches. Braintree dispute and revocation notifications map to dispute and method. [Transaction webhooks](https://developer.paypal.com/braintree/docs/reference/general/webhooks/transaction/node/) cover ACH and SEPA Direct Debit sales/refunds. For cards and wallets ingest server responses and poll transactions by ID through settlement. Adyen AUTHORISATION maps to authorized or declined, CAPTURE to paid after confirmation, CAPTURE_FAILED to review, CANCELLATION to voided, REFUND and REFUND_FAILED to refund, NOTIFICATION_OF_CHARGEBACK, CHARGEBACK and CHARGEBACK_REVERSED to dispute. For automatic capture without CAPTURE events require authoritative capture evidence. A reversal after a booked fact opens reconciliation and a compensating command. Never overwrite the fact.

### One queue and one settlement transaction

1. Adapt `receiveEvent`, `keepFailedEvent` and `handleEvent` in `src/webhooks/stripe.ts`. Store verified, minimized versioned source facts in `cm__provider_events` before acknowledgement. Serialize bigint amounts as base-ten strings and decode with bounds checks. Keep Stripe payload storage and decoding unchanged as specified in §5. Resolve missing facts outside locks using the frozen port. No separate inbound queue. Browser redirects carry no settlement authority.
2. Generalize `src/ops/stripe-replay-worker.ts` `drainStripeEvents` into `src/ops/provider-replay-worker.ts`. Use the existing lease identity until the old worker drains. One shop lease, bounded due batches, `SKIP LOCKED` and fenced row leases. Lock receipt, recheck `processed_at IS NULL` and ownership, apply state, ledger and outbox, then set processed_at in the same transaction. On rollback store a sanitized code separately, retry after 1, 5, 30 and 120 minutes then hold for audited replay. Unsupported verified events finish ignored. Unmatched refunds or disputes wait for parent and retry. No terminal regression from late pending or failure.
3. `src/checkout/orders.ts` `ensureOrder`, `settlePayment`, `applyEarlyRefunds` and `applyRefund` remain the single transactional path. Check snapshot, offered shipping, currency, total net of gift and foreign settlement before fulfillment. Hold mismatches. Authorization and processing retain stock. Only captured funds settle. `src/checkout/payment-attempts.ts` `applyPaymentFailed` records failures. `src/checkout/disputes.ts` `applyDispute` reserves once and releases or books loss once. `src/checkout/payment-method.ts` `orderPaymentMethod` and `src/orders/risk.ts` `assessOrder` consume normalized summaries. Missing signals stay unknown.
4. Generalize `src/orders/payment-intents.ts` `recordStripeSale`, `attachStripeSaleIntent` and `refundLegs`. `src/orders/draft-payment.ts` `settleDraftPayment`, `src/orders/edit-balance.ts` `createBalanceLink` and `src/returns/exchange.ts` `settleExchangeCharge` share identity checks. Preserve `src/orders/refund.ts` governed plan, edit fences, usable gift cards first, PSP legs next, replacement gift last. Reserve before I/O. Send each leg with its own key against its original payment. Pending or unknown keeps reservation. Final failure releases that leg. Success books exactly once even if webhook precedes response.
5. `src/checkout/status-reconcile.ts` `StatusReconciler` retains process-local single flight, five-second grace and window and 12-read cap per scoped checkout. Call `retrieveSessionStatus` with `CLOSE_BUDGET_MS` and zero retries. Feed `src/ops/recover.ts` `recoverReadSession` and `recoverCheckout` through the same pipeline with stable synthetic IDs and shared sale uniqueness. `src/checkout/close.ts` `closeWithinBudget` and `src/checkout/release.ts` `releaseCheckout` compare the expected route and session under lock. Release only on definitive expiry or cancellation with no collectible attempt. Unknown holds stock and schedules recovery.
6. Extend `src/customer/privacy.ts` `eraseCustomer` subject matching to all account references. Lock against new effects. Scrub processed payloads, errors, outbox copies and settlement context. Pending work keeps only required facts with `erased_for`. Repeat erasure after processing, remove reusable method material when eligible and preserve non-PII dedupe facts. Replays cannot restore erased profiles.

## 7. Checkout client and content security policy

`src/checkout/routes.ts` resolves the stored route and calls `src/checkout/checkout-page.ts` `checkoutPage` and `checkoutCsp` from the same server-side enum. Emit escaped attributes `data-payment-provider` and `data-provider-config` with only public client identifier, sandbox/live label, locale, method list, opaque checkout handle and same-origin grant path. Authenticate grant POST with checkout ownership and origin checks. Return short-lived, session-bound Stripe client secret, Braintree client token or Adyen session data only to that checkout over TLS with no-store and no logging. No private credentials, reusable vault data, SDK URLs from settings or inline application scripts.

```ts
type ClientConfig = {provider:PaymentProviderId; publicId:string; locale:string; live:boolean;
  methods:string[]; handle:string; grantPath:string}
interface CheckoutAdapter {
  mount(root:HTMLElement, config:ClientConfig):Promise<void>
  update(revision:string):Promise<void>
  confirm():Promise<"pending"|"redirect"|"retry">
  destroy():void
}
```

Keep `src/checkout/assets/checkout.js` as no-build orchestration. `boot` owns fields, consent, totals, shipping, discount changes, submit lock, errors and status polling. Move `stripeReady`, Address Element ownership and SDK confirmation to `stripe.js`. Add `braintree.js` and `adyen.js` beside it. Inject a loader into the page harness. Resolve a single external script from a closed registry generated by `src/checkout/asset-names.ts` `ASSETS`, `COVERS` and `assetUrl`. Hash dependencies before core, serve only matching immutable bytes via `isCurrentHash`, no tenant data in assets. Destroy on remount, reject stale grant/revision and disable submit on SDK failure. Never call updateShippingAddress while Address Element is mounted.

### Host matrix

Every bare host below means HTTPS. Start with `default-src 'none'`, `base-uri 'none'`, `object-src 'none'`, `frame-ancestors 'none'` and `form-action 'self'`. Script, connect, image, style and font start with `'self'`, images also allow `data:` and validated tenant product/logo HTTPS origins excluding foreign payment hosts. Frame starts empty. The table gives **additions**, with ∅ meaning none. Emit only the frozen route and enabled modules. Mirror frame in child-src for Braintree. Never combine sandbox and live. Keep `thanksCsp` free of SDKs and checkout HTML private, no-store.

| Module | script-src | frame-src | connect-src | img-src | style-src | font-src |
|---|---|---|---|---|---|---|
| Stripe.js Elements | `js.stripe.com *.js.stripe.com` | `js.stripe.com *.js.stripe.com hooks.stripe.com` | `api.stripe.com` | `*.stripe.com` | ∅ | ∅ |
| Stripe Link | ∅ | `link.com *.link.com` | `link.com *.link.com` | `*.link.com` | ∅ | ∅ |
| Stripe address autocomplete with own Maps key | `maps.googleapis.com` | ∅ | `maps.googleapis.com` | ∅ | ∅ | ∅ |
| Stripe embedded Checkout only | `checkout.stripe.com` | `checkout.stripe.com` | `checkout.stripe.com` | `*.stripe.com` | ∅ | ∅ |
| Braintree Hosted Fields | `js.braintreegateway.com assets.braintreegateway.com` | `assets.braintreegateway.com` | B + `*.braintree-api.com` | `assets.braintreegateway.com` | ∅ | ∅ |
| PayPal JS wallet with Venmo | W + nonce | W | W | W | W + nonce | ∅ |
| Adyen Web Drop-in cards, redirect 3DS | D | `*.adyen.com` | `*.adyen.com` | `*.adyen.com` | D | ∅ |

**`form-action` for the matrix.** All rows retain `form-action 'self'`. For Adyen redirect 3DS, capture report-only browser traces for each supported browser, including form POSTs to issuer access control servers (ACS), redirects and returns. Verify whether the checkout itself submits a cross-origin form. If self-only fails, require separately reviewed, narrowly scoped issuer redirect handling on an isolated surface. Never allow arbitrary ACS destinations on checkout. Keep card 3DS disabled until enforced traces prove the full flow.

* [Stripe directives](https://docs.stripe.com/security/guide) separate Elements, Link and Checkout. Hosted top-level navigation needs no embedded Checkout origins.
* [Braintree Web CSP](https://braintree.github.io/braintree-web/current/) defines B as `api.sandbox.braintreegateway.com client-analytics.sandbox.braintreegateway.com` in sandbox or `api.braintreegateway.com client-analytics.braintreegateway.com` in production. [PayPal JS CSP](https://developer.paypal.com/sdk/js/v5/best-practices) defines W as `*.paypal.com *.paypalobjects.com *.venmo.com`. Use a fresh response nonce via `data-csp-nonce` on the external SDK and nonce sources for SDK-created elements. No unsafe-inline. Test [Venmo app return](https://developer.paypal.com/braintree/docs/guides/venmo/client-side/javascript/v3/) separately. Do not infer that every standalone Venmo flow works from PayPal's list.
* Braintree native 3DS adds scripts `songbirdstag.cardinalcommerce.com cas.static.client.cardinaltrusted.com` in sandbox or `songbird.cardinalcommerce.com static.client.cardinaltrusted.com` live and connects to `*.cardinalcommerce.com *.cardinaltrusted.com`. Its documented wildcard frame and form requirements violate this checkout policy. Braintree cards are unavailable wherever SCA/3DS is mandatory until an isolated issuer-challenge surface is separately designed and approved. Never skip required SCA.
* [Adyen Web resources](https://docs.adyen.com/standard/integration/drop-in/best-practices) give D as `checkoutshopper-test.cdn.adyen.com` or EU `checkoutshopper-live.cdn.adyen.com`. Pin version and integrity, require a separately reviewed exact CDN per other region. [Adyen script security](https://docs.adyen.com/development-resources/pci-dss-compliance-guide/script-security/) recommends wildcard frames for issuer challenges. The restricted row is a proposed redirect profile. Exclude native issuer frames, third-party wallets and APM scripts until each has a tested directive delta. No vendor guarantees a universal directive list. Require report-only traces followed by enforced sandbox success, cancel, challenge and return with zero violations before enabling any profile.

**Agents.** `src/checkout/agent.ts` `withAgentIdempotency` retains ACP/UCP ownership and quoted total, currency and cart fingerprint checks. Advertise delegated payment only for supported token audience, route and method. Stripe SPT stays Stripe-only. Otherwise offer hosted handoff or refuse direct completion. Reserve the delegated token and one durable attempt before `confirm`. `src/checkout/agent-payments.ts` `reconcileAgentPayments` uses `findOperation` and `retrievePayment`. Pending → unknown or succeeded → settled. Declined, canceled or abandoned requires proof no charge can follow before release. Spend the token once and clear context on settlement.

## 8. Provider integration decisions

Flags describe the enabled integration for one route. Validate configured currency and method allowlists against merchant entitlements. Missing evidence means disabled.

| Concern | Stripe | Braintree | Adyen |
|---|---|---|---|
| Server | Keep official Stripe SDK behind `StripePort` adapter | Choose Node SDK for signed parsing, Vault and sales. Typed GraphQL can reduce dependencies but needs validated mutation replay, dispute and report coverage before replacing it | Thin version-pinned Checkout REST client, official HMAC validator, separate report parser. Prefer full SDK only if generated types and maintained retries justify dependency cost |
| Hosted / embedded | Checkout redirect and Elements | Embedded Hosted Fields plus PayPal and Venmo. Avoid deprecated [Drop-in](https://developer.paypal.com/braintree/docs/start/drop-in) | Web Drop-in Sessions, hosted only after separate approval |
| Wallets / async | Eligible global wallets and local delayed methods | PayPal and eligible US Venmo, delayed bank debit separately gated | Regional wallets, redirects and asynchronous enterprise APMs per market |
| Auth / capture | PaymentIntent manual capture or automatic sale | Authorize then submit for settlement, void while eligible | Authorise then capture or cancel by PSP reference. Verify final modification |
| Refunds | Full or partial by intent/charge | Void before settlement when eligible, refund settled amount by transaction | Referenced full or partial modification, track separate PSP reference |
| Disputes | Ingest, submit evidence with permission | Ingest disputes, evidence only with supported account API | Chargeback lifecycle, defense API separately entitled |
| MIT and network tokens | Billing by default, opt-in off-session MIT later | Vault token and processor-managed scheme linkage, no assumed network token access | Stored method, recurring consent and network token updates where enabled |
| 3DS2 / SCA | Elements next action | Cards unavailable wherever SCA/3DS is mandatory until a separately designed, isolated issuer-challenge surface is approved | Redirect challenge first, authenticated return and details verification |
| Currencies and FX | Supported presentment and settlement pair, balance transaction rate | Select configured merchant account for currency before lock. No implied conversion | Record original, settlement and conversion per report line and currency |
| Finance | Payout and balance sync | Batch summary only, payout sync false | Settlement details or Balance Platform sync |
| Events | Signed event ID | Signed form and mandatory polling for uncovered methods | Signed item batch, asynchronous modifications |
| Contract proof | Existing Stripe harness and test-mode replay | Independent in-process fake for nonce reuse, Vault, parser fixtures and lost sale responses | Independent in-process fake for sessions, details, HMAC batches and report corrections |

Manual capture, partial refunds, evidence, async and vault flags are method-specific. Permit one final capture per authorization initially. Reject overcapture and unsupported partial operations before dispatch. Check licenses, transitive dependencies, timeout cancellation and installed size before adopting SDKs. Keep `tools/fake-stripe/**` frozen. Use synthetic fixtures and separate sandbox accounts only.

## 9. Delivery, verification and rollback

P3A (Braintree) and P3B (Adyen) must both land strictly after P2B.2. `cm__orders.stripe_checkout_session_id NOT NULL` (`db/0001_core.sql:526`) blocks non-Stripe orders until `db/0841` relaxes it under validated conditional checks. Before shipping `0841–0843`, finish dual writes, drain old writers and prove backfill completeness. The runner applies pending files in order, so enforce these prerequisites before starting the batch and recheck gaps at `0843`.

Each row is one proposed PR, in landing order. All depend on the preceding row and design approval. Review interaction changes before merge. Each checkbox requires the listed tests, sandbox scenario and performance comparison. Against the PR base first, then candidate, run the same seeded PG 18.7 tenant mix and deterministic provider latency for 1,000 operations on the changed path. Fail for any duplicate, lost effect, cross-tenant access, deadlock or over 10% regression in p95 duration. Measure queue drain time for replay and claim throughput for billing with the same regression limit. These are future acceptance criteria.

| PR | Files, change and proof | Rollback |
|---|---|---|
| ☐ P1 | `src/checkout/stripe.ts`, checkout assets and tests only, no DDL. Exercise eligible wallet and delayed local payment, rejection and late success. Assert one order | Disable newly offered methods, keep delayed settlement |
| ☐ P2A.1 | `src/db/schema.ts`, `src/shop/` and ports, `db/0835–0836`. Provision two shops, verify forced RLS with unset, wrong and correct org for reads and writes. Rotate same-account credentials in sandbox. Exercise Stripe dual writes in fixtures only | Disable new selection, keep old columns authoritative |
| ☐ P2A.2 | `db/0837–0840`, `db/activation/`, `docs/migrations.md`, `src/db/preorg.ts` and backfill tooling. Check handle lookup isolation and nullable Stripe account bootstrap. Concurrent duplicate fixtures, invalid-index restart, lock contention, interrupted batches and Stripe refund during backfill must converge exactly | Pause backfill, leave valid indexes and old checks |
| ☐ P2B.1 | `src/checkout/`, `src/webhooks/`, `src/ops/`, `src/orders/`, `src/returns/`, `src/customer/privacy.ts`. Replay signed events, stale ownership, erasure and crash before commit. Switch primary during open checkout then refund original payment | Restore Stripe ingress consumer only after draining leases, retain new decoder |
| ☐ P2B.2 | `src/tax/`, `src/money/`, `src/finance/`, `db/0841–0843`. Validate new checks and projections. Race sale promotion against replay, verify order-edit balances for each provider and rehearse finance lease handoff with a crashed worker. Compare Stripe tax, split refund, dispute and payout with old results. Test a non-Stripe tax fixture without Stripe credentials | Read old projections for Stripe, stop new enrollment, keep receipt servicing |
| ☐ P2B.3 | `src/checkout/assets/`, `asset-names.ts`, `checkout-page.ts`, `routes.ts` and settings pages. Run CSP snapshots per mode and provider, page harness, stale tabs, redirects and agent handoff. Assert no foreign origins or secret fields | Select previous client for compatible sessions only |
| ☐ P2C | `src/subscriptions/` and scheduler. Race two workers with webhook and manual retry, lose response, expire lease, challenge, update card and replay. Verify one paid cycle, unchanged Stripe invoice fixtures, trial, skip, draft and dunning topics | Stop MIT enrollment, drain outstanding attempts, preserve existing due-cycle service |
| ☐ P3A | Braintree adapter, browser, finance and isolated fake. Sandbox Hosted Fields, PayPal, Venmo return, Vault renewal, void, partial refund, dispute and batch reconciliation. Prove missing webhook recovery, first CIT flags and unknown-claim escalation | Disable new Braintree routing, keep polling and servicing |
| ☐ P3B | Adyen adapter, browser, finance and isolated fake. Test bad middle signature, duplicated batch, delayed capture, network-token renewal, partial refund and multi-currency report replay | Disable new Adyen routing, keep signed receipts and report reconciliation |

**Repository gates.** Follow `AGENTS.md` and [migration deployment](migrations.md). Run `node scripts/check-migration-order.ts <base-sha>` and `pnpm check:guardrails` including `scripts/check-migration-safety.ts`, `scripts/check-money-arithmetic.ts`, `scripts/check-repo-guardrails.ts` and `scripts/oss-hygiene.ts`. Bound lock waits to five seconds (ceiling ten). Concurrent index files start with `-- migrate: no-transaction`. Check catalog definition and validity before retry, remove only an invalid new build concurrently after review. Add `NOT VALID` and `VALIDATE CONSTRAINT` as separate statements in the same `-- migrate: no-transaction` migration file, matching `scripts/check-migration-safety.ts` and `db/0799_cart_order_metafields.sql`. No exemptions. Use `checkoutOrigin` in `src/checkout/origin.ts` and `requestPublicOrigin` or `isAllowedBrowserOrigin` in `src/http/request-origin.ts` behind proxies.

Require `src/money/ledger.test.ts`, `ledger-db.test.ts`, `ledger-schema.test.ts` and `refund-lockstep.test.ts` with `pbt-engine.ts` and `pbt-oracle.ts` for mixed tender, currency exponents, tax-inclusive credits and replay permutations. Run `src/checkout/page-assets.test.ts` and `src/checkout/interactive-blocks.test.ts` with stateful wire doubles and real sandbox call ordering. Cover signatures over original bytes, modified amounts, clock skew, rotation and duplicate business facts under different receipt IDs.

Register routes and read-only POST exemptions in `src/shop/routes.test.ts`, governed actions in `src/governance/mq7a-registry.test.ts` and topics in `src/events/manifest.test.ts`. Run `src/shop/settings-registry.test.ts` and `pnpm --filter @archway-ai/commerce-admin test`. Preserve semantic tokens and hydration-safe sidebar checks. Keep `BACKEND_EXEMPT_RULES` in `.github/scripts/ci-scope.ts` fail-closed and run `node --test .github/scripts/ci-scope.test.ts`. Markdown is read by backend tests. Keep locked Rust tests, Wasm parity and license/audit checks intact.

Canary one test shop then one approved merchant per route. Compare paid orders, outstanding reservations, unknown attempts, tax debt, webhook lag, settlement totals and open findings daily by account and currency. Require two clean settlement cycles before broadening. Freeze new selection on any unexplained difference or oldest pending receipt above 15 minutes. Keep recovery running. Never redirect existing debt to another PSP.

### Resolved architecture decisions

1. Keep physical `stripe_tax` and `stripe_refundable` and expose neutral projections. Require SQL and TypeScript parity before widening tender.
2. Bind each contract and its charges and attempts to one immutable engine. Stripe owns Stripe Billing recovery. Exclude those contracts from `chargeMit` even during cancellation or recovery.
3. Reject an entire Adyen batch on one invalid signature. Rehearse poison batches and verify valid acknowledgements within ten seconds.
4. Use the Braintree Node SDK for signed parsing, sales and Vault. Require bounded cancellation and lost-response recovery before writes.
5. Select wallets before checkout creation. A provider change requires confirmed closure and a fresh checkout with its own route and CSP.
6. Keep mandatory Braintree SCA card flows disabled pending separate approval of isolated challenges. Gate Adyen redirect 3DS on verified form handling and enforced sandbox traces.
