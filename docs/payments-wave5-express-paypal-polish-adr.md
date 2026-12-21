# Payments Wave 5 | Direct PayPal, express checkout, dispute evidence, invoices and tipping

**Implemented on the Wave 5 branch through W5.4.3.** Production rollout and live provider verification remain separate.

## 0. Context and landing order

The baseline is `origin/m1/v1` at `07b25376` through `db/0864`. Waves 1-4 landed in PRs #265, #273, #280, #284, #286, #287, #291, #293, #294 and #299. Keep the [Wave 4](payments-wave4-connect-capture-3ds-adr.md) authorization, account routing and evidence rules.

- [x] **5A** Direct PayPal is the sixth gateway. Migration `0865` adds partner onboarding and seller routing.
- [x] **5B** Cart and PDP express APIs and Adyen checkout wallets use merchant eligibility settings.
- [x] **5C** Dispute evidence, Admin invoices and printable buyer receipts use stored order facts.
- [x] **5D** Migration `0866` adds tip columns, includes tips in checkout and order totals, and enforces untaxed order-level tip sales in the ledger. Apply it before enabling tipping.

**Non-goals.** Keep Square, Mollie and regional gateways pull-driven after launch. Omit both Stripe `application_fee_amount` and PayPal `payment_instruction.platform_fees` unless Console explicitly opts in to platform fees.

## 1. Track 5A | Direct PayPal Complete Payments (PPCP REST v2)

Keep Braintree for existing merchants. Offer standard PayPal Business accounts a 2-click "Connect PayPal" flow through Partner Referrals without Braintree underwriting. Show PayPal, Venmo and Pay-in-4 only where the merchant, buyer and transaction qualify.

### Partner configuration and onboarding

Enable onboarding only with `ARCHWAY_PAYPAL_PARTNER_ENABLED=1`. Require `PAYPAL_PARTNER_BN_CODE` and `PAYPAL_PARTNER_REDIRECT_URI`. Reject incomplete configuration for the selected mode. Never borrow credentials from the other mode. The rollout flag gates start and completion only. Existing partner routes continue servicing payments, refunds, webhooks, evidence and disconnects with their mode credentials. Sandbox onboarding leaves the primary and wallet selections unchanged.

| Setting | Test | Live |
| --- | --- | --- |
| Client ID | `PAYPAL_PARTNER_TEST_CLIENT_ID` | `PAYPAL_PARTNER_LIVE_CLIENT_ID` |
| Client secret | `PAYPAL_PARTNER_TEST_CLIENT_SECRET` | `PAYPAL_PARTNER_LIVE_CLIENT_SECRET` |
| Partner merchant | `PAYPAL_PARTNER_MERCHANT_ID_TEST` | `PAYPAL_PARTNER_MERCHANT_ID_LIVE` |
| Partner webhook | `PAYPAL_PARTNER_WEBHOOK_ID_TEST` | `PAYPAL_PARTNER_WEBHOOK_ID_LIVE` |

Cache OAuth2 client-credentials tokens server-side by mode and client ID. Refresh before expiry and share one refresh across concurrent requests. Send the BN code for partner attribution. Bind merchant calls to the connected seller.

| Governed action | Contract |
| --- | --- |
| `cm.payments.paypal_connect.start` | Bind single-use state to org, actor, mode, referral tracking ID and expiry. Create a Partner Referral and return its action URL. |
| `cm.payments.paypal_connect.complete` | Consume matching state once. Resolve the seller from PayPal by tracking ID and confirm consent and payment eligibility before linking the account. |
| `cm.payments.paypal_connect.verify` | Refresh seller permissions and capabilities. Stop new payments on loss of consent. |
| `cm.payments.paypal_connect.disconnect` | Disable new starts. Retain the original merchant and mode for reconciliation, refunds and disputes. |

### Persistence and grants

In `db/0865`, extend `cm_payment_account_provider_domain` with `'paypal'` and allow `'oauth_partner'` for `'paypal'` in `cm__payment_accounts_auth_mode_ck`. Follow Wave 4 `db/0862` for state, lookup and grants.

* Create `base.cm__paypal_connect_states` with `org_id`, `id`, `state_sha256`, `nonce_sha256`, `actor_key_id`, `live`, `return_origin`, `expires_at`, `consumed_at` and `created_at`. Enable and force tenant RLS and exclude the table from tenant exports.
* Add the `SECURITY DEFINER` lookup `base.cm_preorg_paypal_merchant(text, boolean)` for seller ID and live mode. Fix `search_path` to `pg_catalog, base, pg_temp`. Call `base.cm_require_all_rows` for both `base.cm__payment_accounts` and `base.cm__payment_merchant_accounts` before reading them. Reject ambiguous matches.
* Revoke public access to the table and public execution of the lookup. In the dynamic grant-list loop, grant each non-owner role with explicit `UPDATE` on `base.cm__gov_keys` the state table privileges `SELECT, INSERT, UPDATE, DELETE` and lookup `EXECUTE`. Add the lookup signature to both `db/activation/grant_app_role.sql` and `db/activation/revoke_public_lookups.sql`.

