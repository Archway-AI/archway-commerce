# Agents on the shopper side: ACP (Agentic Commerce Protocol)

Archway implements the Agentic Commerce Protocol (**ACP**), spec version **2026-04-17**, over REST JSON alongside its Storefront GraphQL and UCP surfaces. All three share one catalog, one pricing engine, one checkout core, and one database invariant checker.

## Sources read

Primary specs fetched and inspected directly:

* `agentic-commerce-protocol/agentic-commerce-protocol` (commit `7fdd78d`):
  * `spec/2026-04-17/openapi/openapi.agentic_checkout.yaml`
  * `spec/2026-04-17/openapi/openapi.delegate_payment.yaml`
  * `spec/2026-04-17/openapi/openapi.feed.yaml`
  * `spec/2026-04-17/json-schema/schema.agentic_checkout.json`
  * `spec/2026-04-17/json-schema/schema.delegate_payment.json`
  * `spec/2026-04-17/json-schema/schema.feed.json`
  * `rfcs/{rfc.agentic_checkout.md,rfc.delegate_payment.md,rfc.payment_handlers.md,rfc.discovery.md,rfc.product_feeds.md,rfc.discount_extension.md,rfc.orders.md}`
  * Earlier snapshots `spec/2026-01-30/` and `spec/2026-01-16/` for backwards-compatible payload parsing.
* Stripe Shared Payment Tokens documentation (`docs.stripe.com/agentic-commerce/protocol/shared-payment-tokens`) and Stripe public preview API version `2026-09-30.preview`.

## What is served

| Endpoint | Behaviour |
|---|---|
| `GET /.well-known/acp.json` | Discovery manifest matching `rfcs/rfc.discovery.md`. Publishes `protocol.version: "2026-04-17"`, `supported_versions`, `api_base_url`, checkout and delegated-payment capabilities, supported currencies and locales, and product feed URLs (`json`, `jsonl`, `csv`). |
| `GET /feeds/acp/products.json` | ACP `2026-04-17` `schema.feed.json` catalog (`metadata` + `products[]` with nested `variants[]`, minor-unit integer prices, UPPERCASE currency, `availability: { available, status }`). |
| `GET /feeds/acp/products.jsonl` | Same ACP `2026-04-17` product records, one JSON object per line (`application/x-ndjson`). Non-ACP platforms refuse `.jsonl` with 404. |
| `GET /feeds/acp/products.csv` | Flat one-row-per-variant CSV matching OpenAI Commerce Feed columns (`item_id`, `enable_search`, `enable_checkout`, decimal price with currency), omitting `inventory_quantity` so stock counts are never exposed. |
| `POST /api/acp/checkout_sessions` | Creates a checkout session (`201`). Validates items and stock before writing. |
| `GET /api/acp/checkout_sessions/:id` | Reads the current checkout session (`200`), or `404` if unknown or wrong key/shop. |
| `POST /api/acp/checkout_sessions/:id` | Updates lines, buyer, shipping address, selected fulfillment option, or discount codes (`200`). |
| `POST /api/acp/checkout_sessions/:id/complete` | Completes checkout using a delegated payment token (`spt_*`, `vt_*`, `pm_*`, or `tok_*`), returning `status: "completed"` and `order` (`200`), or declines cleanly (`400`, `code: "payment_declined"`) while releasing the stock hold. |
| `POST /api/acp/checkout_sessions/:id/cancel` | Cancels an open checkout session (`200`). Returns `405` if already completed or canceled. |
| `POST /api/acp/agentic_commerce/delegate_payment` | Contract-tested vault stub that mints a single-use `vt_*` token (`201`) bound to an allowance (`max_amount`, `currency`, `checkout_session_id`, `expires_at`) without storing raw card PAN or CVC. |

Code lives in `src/acp/` (`checkout.ts`, `delegated-payment.ts`, `routes.ts`) and `src/feed/` (`feed.ts`, `routes.ts`), wired into `src/checkout/agent.ts` and `src/checkout/core.ts`.

### Auth, headers, and idempotency

* Shop resolution on `/api/acp/*` uses `resolveByStorefrontToken` via `Authorization: Bearer <storefront-token>` (or `X-Shopify-Storefront-Access-Token`). Another shop's token cannot read or mutate a session (`404`).
* `API-Version` is checked on every `/api/acp/*` call. Supported versions are `2026-04-17`, `2026-01-30`, and `2026-01-16`; unknown versions return `400` (`unsupported_api_version`). The response echoes `API-Version` and `Request-Id`.
* `Idempotency-Key` is stored in `base.cm__agent_idempotency` keyed by `(org_id, scope, key)` with a SHA-256 hash of canonicalized JSON body. Replaying the same key with the same body returns the cached status and body with `Idempotent-Replayed: true`. Replaying with a different body returns `422` (`idempotency_conflict`). Concurrent in-flight reuse returns `409` (`idempotency_in_flight`). `scope` stores only the session UUID, and existing-session mutations (`update`, `complete`, `cancel`) redact the capability `cartKey` before caching (the 24-hour `POST /checkout_sessions` create cache retains the created response for safe create replay).
* `ACP-Agent-Profile` (or `Agent-Profile` / `X-Agent-Profile`), when supplied as an `https://` URL, is recorded on the checkout, order, and outbox events and is **never fetched**.

