# Payments release runbook

## Adapter verification status

**Phase 1 launch scope:** **Stripe, Stripe Tax, PayPal Complete Payments, and Braintree** are enabled by default. All other payment, tax, landed-cost, and fraud BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara AvaTax, Anrok, Zonos DDP, Signifyd v3, and NoFraud) are **gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`** until live vendor sandbox traces are completed.

| Verification | Adapters |
| --- | --- |
| Phase 1 default (live sandbox verified / primary focus) | Stripe, Stripe Tax, PayPal Complete Payments (including governed refunds and persistent operations), Braintree (core card payments, vault, capture, void, refund and webhooks) |
| Experimental BYOK preview, gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1` (contract/fake-server tested, sandbox traces pending) | Adyen, NMI, Authorize.Net, Avalara AvaTax, Anrok, Signifyd v3, NoFraud, Zonos DDP |
| Shipping aggregators and fulfillment adapters (BYOK preview; contract/fake-server tested, merchant sandbox verification pending) | Live rates, labels, and tracking: EasyPost (also powers managed Archway Shipping), ShipEngine, and manual shop zones/rates (`shipping.rateProvider = "none"`). Fulfillment and 3PL sync: ShipStation (V1), ShipBob, and manual/stub fulfillment. Shippo is not implemented. |

### Phase 1 payment feature matrix

`src/checkout/start.ts` gates which checkout features each Phase 1 payment provider accepts:

| Provider | Supported in Phase 1 | Current limits |
| --- | --- | --- |
| Stripe | Full checkout flow: Stripe Tax, gift cards, store credit, subscriptions and selling plans, pre-order deposits and deferred balances, multi-currency, 3DS/SCA, Elements and hosted checkout, and Stripe Connect. | None of the fixed-price limits below apply. |
| PayPal Complete Payments | Fixed-price checkouts (shippable carts require a delivery address before payment), governed refunds, and persistent operations (`cm__provider_operations`). | Requires `taxProvider = "none"`, no gift cards, no store credit, no subscriptions or selling plans, no pre-order deferred balances, and no agent checkouts. |
| Braintree | Fixed-price checkouts (shippable carts require a delivery address before payment), card payments, vault, capture, void, governed refunds, and webhooks. | Same fixed-price limits as PayPal (no Stripe Tax or external tax providers, no gift cards, no store credit, no subscriptions or selling plans, no pre-order deferred balances, and no agent checkouts). Card checkouts are restricted to non-SCA US and CA markets (`embeddedMarket` in `src/checkout/start.ts`) until Braintree 3DS2 linkage is proven (`threeDSecureLinkageProven` is `false` in `src/payments/braintree-sdk.ts`). |

Run `pnpm verify:sandboxes` to check local settings. Add `--check` for read-only requests. Use sandbox accounts only. Anrok, Signifyd and NoFraud report reachability only. A successful request does not verify a payment flow.

Only `pnpm verify:sandboxes` reads these shipping environment variables. Use a sandbox key starting with `TEST_` for `SHIPENGINE_API_KEY` or `SHIPSTATION_API_KEY` and an EasyPost test key for `EASYPOST_API_KEY`. ShipBob requires `SHIPBOB_ENVIRONMENT=sandbox` and `SHIPBOB_ACCESS_TOKEN`.

The Commerce engine reads shipping credentials exclusively from [sealed per-shop settings](../src/shop/settings.ts) and never from the process environment. The fields are `shipping.shipengineApiKey`, `shipping.easypostApiKey`, `shipping.shipbobToken`, `shipping.shipstationApiKey` and `shipping.shipstationApiSecret`.