### Orders and reconciliation

* Create Orders v2 orders with `CAPTURE` or `AUTHORIZE`. After buyer approval, capture automatic orders or authorize manual orders. Use Payments v2 to capture or void an open authorization and issue full or partial refunds against the capture. Bound cumulative refunds by captured value.
* Pin each write to the original account, merchant, mode, amount and currency. Reuse the provider request ID on retries. Reconcile unknown outcomes before dispatching again.
* Submit seller evidence through Customer Disputes v1 under the owner-only evidence action. Page through Transaction Search for settlement. Match capture and refund IDs by merchant and currency and reconcile gross, fees and net once per transaction.

### PayPal webhooks

Reserve `POST /webhooks/paypal/partner{,/test,/live}` for Partner Referrals before matching `POST /webhooks/paypal/{orgId}` for BYOK shops. This mirrors the [Stripe Connect](payments-wave4-connect-capture-3ds-adr.md#connect-webhook-routing) split at `/webhooks/stripe/connect{,/test,/live}`. Keep PayPal out of `/webhooks/payments/:provider/:orgId` so `/webhooks/payments/paypal/{orgId}` continues to return 404.

1. Before any network call, validate all five transmission headers (`paypal-transmission-id`, `paypal-transmission-time`, `paypal-transmission-sig`, `paypal-cert-url` and `paypal-auth-algo`). Reject missing or malformed values and timestamps outside the configured replay freshness window.
2. Enforce the SSRF allowlist before any network call. Parse `paypal-cert-url` and reject any origin except exactly `https://api.paypal.com/` (live) or `https://api.sandbox.paypal.com/` (sandbox). Reject an origin that conflicts with a mode-specific route. Never fetch `PAYPAL-CERT-URL` directly in-process.
3. Delegate cryptographic signature verification exclusively to PayPal's `POST /v1/notifications/verify-webhook-signature` API with the transmission fields, event and registered org or partner webhook ID. Require `SUCCESS`. On the shared partner route derive mode from successful verification. Reject path, certificate origin, merchant or mode mismatches. Deduplicate verified events before updating payments or disputes.

## 2. Track 5B | Cart and product page express checkout

| Route | Contract |
| --- | --- |
| `GET /checkout/express/config` | Return eligible express wallets and public client settings for the shop, market and currency. Filter out alternative payment methods that cannot authorize separately when the shop requires manual capture. |
| `POST /checkout/express/quote` | Handle each shipping-address change in one fast round trip. Recompute shipping rates, discounts, tax through the configured engines, Zonos DDP and gift card allocation. Return selectable rates, itemized totals, currency and quote revision. |
| `POST /checkout/express/session` | Create or update a checkout from a cart token or PDP variant and quantity. Return the checkout reference, revision and provider handoff. Recheck stock, prices, shipping and wallet eligibility before confirmation. Preserve fraud checks and 3DS2. Reject stale revisions and require a new quote. |

Embed `express-embed.js` with a mount target and either cart or variant input. Load config, mount eligible buttons, forward wallet address and shipping changes to quote and apply only the latest response. Pass the accepted revision to session. On cancellation or ineligibility keep ordinary checkout available.

On `/checkout`, update `src/checkout/assets/providers/adyen.js` to mount eligible Apple Pay, Google Pay and PayPal express buttons in `#express-element`. Reuse checkout confirmation and handle additional actions before reporting success.

**Checkout page and express tax eligibility.** Express config screens the shop tax provider before offering wallets. It allows no provider tax or compatible Stripe Tax outside direct PayPal. Ordinary checkout evaluates the actual cart, including exemptions, gift tender and duties. Adyen on the page requires a fixed price with no provider tax. A wallet listed by config can still be refused at session creation.

## 3. Track 5C | Dispute evidence and printable orders

Extend governed, owner-only `cm.finance.dispute_evidence.submit`. Check the dispute deadline, provider capability and original account. Bind the idempotency key to the evidence digest. Record each accepted upload before the final call. Resume incomplete work without duplicating uploads. Mark evidence sent only after provider confirmation.

| Provider | Submission |
| --- | --- |
| Stripe | Keep the Wave 4 evidence upload and submission path. |
| Braintree | Call `disputes.addTextEvidence` and `disputes.addDocumentEvidence` as needed, then `disputes.finalize`. |
| Adyen | Use DisputeService v30 `/supplyDefenseDocument` for each required document, then `/defendDispute`. |

Serve standalone print-ready HTML at `GET /admin/v1/orgs/:orgId/orders/:idOrNumber/invoice` after checking org and order access. The status and thanks pages link to `GET /orders/status/:orgId/:legacyId/receipt` using the same signed grant, expiry, revocation epoch and failure limiter as the status page. Reuse the strict CSP from `pageCsp` in `src/fulfillment/packing-slip.ts` and the HTML sanitization and escaping pattern from `src/fulfillment/slip-html.ts`. Render stored lines, discounts, shipping, duties, tax, payments, refunds and balance in order currency. Show authorizations separately from paid amounts. Use browser print or save as PDF. Require no external PDF binary.

## 4. Track 5D | Checkout tipping

In `db/0866`, add `tip_minor bigint NOT NULL DEFAULT 0` to both `cm__checkouts` and `cm__orders`. On each table add `CHECK (tip_minor >= 0) NOT VALID`, then run a separate `VALIDATE CONSTRAINT`.

Default `checkout.tippingEnabled` to false. Store `checkout.tippingPresets` in basis points (for example `[500, 1000, 1500]`). Let the buyer decline. Reject nonzero tips when disabled.

The server validates the selected preset against the merchant's configured values, clamps it to `0..5000` bps and computes the tip on discounted merchandise in minor units. For custom tips, accept only a non-negative integer in minor units up to the server's configured cap. Always recompute the total server-side and refresh the checkout revision when the tip changes. Never trust a client-computed total.

For one-time purchases, send `tip: { bps: 1000 }`, `tip: { minor: "250" }` or zero to either express POST. The checkout form posts to `/checkouts/cn/:token/tip` with the cart key and replaces the old payment session. Presets round half up. Custom tips use the floor of the configured percentage, at most 50%. Rate quotes remain independent of the tip. The ledger placement command records an order-level `sale:tip` entry.

Keep tips outside the taxable base. Add the tip once to the total before gift card allocation. Copy it to the order and record it separately in the money ledger, Admin UI and invoice. Authorize or charge the remaining balance across Stripe, Braintree, Adyen, NMI, Authorize.Net and direct PayPal. Reconcile tip refunds against the original payment.

## 5. Live sandbox verification

Require human sign-off before live activation. Use sandbox accounts and test funds. Exercise live-mode refusal with fixtures.

| Gate | Scenario and pass condition |
| --- | --- |
| V-W5-PP1 | Connect a sandbox Business seller, verify eligibility and disconnect. Reject expired, replayed and cross-org callbacks. Confirm disconnect hides the wallet. |
| V-W5-PP2 | Approve an automatic order and retry capture. Find one capture. Refund part twice with distinct keys and reject a refund above the remainder. |
| V-W5-PP3 | Authorize two manual orders. Capture one and void the other. Verify only the captured order contributes paid value. |
| V-W5-PP4 | Reject a forged `paypal-cert-url` outside the allowlist and a stale transmission with zero outbound calls. Replay a signed seller event on org and partner routes. Apply it once and reject tampering and wrong mode. Submit sandbox dispute evidence and match capture, refund, fees and net to Transaction Search. |
| V-W5-EXP1 | Open a cart and a PDP in two markets. Switch to manual capture and verify unsupported wallets disappear from config and both pages. |
| V-W5-EXP2 | Change country twice with a discount and gift card. Compare the latest rates, tax, DDP and payable total with ordinary checkout. Reject the earlier quote and a sold-out variant. |
| V-W5-EXP3 | Complete Adyen Apple Pay, Google Pay and PayPal on supported devices. Cancel and retry a challenge where required. Confirm one order per successful payment and none on cancellation. |
| V-W5-DSP1 | Submit Braintree text and a document as owner. Retry after upload and verify one finalization. Deny staff before upload. |
| V-W5-DSP2 | Submit Adyen defense documents. Fail one upload and verify no defense call until retry succeeds. Confirm one defense and one sent timestamp. |
| V-W5-INV1 | Print a partially refunded order by ID, number and signed buyer link. Match ledger totals, escape markup and deny another org or invalid grant. |
| V-W5-TIP1 | Reject unconfigured presets and negative or over-cap custom tips. Ignore forged client totals. Check disabled and zero tips, then select 1000 bps on 10000 minor units across all six gateways. Confirm unchanged tax, a 1000-unit increase before tender, and matching capture, ledger, Admin and receipt totals. |
