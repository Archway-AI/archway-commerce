# Payments release runbook

## Adapter verification status

Stripe, Stripe Tax, PayPal Complete Payments and Braintree ship without the experimental flag. Configure each shop separately. Check the run report for executed sandbox tests.

### Phase 1 payment feature matrix

| Provider | Phase 1 checkout and operations | Limits |
| --- | --- | --- |
| Stripe (primary) | Hosted Checkout and Elements, Stripe Tax for taxable and non-taxable variants, gift cards, store credit, subscriptions, preorders, agent checkout, manual capture, partial refunds and disputes | No gift cards with subscriptions or preorders. No tax-inclusive subscriptions with Stripe Tax. No preorders with calculated tax. No tax-inclusive agent checkouts with calculated tax. |
| PayPal Complete Payments | Fixed-price checkout with a validated shipping address for physical goods, capture, partial refunds and recovery of pending refunds as they settle | Fixed-price checkout only (`taxProvider = "none"`). Excludes calculated tax (including Stripe Tax), gift cards, store credit, selling plans, subscriptions, preorders and agent checkout. |
| Braintree | Fixed-price card checkout, vault, manual capture, void before settlement, refund after settlement and recovery | Same exclusions and address requirement as PayPal. Without proven 3DS linkage, both shop and destination must be in the US or Canada. |

The [12 checkout currencies](../src/money/currencies.ts) are CAD, USD, EUR, GBP, AUD, MXN, BRL, CHF, PLN, SEK, NOK and DKK. Individual accounts and payment methods can narrow this list.

Merchant Admin displays this matrix and the 12 supported currencies under **Settings > Payments**.

[![Merchant Admin Provider capabilities matrix](assets/admin-payments-capabilities.png)](assets/admin-payments-capabilities.png)

Check the [checkout rules](../src/checkout/start.ts) before testing. PayPal and Braintree require `taxProvider = "none"` and a street, city and country for shippable carts. The [Braintree SDK](../src/payments/braintree-sdk.ts) reports `threeDSecureLinkageProven: false`. Do not treat a client nonce as proof of authentication.

Adyen, NMI, Authorize.Net, Avalara AvaTax, Anrok, Signifyd, NoFraud and Zonos require `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`. These previews have contract or fake-server tests and need vendor traces. Shipping and fulfillment previews include EasyPost, ShipEngine, ShipStation V1 and ShipBob. Shippo is unavailable.

### What each verification tier proves