The [ShipStation sandbox](https://docs.shipstation.com/authentication) check covers V2 only. The engine's [V1 adapter](../src/fulfillment/adapters/shipstation.ts) uses a separate key and secret at `ssapi.shipstation.com`.

## Set up one shop

Set `ARCHWAY_SECRETS_KEY`, `ARCHWAY_PUBLIC_URL` and `CRON_SECRET`. Set `ARCHWAY_ALLOW_LIVE_PAYMENTS=0` for sandbox checks. To test or opt into experimental BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud), explicitly set `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`. Open Archway Commerce > **Settings > Payment provider credentials** (or call `PATCH /admin/v1/orgs/{orgId}/settings` and `POST /admin/v1/orgs/{orgId}/settings/secrets`) and save credentials per shop. The engine encrypts secrets in `cm__shop_secrets` and tracks merchant accounts in `cm__payment_merchant_accounts`.

At runtime (`createShopApp`), the engine reads payment, tax, landed-cost, fraud, and shipping settings strictly from per-shop database rows (`cm__shop_settings` and `cm__shop_secrets`) and does not fall back to `process.env`. In the single-shop Docker quickstart, `scripts/seed-mockshop.ts` seals unset `webhooks.signingKey` and `customer.secret` and writes unset demo URLs from `.env` into the demo shop when `ARCHWAY_SECRETS_KEY` is set, while payment provider credentials are still saved per shop in Admin or through the settings API. The environment variables in the table below are used by standalone CLI checks (`pnpm verify:sandboxes`), startup checks, and `settingsFromEnv()` test harnesses (`src/shop/settings.ts`). Use `sandbox` or `production` for environment fields except Adyen, which uses `test` or `live`.

| Provider | CLI verifier / `settingsFromEnv()` variables | Runtime [shop settings](../src/shop/settings-registry.ts) |
| --- | --- | --- |
| Stripe | `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PAYMENT_METHOD_CONFIGURATION`, `STRIPE_SETTLEMENT_CURRENCY` | `stripe.secretKey`, `stripe.publishableKey`, `stripe.webhookSecret`, `stripe.paymentMethodConfiguration`, `stripe.settlementCurrency` |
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
2. Copy the shop's webhook URLs from Admin. Check signed delivery and replay. Use the cron bearer token to call `/internal/cron/replay-stripe-events` every minute and `/internal/cron/sweep-checkouts` every five minutes.
3. Check the primary merchant account, currency and wallet selection. Under Taxes and duties, check warehouse countries, weights, HS codes and product origins. Exclude active tax registrations from DDP destinations. Choose the quote failure and refund policies.
4. Under Fraud protection, select one provider. Confirm that a review blocks shipping and that approval preserves any separate duty hold.
5. Record redacted evidence for each sandbox check. After release approval, use production credentials with matching labels and set `ARCHWAY_ALLOW_LIVE_PAYMENTS=1` only on the approved deployment. Verify the first order through fulfillment.

The [live payment guard](../src/payments/port.ts) checks `ARCHWAY_ALLOW_LIVE_STRIPE=1` for Stripe only when `ARCHWAY_ALLOW_LIVE_PAYMENTS` is unset. An explicit zero overrides the legacy switch.

Before changing fraud environments, finish pending reviews, select None and clear the old environment. Save the new key, then select its environment and provider.

After a Signifyd team API key rotation, webhooks signed with the retired key return `401`, so use polling or the governed [fraud override route `POST /admin/v1/orgs/{orgId}/fraud-evaluations/{id}/override`](../src/fraud/p7b.test.ts) for in-flight evaluations.

## Smart Multi-MID Routing and Acceptance (P8A)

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

## Tax-Inclusive Pricing (TAX-02 / P8B)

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
| Braintree | Core card, vault, capture, void, refund and webhook checks passed sandbox rehearsal. Complete the [PayPal Fastlane](../src/checkout/braintree-fastlane.test.ts) and Venmo client checks on the shop domain. |
| Adyen | Complete a Drop-in payment, verify notification HMAC, reject an altered delivery and reconcile a [refund](../src/payments/p3b-adyen.test.ts). |
| Avalara and Anrok | For [each engine](../src/tax/p5-tax-providers.test.ts), quote and commit a sale, then issue a credit memo (`ReturnInvoice` / credit transaction) for a refund (committed-sale void is not implemented — refunds use credit memos only). Match the provider tax to the order and credit. |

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