## One checkout core and order provenance

ACP checkout sessions sit on the same `src/checkout/agent.ts` and `src/checkout/core.ts` layer as UCP and browser checkout:

* Totals, discounts, shipping rates, tax, and inventory holds come from `writeCart`, `prepareCheckout`, `completeDirectSession`, and `releaseCheckout`.
* `src/acp/acp.test.ts` verifies totals parity against Storefront GraphQL `cartCreate`, inventory deduction, `orders/create` and `orders/paid` outbox events carrying `source: "acp"`, `source_name` and `agent_profile_url`, governed `cm.payment.refund`, governed `cm.order.cancel`, `continue_url` browser handoff, multi-shop isolation, and zero database invariant violations.

## Delegated payment: Stripe SPT and vault stub

ACP separates token minting from merchant settlement:

1. **Stripe Shared Payment Tokens (`spt_*`).** When `complete` receives an `spt_*` token, `StripePort.confirmPaymentIntent` sends `POST /v1/payment_intents` with `payment_method_data[shared_payment_granted_token]=spt_...`, `confirm=true`, `automatic_payment_methods[enabled]=true`, `automatic_payment_methods[allow_redirects]=never`, and `Stripe-Version: 2026-09-30.preview`. Because `stripe@23.2.0` does not yet type `shared_payment_granted_token`, `src/checkout/stripe.ts` passes the preview header explicitly and `src/checkout/checkout.test.ts` contract-tests the exact wire request against a local HTTP server. Live Stripe SPT keys were not present in this environment, so live Stripe network settlement was not run.
2. **Contract-tested vault stub (`vt_*`), test adapter only.** It exists only when `ARCHWAY_ACP_TEST_VAULT=1` is set on a server that runs Stripe in test mode (`CheckoutDeps.acpTestVault`). Without it the route answers `404`, discovery lists only `checkout`, and a `vt_*` token is not redeemed; a live Stripe key turns it off whatever the variable says. `POST /api/acp/agentic_commerce/delegate_payment` implements the ACP `2026-04-17` Delegate Payment contract for local and CI testing without a live PSP vault. It validates the allowance, mints a random `vt_test_*` token id, stores only the normalized session UUID (never the capability `cartKey`), `card_last4`, and `card_brand` (never raw PAN or CVC), and marks test cards ending `0002` or `0341` to decline. During checkout completion, `settleDelegatedPayment` atomically verifies expiry, currency, `max_amount >= totalMinor`, merchant and `checkout_session_id` binding, and single-use consumption in `base.cm__delegated_payment_tokens`, then confirms a Stripe test payment (`pm_card_visa`) through `StripePort.confirmPaymentIntent`.

## Spec disagreements and departures

1. **Missing `quantity` in ACP `2026-04-17` `Item` schema.** The published `2026-04-17` OpenAPI and JSON Schema renamed `items` to `line_items` and accidentally omitted `quantity` from the `Item` request object. We accept both `line_items` and `items` and default `quantity` to `1` when omitted.
2. **Payment instrument shape and token prefixes.** `2026-04-17` uses `capabilities.payment.handlers[]` and `payment_data.instrument.credential.token`, while `2026-01-30` / `2026-01-16` use `payment_provider` and `payment_data.token`. `rfc.payment_handlers.md` requires `^vt_`, whereas Stripe Shared Payment Tokens begin with `spt_`. We accept both request shapes and `spt_*`, `vt_*`, `pm_*`, and `tok_*` tokens.
3. **Fulfillment option selection shape.** `2026-04-17` uses flat `selected_fulfillment_options: [{ type: "shipping", option_id }]`, while `2026-01-16` nests `{ type: "shipping", shipping: { option_id } }`. We accept both.
4. **Currency casing split inside ACP.** ACP checkout sessions use lowercase ISO 4217 currency (`"cad"`), while ACP `schema.feed.json` uses UPPERCASE (`"CAD"`). We follow each schema's casing. Discount totals in ACP checkout are positive integers (unlike UCP's negative discount totals).
5. **Two feed formats.** ACP `2026-04-17` `schema.feed.json` nests variants under products with minor-unit integer prices and omits stock counts. OpenAI's Commerce Feed uses flat CSV rows with decimal prices and optional `inventory_quantity`. We serve ACP JSON/JSONL at `/feeds/acp/products.{json,jsonl}` and flat CSV at `/feeds/acp/products.csv`, omitting `inventory_quantity` everywhere so exact stock numbers never leak.
6. **No webhooks to external platforms.** ACP order lifecycle webhooks (`order_created`, `order_updated` signed with HMAC) require registering external platform callback URLs. Because this server does not make unconfigured outbound calls, order events are written to the shop's outbox (`orders/create`, `orders/paid`) with `source`, `source_name` and `agent_profile_url` for the shop's existing webhook dispatcher.

## Conformance

* Fixture suite `conformance/acp/run.ts`: **18/18 steps pass** across 5 fixtures (`01-discovery`, `02-feed`, `03-checkout-create-and-update`, `04-delegate-payment-and-complete`, `05-cancel-errors-and-idempotency`) against a server with Stripe test mode (or `FakeStripe`) configured. Fixture `04-delegate-payment-and-complete.json` requires Stripe to settle payment.
* Run against a live server with `ACP_URL=http://127.0.0.1:4738 pnpm conformance:acp`.