Archway Commerce qualifies payment releases through the [four-tier release evidence model](verification-evidence.md#four-tier-release-evidence-model). Every qualification artifact must record the exact release commit SHA in `VERDICT.json`, `REPORT.md`, `provider-matrix.json` (`archway.provider-matrix/v1`), `storefront-conformance-manifest-*.json`, and the multi-arch digest summary in `GITHUB_STEP_SUMMARY`.

| Tier and check | Evidence | What remains |
| --- | --- | --- |
| Tier 1. Offline provider matrix simulation | `node scripts/verify/stripe-sandbox-harness.ts --simulate` runs 21 required in-process scenarios across Stripe (6), Stripe Tax (2), PayPal Complete Payments (6), and Braintree (7). The tax-code-honoring Stripe fake verifies zero tax and zero refund tax reversal on `txcd_00000000`. | Does not prove live vendor redirects, signatures, or network settlement. |
| Tier 2. PostgreSQL 18 integration and upgrade recovery | `pnpm verify money` and `pnpm verify db` run database tests including `src/payments/reconciliation-api.test.ts`, the 22-scenario provider matrix (adding `stripe-tax/checkout-refund-postgres` and running both Braintree lost-refund and unrelated-external-refund scenarios under `postgres` backing), money properties, seeded invariants, forced tenant RLS, populated pre-0946 upgrade, and `pg_dump`/`pg_restore` backup restoration with `runtime-proof.ts`. | Does not contact external provider sandboxes. Requires `pg_dump` and `pg_restore` in `PATH` for the backup-restore step (missing tools fail closed when `ARCHWAY_RELEASE_QUALIFICATION=1`). |
| Tier 3. Live provider sandbox qualification | `pnpm verify:sandboxes --deep` checks vendor sandbox reads without creating charges. `pnpm verify stripe-sandbox` runs the nine Stripe L4 test-mode scenarios (`STRIPE_SECRET_KEY=sk_test_...`, `ARCHWAY_VALIDATION=<runid>`), opening and expiring hosted and Elements sessions while exercising cards, 3DS, and declines through separate PaymentIntents. Run the [pre-live sandbox matrix](#pre-live-sandbox-matrix) for full browser-completed Checkout sessions, Stripe Tax mixed carts, PayPal Complete Payments, and Braintree, and archive redacted outputs for that exact commit. | Requires sandbox credentials and network access. Count only executed passes tied to the release commit SHA in `VERDICT.json`, `REPORT.md`, and archived redacted sandbox outputs. Production requires separate approval. |
| Tier 4. Native multi-arch GHCR candidate verification | `verify-candidate` pulls candidate `linux/amd64` and `linux/arm64` digests with workflow credentials on native runners, boots PostgreSQL 18 with forced RLS, and runs `examples/tour.ts --strict --refund` and `scripts/release-smoke.ts --with-refund --json` before `publish`. `publish` checks `docker buildx imagetools inspect --raw` to confirm both child digests equal the verified candidates. After `publish`, `verify-prebuilt` runs `docker logout ghcr.io` on both `ubuntu-latest` (`linux/amd64`) and `ubuntu-24.04-arm` (`linux/arm64`) to verify anonymous OSS pulls and matching architectures, and `publish-summary` writes both platform digests and `GITHUB_SHA` to `GITHUB_STEP_SUMMARY`. | Validates the shipped binary and container stack. Live merchant payment accounts still follow the 11-step rehearsal below. |

### Recover uncertain payments

Keep the original operation key. Compare the provider payment ID, currency, and amount with the immutable payment snapshot before retrying. Check the [replay worker](../src/ops/provider-replay-worker.ts) and the order before starting another charge. Never encourage a second payment while a completed remote capture or authorization is awaiting reconciliation.

- **Stripe.** Replay the signed event or recover the session through `/internal/cron/replay-stripe-events` and `/internal/cron/sweep-checkouts`. Check that replay leaves one order and the expected payment and outbox records.
- **PayPal Complete Payments.** PayPal checkout runs on the fixed-price path only (`taxProvider = "none"`, excluding Stripe Tax, gift cards, store credit, subscriptions, preorders, and agent checkout). Inspect `cm__provider_operations` and Merchant Admin `/settings/payments/reconciliation`. If a remote capture succeeds and address validation fails afterward, Archway preserves the remote capture identity, keeps checkout and inventory reserved, and marks the operation for reconciliation instead of refusing it as a decline. A pending refund settles asynchronously through `/internal/cron/replay-stripe-events` polling, including historical and externally observed pending refunds. Tagged refunds correlate by explicit correlation ID, and untagged legacy refunds require audited operator review and `bind_candidate` after verifying the parent capture ID in the PayPal merchant account. Investigate `reconciling`, `needs_manual_resolution`, and `unknown` operations against the PayPal merchant account before acting.
- **Braintree.** Scheduled Braintree transaction polling runs through `/internal/cron/sweep-checkouts` (`pollBraintreeTransactions` in `src/ops/cron.ts`). Compare the gateway transaction with the [poller](../src/payments/braintree-poller.ts) and [settlement handler](../src/payments/braintree-settlement.ts). Tagged refund recovery requires exact `rf_<hash>` correlation, and untagged legacy refund candidates require audited operator review and `bind_candidate` rather than automatic adoption. Reconcile the final amount before retrying.
- **Stripe Tax reversal classification.** Ordinary discounted automatic-tax checkouts send exact Rust/Wasm net-line amounts to Stripe Checkout so Stripe Tax matches Wasm taxable bases. For discounted Stripe Tax subscriptions (`src/subscriptions/checkout.ts`), Archway net-prices one-time lines directly when discounts apply only to one-time items, allows uniform proportional coupons on homogeneous-tax recurring items without first-invoice shipping distortion, and refuses mixed-taxability or targeted recurring discounts before calling Stripe. Archway marks refund tax reversals verified when the order carries one tax rate or an independently verified provider reversal split, and marks them estimated for operator review when mixed rates or mixed taxability leave the provider split unverified. Unverified mixed-tax refund splits raise `TAX_SPLIT_FLAG` on `orders.attention_reason` for order review rather than entering the payment provider reconciliation queue.

### Merchant Admin reconciliation queue and CLI workflow

Use either Merchant Admin or the CLI with an owner key (`cmk_...`) to resolve stuck provider captures, pending refunds, and ambiguous untagged refunds tracked by `/settings/payments/reconciliation`. Mixed-tax refund split warnings appear separately on `orders.attention_reason` (`TAX_SPLIT_FLAG`).

1. Open Merchant Admin **Settings > Payments > Reconciliation** (`/settings/payments/reconciliation`) to view every open `reconciling`, `needs_manual_resolution`, and `unknown` item with its provider reference ID, captured or refunded minor units, refund candidates, and immutable snapshot.
2. From the terminal, run the CLI reconciliation commands against the same audited endpoints (use `pnpm archway` inside a checkout, or `archway` when `@archway/commerce-cli` is installed on `PATH`). Set `--resolution` to `confirm`, `refund_or_void`, `bind_candidate`, or `mark_failed`. Pass `--provider-reference-id` when `--resolution` is `bind_candidate`, and pass `--idempotency-key "recon-retry-1"` when retrying a failed request.

```sh
pnpm archway payments reconciliation list --api-url "$ARCHWAY_API_URL" --org-id "$ARCHWAY_ORG_ID"
pnpm archway payments reconciliation resolve \
  --operation-id "00000000-0000-4000-8000-000000000002" \
  --resolution "bind_candidate" \
  --provider-reference-id "re_1234567890" \
  --reason "Matched provider refund after merchant account verification" \
  --api-url "$ARCHWAY_API_URL" --org-id "$ARCHWAY_ORG_ID"
```

3. Verify that the resolved operation disappears from the open queue, the order's financial status and inventory match the provider account, and the governance audit log recorded your actor ID and reason.

### Eleven-step merchant rehearsal before going live

Complete the [11-step merchant rehearsal checklist](verification-evidence.md#eleven-step-merchant-rehearsal-checklist) on a disposable staging shop before enabling `ARCHWAY_ALLOW_LIVE_PAYMENTS=1`. Confirm every step across your enabled Phase 1 providers.

1. Install and configure the store with forced PostgreSQL 18 tenant RLS (`scripts/runtime-proof.ts`).
2. Import a representative Shopify catalog, inventory levels, and historical paid and refunded orders (`examples/shopify-import-rehearsal/index.ts`), and trigger customer account invitations.
3. Configure payment, tax, shipping, notification, and scheduled cron jobs (`deploy/render/README.md` or Compose `cron`).
4. Sell physical and digital products.
5. Complete discounted taxable and exempt purchases and verify Wasm net-line Stripe Tax parity.
6. Redeem gift cards and store credit and confirm GET never spends stored value.
7. Partially fulfill a multi-unit order (`PARTIALLY_FULFILLED`).
8. Cancel and refund the remaining unshipped inventory (`PARTIALLY_REFUNDED` with `restockType: "CANCEL"`).
9. Return and refund shipped goods (`restockType: "RETURN"`) and confirm tax reversal classification.
10. Reconcile provider payments, tax liability, stock ledger, and sales reports.
11. Recover an interrupted payment and a delayed refund through `/settings/payments/reconciliation` and `archway payments reconciliation`.

### Shipping checks

Only `pnpm verify:sandboxes` reads these shipping environment variables. Use a sandbox key starting with `TEST_` for `SHIPENGINE_API_KEY` or `SHIPSTATION_API_KEY` and an EasyPost test key for `EASYPOST_API_KEY`. ShipBob requires `SHIPBOB_ENVIRONMENT=sandbox` and `SHIPBOB_ACCESS_TOKEN`.

The Commerce engine reads shipping credentials exclusively from [sealed per-shop settings](../src/shop/settings.ts) and never from the process environment. The fields are `shipping.shipengineApiKey`, `shipping.easypostApiKey`, `shipping.shipbobToken`, `shipping.shipstationApiKey` and `shipping.shipstationApiSecret`.

The [ShipStation sandbox](https://docs.shipstation.com/authentication) check covers V2 only. The engine's [V1 adapter](../src/fulfillment/adapters/shipstation.ts) uses a separate key and secret at `ssapi.shipstation.com`.

## Set up one shop

Set `ARCHWAY_SECRETS_KEY`, `ARCHWAY_PUBLIC_URL` and `CRON_SECRET`. Set `ARCHWAY_ALLOW_LIVE_PAYMENTS=0` for sandbox checks. To test or opt into experimental BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud), explicitly set `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`. Open **Settings > Archway Commerce > Payment provider credentials** (or call `PATCH /admin/v1/orgs/{orgId}/settings` and `POST /admin/v1/orgs/{orgId}/settings/secrets`) and save credentials per shop. The engine encrypts secrets in `cm__shop_secrets` and tracks merchant accounts in `cm__payment_merchant_accounts`.

At runtime (`createShopApp`), the engine reads payment, tax, landed-cost, fraud, and shipping settings strictly from per-shop database rows (`cm__shop_settings` and `cm__shop_secrets`) and does not fall back to `process.env`. In the single-shop Docker quickstart, `scripts/seed-mockshop.ts` seals unset `webhooks.signingKey` and `customer.secret` and writes unset demo URLs from `.env` into the demo shop when `ARCHWAY_SECRETS_KEY` is set, while payment provider credentials are still saved per shop in Admin or through the settings API. The environment variables in the table below are used by standalone CLI checks (`pnpm verify:sandboxes`), startup checks, and `settingsFromEnv()` test runners (`src/shop/settings.ts`). Use `sandbox` or `production` for environment fields except Adyen, which uses `test` or `live`.

| Provider | CLI verifier / `settingsFromEnv()` variables | Runtime [shop settings](../src/shop/settings-registry.ts) |
| --- | --- | --- |
| Stripe | `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PAYMENT_METHOD_CONFIGURATION`, `STRIPE_SETTLEMENT_CURRENCY` | `stripe.secretKey`, `stripe.publishableKey`, `stripe.webhookSecret`, `stripe.paymentMethodConfiguration`, `stripe.settlementCurrency` |
| PayPal Complete Payments | `PAYPAL_ENVIRONMENT`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` | `paypal.environment`, `paypal.merchantId`, `paypal.clientId`, `paypal.clientSecret`, `paypal.webhookId` |
| Braintree cards and vault | `BRAINTREE_ENVIRONMENT`, `BRAINTREE_MERCHANT_ID`, `BRAINTREE_MERCHANT_ACCOUNT_ID`, `BRAINTREE_PUBLIC_KEY`, `BRAINTREE_PRIVATE_KEY` | `braintree.environment`, `braintree.merchantId`, `braintree.merchantAccountId`, `braintree.publicKey`, `braintree.privateKey` |
| PayPal Fastlane and Venmo v3 | Use Braintree credentials. Set `BRAINTREE_FASTLANE_ENABLED` and `BRAINTREE_FASTLANE_DOMAINS` for Fastlane and `BRAINTREE_VENMO_PROFILE_ID` for Venmo. | `braintree.fastlaneEnabled`, `braintree.fastlaneDomains`, `braintree.venmoProfileId` |
| Adyen | `ADYEN_ENVIRONMENT`, `ADYEN_MERCHANT_ACCOUNT`, `ADYEN_CLIENT_KEY`, `ADYEN_API_KEY`, `ADYEN_HMAC_KEY`, `ADYEN_LIVE_PREFIX` (live only) | `adyen.environment`, `adyen.merchantAccount`, `adyen.clientKey`, `adyen.apiKey`, `adyen.hmacKey`, `adyen.livePrefix` |
| Stripe Tax | Use `STRIPE_SECRET_KEY` and select `stripe_tax`. Check registrations on the same account. | `stripe.secretKey`, `tax.provider` = `stripe_tax` |
| Avalara AvaTax | `AVALARA_ENVIRONMENT`, `AVALARA_ACCOUNT_ID`, `AVALARA_LICENSE_KEY`, `AVALARA_COMPANY_CODE` | `avalara.environment`, `avalara.accountId`, `avalara.licenseKey`, `avalara.companyCode` |
| Anrok | `ANROK_ENVIRONMENT`, `ANROK_API_KEY` | `anrok.environment`, `anrok.apiKey` |
| NMI | `NMI_ENVIRONMENT`, `NMI_SECURITY_KEY`, `NMI_TOKENIZATION_KEY`, `NMI_WEBHOOK_SIGNING_KEY` | `nmi.environment`, `nmi.securityKey`, `nmi.tokenizationKey`, `nmi.webhookSigningKey` |
| Authorize.Net | `AUTHORIZENET_ENVIRONMENT`, `AUTHORIZENET_API_LOGIN_ID`, `AUTHORIZENET_TRANSACTION_KEY`, `AUTHORIZENET_CLIENT_KEY`, `AUTHORIZENET_SIGNATURE_KEY` | `authorizenet.environment`, `authorizenet.apiLoginId`, `authorizenet.transactionKey`, `authorizenet.clientKey`, `authorizenet.signatureKey` |
| Zonos DDP | `ZONOS_ENVIRONMENT`, `ZONOS_ACCOUNT_NUMBER`, `ZONOS_API_TOKEN` | `zonos.environment`, `zonos.accountNumber`, `zonos.apiToken` |
| Signifyd v3 | `SIGNIFYD_ENVIRONMENT`, `SIGNIFYD_API_KEY` | `signifyd.environment`, `signifyd.apiKey` |
| NoFraud | `NOFRAUD_ENVIRONMENT`, `NOFRAUD_API_KEY`, `NOFRAUD_WEBHOOK_SECRET` for signed notifications | `nofraud.environment`, `nofraud.apiKey`, `nofraud.webhookSecret` |

## Enablement preflight

1. Match each sandbox key to its account and environment. Run Test connection. A missing test case confirms reachability only. Verify a real sandbox decision before enabling fraud checks.
2. Copy the shop's webhook URLs from Admin. Check signed delivery and replay. Use the cron bearer token to call `/internal/cron/replay-stripe-events` every minute (Stripe webhook replay and PayPal pending settlement and refund polling) and `/internal/cron/sweep-checkouts` every five minutes (expired checkout holds, Stripe session reconciliation, and scheduled Braintree transaction polling).
3. Check the primary merchant account, currency and wallet selection. Under **Settings > Taxes and duties**, check warehouse countries, weights, HS codes and product origins. Exclude active tax registrations from DDP destinations. Choose the quote failure and refund policies.
4. Under Fraud protection, select one provider. Confirm that a review blocks shipping and that approval preserves any separate duty hold.
5. Record redacted evidence for each sandbox check. After release approval, use production credentials with matching labels and set `ARCHWAY_ALLOW_LIVE_PAYMENTS=1` only on the approved deployment. Verify the first order through fulfillment.

The [live payment guard](../src/payments/port.ts) checks `ARCHWAY_ALLOW_LIVE_STRIPE=1` for Stripe only when `ARCHWAY_ALLOW_LIVE_PAYMENTS` is unset. An explicit zero overrides the legacy switch.

Before changing fraud environments, finish pending reviews, select None and clear the old environment. Save the new key, then select its environment and provider.

After a Signifyd team API key rotation, webhooks signed with the retired key return `401`, so use polling or the governed [fraud override route `POST /admin/v1/orgs/{orgId}/fraud-evaluations/{id}/override`](../src/fraud/p7b.test.ts) for in-flight evaluations.

## Smart multi-MID routing and acceptance (P8A)

Use a person credential for all four [routing routes](../src/payments/routing-admin.ts). Send an `Idempotency-Key` for each governed write.

| Action | Method and path |
| --- | --- |
| List rules and active targets | `GET /admin/v1/orgs/{orgId}/payments/routing-rules` |
| Create a rule | `POST /admin/v1/orgs/{orgId}/payments/routing-rules` |
| Retire a rule with `{}` | `POST /admin/v1/orgs/{orgId}/payments/routing-rules/{ruleId}/retire` |
| Compare acceptance and effective fees by day, provider, MID and currency | `GET /admin/v1/orgs/{orgId}/payments/acceptance` |

1. Choose a name and a unique integer priority from 1 to 1000. Lower numbers run first. Keep at most 50 active rules per shop.
2. Copy `paymentProvider`, `providerAccountId` and `merchantAccountId` from an active target. Supply the same fields for up to two ordered `fallbacks`. Use distinct merchant accounts (MIDs) across all targets.
3. Test a matching checkout and a nonmatching checkout after the 15-second rule cache expires. [Checkout](../src/checkout/start.ts) skips rules that specify `billing_country`, `payment_method_family` or `risk_tag`.
4. Verify [failover](../src/checkout/routing-failover.test.ts) before session creation only. Card declines never trip the circuit breaker. An `unknown` outcome never cascades. Reconcile it with the original provider before any retry.
5. Keep same-vault cascading for merchant-initiated transactions (MIT) disabled until Wave 3 V-A3 confirms compliance with network retry rules.

## Tax-inclusive pricing (TAX-02 / P8B)

Set the shop default with `prices_include_tax`. A market's `tax_inclusive` overrides it even when false. Check the immutable `taxes_included` snapshot on checkouts, orders, drafts and subscription contracts. Changing the default leaves existing snapshots intact.

- For Stripe Tax, check `tax_behavior: "inclusive"` on items and shipping. Read `tax_amount_inclusive` from the calculation and `total_details.amount_tax` from Checkout. The session total must equal gross.
- For Avalara and Anrok, apply the Stored-Net Rebuild Rule (a) to [sale commits](../src/checkout/tax-sale.ts) and [edit quotes](../src/tax/order-tax.ts). Reuse gross snapshot lines or rebuild each line as stored unit net times quantity minus discount plus line tax. Add shipping tax to net shipping. Send `inclusive: true`.
- Apply rule (b) to [credits](../src/tax/rest-provider.ts). Send stored net with explicit credit tax and `inclusive: false` to avoid extracting tax twice.
- Check that Braintree and Adyen charge the gross checkout total once, including shipping. For exempt buyers or tax mode `none`, keep gross and record zero tax (Option H). Hold off on stripping tax until V-B3 and V-B5 pass.

## Roll back

Retire the affected rule with `POST /admin/v1/orgs/{orgId}/payments/routing-rules/{ruleId}/retire` and `{}`. Wait 15 seconds and verify the next checkout's MID. Keep existing sessions on their original routes.

Restore `payments.primary`, `payments.walletProvider` and `tax.provider` to their previous selections. Set `landedCost.provider` or `fraud.provider` to `none` for affected shops. Keep credentials, webhooks and replay available for outstanding orders. To block new live payments across the deployment, set `ARCHWAY_ALLOW_LIVE_PAYMENTS=0` and clear `ARCHWAY_ALLOW_LIVE_STRIPE`.

For a refused DDP commit, have a person POST an empty object to `/admin/v1/orgs/{orgId}/orders/{orderId}/landed-cost/recommit`. If the buyer will pay on delivery, disclose DAP and confirm a successful refund of all collected landed costs first. POST `reason`, `refundId` and the prior ISO timestamp `dapDisclosedAt` to `/admin/v1/orgs/{orgId}/orders/{orderId}/landed-cost/waive`. Check remaining holds before shipping.

## Pre-live sandbox matrix

### Wave 1

| Check | Confirm in sandbox |
| --- | --- |
| Stripe | Exercise [alternative payment methods](../src/checkout/stripe-apms.test.ts) through redirect and return. Compare the [Stripe Tax quote](../src/tax/quote.test.ts) with the session and order. |
| Stripe Tax | Mix taxable and non-taxable variants with targeted discounts. Require `variants.taxable=false` to map to `txcd_00000000` and verify exact Wasm net-line amounts reach Stripe Checkout. Refund the taxable line and exempt line separately, confirm zero tax reversal on the exempt line, and check verified versus estimated reversal classification. |
| PayPal Complete Payments | Validate the provided shipping address, capture once, then issue a partial refund. Check pending settlement, replay and recovery after a lost response. |
| Braintree | Exercise card, vault, manual capture, void, refund, recovery and webhooks. Complete the [PayPal Fastlane](../src/checkout/braintree-fastlane.test.ts) and Venmo client checks on the shop domain. |
| Adyen | Complete a Drop-in payment, verify notification HMAC, reject an altered delivery and reconcile a [refund](../src/payments/p3b-adyen.test.ts). |
| Avalara and Anrok | For [each engine](../src/tax/p5-tax-providers.test.ts), quote and commit a sale, then issue a credit memo (`ReturnInvoice` / credit transaction) for a refund. Match the provider tax to the order and credit. |

### Wave 2

V-A1 through V-A4 here cover Authorize.Net.

| Check | Confirm in sandbox |
| --- | --- |
| Braintree | Verify [Venmo purchase context and profile selection](../src/checkout/braintree-venmo.test.ts), then test [partial capture, void before settlement and refund after settlement](../src/payments/p3a-braintree.test.ts). |
| V-N1 | Direct Post returns a transaction ID and Query confirms the result. |
| V-N2 | Collect.js frames load under the shop's content security policy with a test key. |
| V-N3 | Simulate a lost response. Query by order ID before any retry and check duplicate handling. |
| V-N4 | Verify the signed nonce and raw body, deduplicate the event and reread the transaction. |
| V-A1 | Check JSON key order, invoice lookup, held decisions, unsettled voids and settled refunds. |
| V-A2 | Load AcceptUI without relaxing the content security policy. |
| V-A3 | Reuse a CIM profile and the original network transaction ID and amount for a recurring charge. |
| V-A4 | Verify a raw delivery with the hex-decoded signature key. Reject an altered body. |
| V-Z1 | Verify sandbox separation, GraphQL credentials, quote, order creation, guarantee and cancellation. |
| V-Z2 | Confirm webhook authentication before accepting notifications. Keep polling otherwise. |
| V-Z3 | Compare domestic and cross-border totals. Collect import tax once and check DAP disclosure on fallback. |
| V-Z4 | Expire a quote, recommit, then exercise refund, drawback and waiver on separate orders. |
| V-S1 | Check v3 authentication, decisions, guarantee status and claim support. |
| V-S2 | Verify a signed raw delivery and replay a case after team key rotation. |
| V-S3 | Check device fingerprint hosts against the shop's content security policy. |
| V-S4 | Confirm provider deletion of a test customer's data. |
| V-F1 | Submit a test transaction and compare the decision with a status lookup. |
| V-F2 | Verify signed delivery or use polling alone. |
| V-F3 | Check device script hosts against the shop's content security policy. |
| V-F4 | Confirm provider deletion of a test customer's data. |

### Wave 3

Use the [routing and tax ADR](payments-wave3-routing-tax-inclusive-adr.md) identifiers for this wave.

| Check | Confirm in sandbox |
| --- | --- |
| V-A1 | Test a vaulted token across two MIDs in one Braintree gateway. Check Adyen recurring details at merchant and company scope. |
| V-A2 | Check each adapter's `retryAfter` mapping for `processor_unavailable`, `try_again_later` and `issuer_unavailable`. |
| V-A3 | Verify Mastercard Merchant Advice Codes and Visa decline categories, stop codes, retry windows and caps across MIDs. Confirm both adapters expose the advice before enabling MIT cascading. |
| V-B1 | Send AvaTax `taxIncluded: true`. Check gross `lineAmount` and included `tax` on goods and shipping (`FR020100`). |
| V-B2 | Send Anrok `isTaxIncludedInAmount: true`. Verify that `taxAmountToCollect` equals included tax. |
| V-B3 | Cite Shopify's documented treatment of exempt buyers on inclusive stores. Record whether it strips tax or holds gross. |
| V-B4 | Verify Stripe `amount_total` equals gross. Compare session tax, calculation tax and line tax with per-line extraction and [fake Stripe](../tools/fake-stripe/src/tax.rs). |
| V-B5 | Before Option S, verify a known exempt buyer sees net in cart and checkout before session creation. Match each session line to that displayed net. |
