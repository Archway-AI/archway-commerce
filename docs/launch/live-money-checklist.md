# Live-money launch checklist

Goal: take one Archway store from the preview to real money, in an order you can walk through.
The 6 December 2026 baseline covers `m1/v1` at `08c40b0` and used repository evidence only. Run the verification steps at go-live.

The multi-provider addendum at `112b7c93` updates the payment and tax checks below. **Phase 1 launch scope** enables **Stripe, Stripe Tax, PayPal Complete Payments, and Braintree** by default; all other BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud) are **gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`** until live vendor sandbox traces are completed. Use the [payments release runbook](../payments-release-runbook.md) for current provider setup, sandbox checks and rollback. Sections 3 through 14 retain the original baseline. For current checks, open the full `/checkout/{token}` link, inspect scripts under `/checkout-assets/` and read `ALLOW_HTTP` as `ARCHWAY_WEBHOOKS_ALLOW_HTTP`.

> **Production hardening status (2026-12-24):**
> - **B1 (Production deployment & durable storage):** Self-hosted production Compose (`deploy/production/docker-compose.production.yml`) now includes pass-through configuration for `ARCHWAY_CUSTOMER_SECRET`, `RESEND_WEBHOOK_SECRET`, S3-compatible media storage (`ARCHWAY_MEDIA_S3_PROXY` and `ARCHWAY_MEDIA_S3_PRIVATE_BUCKET` for private-bucket isolation), and image transforms alongside managed PostgreSQL 18 (`NOBYPASSRLS` runtime role, forced RLS, migrations through `0897`). Verify live host rollout and bucket round-trips in your operator deployment ledger before enabling real payments.
> - **B2 (Live payments):** Remains intentionally gated (`ARCHWAY_ALLOW_LIVE_PAYMENTS=0`) until Stripe live keys, webhook endpoint, and owner sign-off are completed.
> - **B3 (Tax):** Remains an owner decision before live money.
> - **B4 (Monitoring):** External uptime and edge-guard polling is wired via `.github/workflows/prod-health-poll.yml` (`scripts/prod-health-check.ts`, verifying `/health`, `/api/health`, and sealed `/internal/ops/health` 404). On-host deep health polling uses `scripts/health-poll.ts` (bundled into the engine container image; supports `--allow-unreconciled` prior to the first live-money reconciliation run). Both pollers and unhandled 5xx / `graphql.error` handlers (`src/ops/alerts.ts`, `src/ops/http.ts`) support rate-limited, zero-PII active alerting via `ARCHWAY_OPS_ALERT_WEBHOOK_URL` or `ARCHWAY_OPS_SLACK_BOT_TOKEN` + `ARCHWAY_OPS_SLACK_CHANNEL`. Only choosing and supplying the live alert destination remains an owner setup step (7.1, 7.9).
> - **§9.2 (Checkout policy links next to Pay button):** Implemented in `src/checkout/checkout-page.ts` (`#pay-policies`, linked to `#pay` via `aria-describedby="pay-policies"`, with dialog fallback in compact mode) and verified by `src/checkout/checkout-page.test.ts`.

## How to read this

| Mark | Meaning |
| --- | --- |
| **D** | A decision. Mike decides. Nothing to click yet. |
| **S** | A setup step. Mike, in a provider console (Stripe, Vercel, Neon, Doppler, DNS, Resend). |
| **E** | Engineering. We change code or scripts. |
| **BLOCKER** | Do not take real money until it is done. |

"Exists" cites `file:line` in this repository. "Not found" means I searched and found nothing. The storefront repository (`archway-shop`) is not in this checkout, so its items come from `docs/RUNBOOK.md` and are marked "from RUNBOOK".

Secrets are named, never shown. Every command below that needs one runs under `doppler run`, which puts it in the command's environment.

## The four launch gates

1. **B1. Production deployment & durable storage (implemented; verify per host).** Production Compose (`deploy/production/docker-compose.production.yml`), PostgreSQL 18 forced RLS (`NOBYPASSRLS`), S3 media storage, and scheduled store backups (`db/0897`) are implemented. Confirm host rollout, DNS/TLS, and restore drill for your target store before go-live (sections 4–6).
2. **B2. Live payments require approval (open until go-live).** Configure and verify the live webhook endpoint and secret first. Set `ARCHWAY_ALLOW_LIVE_PAYMENTS=1` only on the approved deployment. Stripe also accepts `ARCHWAY_ALLOW_LIVE_STRIPE=1` when the shared switch is unset. See section 1 and the [payments release runbook](../payments-release-runbook.md) for other payment providers, tax, delivered duty paid (DDP) and fraud checks.
3. **B3. Tax mode and live tax refund reversal (open per store).** `shops.tax_mode` defaults to `none` (`src/db/schema.ts:85`). If the store must collect tax, registrations and a live refund reversal check come first. If it will not, that is a written decision. Section 2.
4. **B4. Production monitoring & alert destination (pollers shipped; wire live recipient).** External uptime polling (`.github/workflows/prod-health-poll.yml`, `scripts/prod-health-check.ts`), on-host deep polling (`scripts/health-poll.ts`), and zero-PII rate-limited alerts (`src/ops/alerts.ts`) are implemented. Supply `ARCHWAY_OPS_ALERT_WEBHOOK_URL` or Slack alert credentials and confirm a test alert arrives (sections 7–8).

Legal pages (section 9) and the live smoke purchase (section 12) are required too. They are not listed above because they cannot be finished before B1 and B2.

---

## 1. Stripe live account

Live and test mode are separate in Stripe: keys, webhook endpoints, Radar rules, Apple Pay domains and payout settings do not carry over. Redo each in live mode.

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 1.1 | Account activation, business details, bank account for payouts | S | Not found in code. The sandbox account is `<stripe-sandbox-account-id>` (`docs/RUNBOOK.md:23`). | Complete activation in the Stripe dashboard (business type, representative, bank account). Confirm which Stripe account is the live one for this store. **Open question:** is it a new account or the existing one? | Dashboard shows "Charges enabled" and "Payouts enabled". `GET /v1/account` with the live key returns `charges_enabled: true`, `payouts_enabled: true`. |
| 1.2 | Statement descriptor | S | Not set in code: no `statement_descriptor` anywhere under `src/checkout/`. Stripe uses the account default. | Set the public business name and statement descriptor (and a short prefix) in Settings, Public details. | Make the live smoke purchase (section 12). The card statement line, or the Stripe dashboard payment page, shows it. |
| 1.3 | Live keys in secret store `prd` only | S | RUNBOOK uses secret store project `<secret-project>`, config `dev` only (`docs/RUNBOOK.md:28`, `:111`). No `prd` config is mentioned. | Create config `prd`. Put `STRIPE_SECRET_KEY` (a restricted key `rk_live_`, not the full secret, is better; see 1.4), `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET` there. Never in `dev`. | Verify three `STRIPE_*` names exist in the `prd` config. For `dev`, run `sh -c 'case "$STRIPE_SECRET_KEY" in sk_test_*) echo ok;; *) echo BAD;; esac'` with `dev` env loaded and expect `ok` (prints no key). |
| 1.4 | Restricted key permissions | S, **D** | The code calls: Checkout Sessions (create, retrieve, expire), Refunds (create, list), Coupons (create), Subscriptions (cancel, update), Tax settings and Tax registrations (read), Charges (read, for reconcile). See `src/checkout/stripe.ts:15-32`, `src/tax/status.ts:59`, `scripts/reconcile-stripe.ts`. | Decide: full secret key, or a restricted key with only those resources. A restricted key limits damage if leaked. Build it from the list in this row, then run the smoke test. | The smoke purchase and refund pass with the restricted key. `GET /admin/v1/orgs/:org/tax/stripe-status` answers `configured: true`. |
| 1.5 | The live-key guard (**B2**) | **D**, E | Prefer `ARCHWAY_ALLOW_LIVE_PAYMENTS=1` for all providers (`src/payments/port.ts`). The Stripe guard exported by `src/checkout/config.ts` accepts legacy `ARCHWAY_ALLOW_LIVE_STRIPE=1` only when `ARCHWAY_ALLOW_LIVE_PAYMENTS` is unset. | Mike approves live payments only for the production Vercel project and `prd` config. Never enable them in `dev`, preview or CI. | In `vercel env ls production`, check for `ARCHWAY_ALLOW_LIVE_PAYMENTS` and, if used, `ARCHWAY_ALLOW_LIVE_STRIPE`. Record names only. Never paste the table. Verify neither name appears in preview or development. |
| 1.6 | Live webhook endpoint | S, **BLOCKER** | Route `POST /webhooks/stripe/:orgId` (`src/webhooks/stripe.ts:231`). The signature is checked, then the event's `livemode` must equal the server's key mode (`:255`). The preview endpoint's nine events are in `docs/RUNBOOK.md:126-141` and `:510`. | In live mode, add an endpoint `https://<api host>/webhooks/stripe/<org uuid>`. Events: the nine in RUNBOOK 1.7 (`checkout.session.completed`, `.expired`, `.async_payment_succeeded`, `.async_payment_failed`, `payment_intent.payment_failed`, `payment_intent.succeeded`, `payment_intent.canceled` (the last two settle exchange charges), `charge.succeeded`, `charge.refunded`, `refund.updated`, `refund.failed`, `charge.refund.updated`) plus `charge.dispute.created`, `charge.dispute.updated`, and `charge.dispute.closed` (handled at `src/webhooks/stripe.ts:248-253`). Add `customer.subscription.created/updated/deleted`, `invoice.paid`, `invoice.payment_failed`, `invoice.payment_action_required`, `payment_method.attached/updated/detached` only if the store sells subscriptions (handled at `src/webhooks/stripe.ts:74-82`). Copy the signing secret to Doppler `prd` as `STRIPE_WEBHOOK_SECRET`. The preview's endpoint URL carries a Vercel bypass secret in its query; the live one must not. | In the dashboard, "Send test webhook" returns 200. `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<api host>/webhooks/stripe/<org uuid>` returns 400 (bad signature), not 404 or 503. A test-mode event sent to it returns 400 "event mode does not match" (`:255-258`). |
| 1.7 | Per-shop payment credentials | **D**, E | `ARCHWAY_SECRETS_KEY` protects encrypted credentials in `cm__shop_secrets`. `cm__payment_merchant_accounts` identifies merchant accounts. Phase 1 enables Stripe, Stripe Tax, PayPal Complete Payments, and Braintree by default; experimental BYOK adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud) require `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`. Smart Multi-MID Routing and TAX-02 Tax-Inclusive Pricing are supported. | Use the [payments release runbook](../payments-release-runbook.md) to configure each shop. A single shop can still launch with environment variables. | Verify signed webhook delivery for the intended shop and confirm the order uses its merchant account. |
| 1.8 | Disputes and chargebacks | **D**, S | Implemented: `src/webhooks/stripe.ts:248-253` handles `charge.dispute.created`, `charge.dispute.updated`, and `charge.dispute.closed` via `applyDispute`, records dispute transactions (`src/checkout/disputes.ts`), surfaces them under Admin Finance (`apps/admin/src/app/(admin)/finance/disputes/`), and queues the `staff_order_dispute_update` (`disputes/create`) staff email. | Decide who answers disputes (Admin Finance or Stripe dashboard) and ensure the live Stripe webhook subscribes to `charge.dispute.created`, `charge.dispute.updated`, and `charge.dispute.closed` (1.6). | A test dispute (card `4000000000000259` in test mode) is ingested by the webhook, appears in Admin Finance → Disputes, and sends the `staff_order_dispute_update` alert. |
| 1.9 | Radar rules | S, **D** | Not found in code. Radar runs on every charge by default. | Review Radar default rules. Decide on rules for the first week (for example block when CVC check fails, review above an amount). Turn on email alerts for "review". | Radar, Rules page shows the chosen rules. A test charge with `4100000000000019` (always blocked) is declined. |
| 1.10 | 3-D Secure | S | Not set in code: no `payment_method_options`, no `request_three_d_secure` under `src/checkout/`. Stripe applies 3DS by its own rules. The checkout page allows 3DS frames (`src/checkout/checkout-page.ts:70`, `:81`). | Decide whether to require 3DS on every card (Radar rule `request_3d_secure`) or leave it to Stripe. Leaving it is the common choice. | Test card `4000002500003155` asks for authentication on the live-mode page of a test run; in live mode, use the smoke purchase with a card that your bank challenges, or read the payment in the dashboard for `three_d_secure`. |
| 1.11 | Link on or hidden | **D**, S | The checkout page's CSP already allows Link (`src/checkout/checkout-page.ts:75`, `:81-83`). No code switch exists. On or off is a Stripe setting (Settings, Payment methods). | Decide. Link is on by default in Elements. Turn it off in the live payment-method configuration if hidden is wanted. | Open the checkout page (`/checkout`) in a private window. The Link option is shown or absent as decided. |
| 1.12 | Apple Pay and Google Pay | S, E | The API serves `/.well-known/apple-developer-merchantid-domain-association` from env `APPLE_PAY_DOMAIN_ASSOCIATION` (`src/hydrogen/routes.ts:104-107`); it answers 404 when unset. Google Pay needs no file. | Download the file in Stripe live (Settings, Payment methods, Apple Pay, add domain) and put its contents in Doppler `prd` as `APPLE_PAY_DOMAIN_ASSOCIATION`. Add the domain that serves the checkout page. **Open question:** the checkout page is on the API host (`ARCHWAY_PUBLIC_URL`), not the storefront host. Confirm which host(s) to register. | `curl -s -o /dev/null -w '%{http_code}\n' https://<checkout host>/.well-known/apple-developer-merchantid-domain-association` prints 200. Stripe shows the domain as "Verified". Open checkout on an iPhone with a card in Wallet: the Apple Pay button shows. |
| 1.13 | Payment methods | **D**, S | Elements mode shows the methods the Stripe configuration enables (no `payment_method_types` in code). The shop setting `stripe.paymentMethodConfiguration` (env `STRIPE_PAYMENT_METHOD_CONFIGURATION`) names a `pmc_` configuration that is sent on every Checkout Session (`src/checkout/start.ts`). | Decide which methods are on for live (cards, wallets, others). Fewer is safer for week one. **When switching from a test key to a live key, update or clear `stripe.paymentMethodConfiguration`.** A `pmc_` id belongs to one mode: a test-mode id sent with a live key makes Stripe refuse every Checkout Session. Set it to the live configuration's `pmc_` id, or clear it to use the account default. | Dashboard, Payment methods, live configuration matches the decision. The shop's `stripe.paymentMethodConfiguration` is empty or names a `pmc_` id from the live dashboard, and the smoke purchase (section 12) creates its session. |
| 1.14 | Settlement currency | **D**, S | Checkout accepts `CAD, USD, EUR, GBP, AUD, MXN, BRL, CHF, PLN, SEK, NOK, DKK` (`CHECKOUT_CURRENCIES` in `src/money/currencies.ts`). Adaptive Pricing is switched off on every session so the charge currency equals the cart currency (`:337-338`). | Decide the shop currency and which of those the store sells in. In Stripe, set the payout currency (bank account per currency). A charge in a currency without a matching bank account is converted at Stripe's rate and fee. | Dashboard, Settings, Payouts lists the currencies. The smoke purchase's balance transaction shows the expected currency. |
| 1.15 | Stripe API version and library | E | `stripe` 23.2.0 (`package.json`). | Pin the account's default API version to the library's in the dashboard (Developers, API version). | `stripe --version` and the dashboard's version page agree. |

## 2. Tax (Stripe Tax)

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 2.1 | Does the store collect tax? (**B3**) | **D** | `tax_mode` defaults to `none`. Select Stripe Tax, Avalara AvaTax or Anrok through `tax.provider`. TAX-02 uses `shops.prices_include_tax` by default. When a market applies, `market.tax_inclusive` overrides it even when `false` because the column is `NOT NULL DEFAULT false`. | Confirm collection obligations and pricing with an accountant. | Record the decision and check the effective setting for each launch market. |
| 2.2 | Registrations per jurisdiction | S | Read-only: the engine lists registrations (`src/tax/status.ts:59`, `GET /admin/v1/orgs/:org/tax/stripe-status`, `docs/pricing.md:39`). It never writes them: "registrations have no screen here" (`src/tax/status.ts:2`). | In Stripe Tax (live), register for each jurisdiction from 2.1. Set head office and a default product tax code and tax behavior. | `stripe-status` shows `settings.status: "active"`, `missingFields: []`, and one registration per jurisdiction with `status: "active"`. |
| 2.3 | Product tax codes | S, **D**, E | Each product may carry an optional provider tax code (`tax_code`, db/0883), set in Admin (Tax and shipping card), `POST`/`PATCH /products`, or the CSV `Tax Code` column. Stripe Tax receives it as `tax_code` (calculations and Checkout `product_data`), Avalara as the line `taxCode`, and Anrok as `productExternalId`. Empty means the provider account default. For TAX-02, Stripe Tax receives `tax_behavior: "inclusive"` or `tax_behavior: "exclusive"` according to the effective pricing setting. Avalara AvaTax uses `taxIncluded` and Anrok uses `isTaxIncludedInAmount`. | Check product classifications and defaults with the selected provider. | Test each product class and compare included tax and gross with the order. |
| 2.4 | Shipping tax | **D** | TAX-02 applies the same pricing basis to shipping. Stripe Tax uses `tax_behavior: "inclusive"` for inclusive shipping. Avalara and Anrok receive gross shipping on inclusive sales. | Confirm shipping taxability in each registered jurisdiction. | Check shipping tax against the provider quote and verify the charge includes it only once. |
| 2.5 | Turn the mode on | E, **D** | `PUT /admin/v1/orgs/:org/tax` is the governed action `cm.tax.set_mode`, level L1, queues `shop/update` (`docs/pricing.md:37`, `src/admin/pricing.ts:345-351`). | After 2.2, set `stripe_tax` through the admin route (an approver may be needed under governance). | `GET /admin/v1/orgs/:org/tax` returns `{"taxMode":"stripe_tax"}`. |
| 2.6 | Tax mismatch guard | E (exists) | An order whose Stripe total differs from the Archway total, or whose tax did not finish, is flagged for attention (`src/checkout/orders.ts:132-138`). | Nothing to build. Watch it: alert on `ordersWithAttention` rising (section 7). | `GET /internal/ops/health` shows `ordersWithAttention: 0` after the smoke purchase. |
| 2.7 | Verify refund tax reversal in live mode (**B3**) | S, E | [Stripe's tax reporting guide](https://docs.stripe.com/tax/reports#tax-calculations-recorded-in-reports) confirms that for Checkout Sessions with `automatic_tax[enabled]=true`, Stripe records a tax reversal on refund when the engine calls `POST /v1/refunds` (`src/orders/refund.ts`). For gift card checkouts, the engine records and reverses tax separately in `src/checkout/tax-sale.ts`. | At go-live, run the live-mode smoke refund with tax enabled (§12). In the Stripe Dashboard under Tax → Transactions, match the reversal to the original sale. If it is missing, keep B3 open and investigate. | The sale and full reversal appear in Stripe Tax and net to zero for the smoke order. |
| 2.8 | Tax reporting and filing | **D** | Not in scope of the engine. | Decide who files: Stripe Tax filing service, an accountant, or by hand from the Tax reports. | A named owner and a calendar date for the first filing. |

## 3. PCI scope

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 3.1 | Card data never touches our servers | E (exists) | The checkout page is Archway-rendered but card fields are Stripe Elements iframes. CSP allows only Stripe's script and frame hosts, plus Google Maps and Link, and sets `frame-ancestors 'none'` (`src/checkout/checkout-page.ts:80-101`, `:121`). Logs mask secret-like fields including `card`, `cvc` (`src/ops/log.ts` `SECRET_FIELD`). Hosted mode redirects to Stripe's own page (`CHECKOUT_UI=hosted`, `src/checkout/config.ts:51`). | Nothing to build. | `curl -sI https://<api host>/checkout/<a real checkout url>` shows a `content-security-policy` header with `js.stripe.com` and `frame-ancestors 'none'`. A saved HAR of a test payment shows card numbers go only to `api.stripe.com`/`js.stripe.com`. |
| 3.2 | SAQ-A assumptions to confirm | **D** | SAQ-A applies only when all payment pages are fully outsourced to Stripe. **Open question:** Stripe's guidance treats an Elements page that the merchant serves as SAQ-A-eligible only if the merchant's own page cannot be altered by an attacker. The checkout page loads Google Maps script (`src/checkout/checkout-page.ts:80`) and our own JS (`/assets`). That is more script than a pure redirect. | Mike confirms with Stripe (or a QSA) which SAQ applies: A, or A-EP for a merchant-served Elements page. If it is A-EP, either use `CHECKOUT_UI=hosted` for launch, or accept the larger questionnaire. Remove Google Maps from the CSP if address autocomplete is not needed. | The SAQ type is written in section 14. Stripe dashboard, Settings, Compliance, shows the questionnaire due. |
| 3.3 | PCI attestation | S | Not found. | Complete the questionnaire in the Stripe dashboard (Compliance) within Stripe's deadline. | Dashboard shows "Compliant" or a due date. |
| 3.4 | Page integrity | E | CSP exists on the checkout and thank-you pages (`src/checkout/csp.test.ts` covers it). The storefront's headers are in the other repository: not checked. | Confirm the storefront sets a CSP, and that no third-party tag manager runs on the checkout host. Pixels run server side (`src/serverevents/adapters.ts:73-75`). | `curl -sI https://<storefront>/` shows the headers; storefront repo review (not done here). |

## 4. Domains, DNS and email (**B1** starts here)

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 4.1 | Choose the hostnames | **D** | Preview aliases are `<api-preview-host>` and `<storefront-preview-host>` (`docs/RUNBOOK.md:431-434`). The checkout link is built from `ARCHWAY_PUBLIC_URL` (`src/checkout/config.ts:42`); the thank-you and cart return links use `ARCHWAY_STOREFRONT_URL` (`:50`). A `/checkout` request on the API redirects to the storefront (`src/hydrogen/routes.ts:96`). | Decide: storefront `www.<domain>`, API `api.<domain>` (this also serves checkout and thank-you). Decide whether checkout moves to a `checkout.<domain>` alias of the API. | The list of three hostnames is written in section 14. |
| 4.2 | DNS records and TLS | S | Not found: no DNS config in the repository. | Add the records Vercel asks for. Add each domain to its Vercel project. | `dig +short www.<domain>` and `dig +short api.<domain>` return Vercel targets. `curl -sI https://api.<domain>/health` returns 200 with a valid certificate. |
| 4.3 | `ARCHWAY_PUBLIC_URL` and the environment tag | S, E (exists) | Every Stripe session and payment carries `archway_env` and `archway_host` (`src/checkout/environment.ts:16-33`). Events that name another host are processed only if the order is in this database (`src/webhooks/stripe.ts:264-277`). Changing the public URL later is tolerated for open sessions, but reconcile filters by host. | Set `ARCHWAY_PUBLIC_URL` to the final API host before the first live payment. Set `ARCHWAY_ENV=production` or rely on `VERCEL_ENV=production` (`src/checkout/environment.ts:20-26`). | Create a checkout; its Stripe session metadata shows `archway_env: production` and the final host. |
| 4.4 | Email sending domain (Resend) | S | Provider code: `EMAIL_PROVIDER=resend` needs `RESEND_API_KEY` and `EMAIL_FROM` (`src/email/config.ts:54-71`). RUNBOOK: "A Resend key for this app is not in Doppler yet" (`docs/RUNBOOK.md:213`). Outside production, mail goes only to an allowlist (`src/email/config.ts:77`); in production the allowlist is off. | Verify the sending domain in Resend. Add the DNS records Resend lists: SPF (TXT), DKIM (CNAME or TXT), and a DMARC record `_dmarc.<domain>` (start with `p=none` and a `rua` mailbox, move to `quarantine` after two clean weeks). Create a sending-only Resend key for Commerce in Doppler `prd`. Set `EMAIL_PROVIDER=resend`, `EMAIL_FROM`. | Resend dashboard shows the domain "Verified". `dig +short TXT <domain>` shows one SPF record. `dig +short TXT _dmarc.<domain>` shows the DMARC record. Send the smoke order's confirmation and read its headers: `spf=pass`, `dkim=pass`, `dmarc=pass`. |
| 4.5 | SES fallback | S, E | Not found. The email layer has transports `log`, `smtp`, `resend` (`src/email/config.ts:54-66`). SES works today as an SMTP provider through `EMAIL_PROVIDER=smtp` with SES SMTP credentials, but there is no automatic failover. | Decide whether a fallback is wanted at launch. If yes: verify the domain in SES, get out of the SES sandbox, store SMTP credentials in `prd`, and keep the switch a manual env change. Automatic failover is engineering. | Send one test through SES SMTP in a preview. The row in the email outbox ends `delivered`. |
| 4.6 | Bounces and complaints | E, S | Done in code (db/0884): `POST /webhooks/email/resend/:shop` (Svix-signed, secret `email.resendWebhookSecret`) and `POST /webhooks/email/ses/:shop` (`X-Archway-Email-Signature`, secret `email.sesWebhookSecret`) suppress hard-bounced and complaining addresses; `deliverEmails` skips them. Register the webhook in Resend before launch. | Resend dashboard, Webhooks; `GET /admin/v1/orgs/:orgId/email/suppressions`. | Resend dashboard, Emails, filter "bounced". |
| 4.7 | Customer-facing sender name and reply-to | **D** | `EMAIL_FROM` is a single env value (`src/email/config.ts:71`). | Decide the display name and a real reply mailbox. | The smoke order's email shows the right From and a Reply-To that someone reads. |

## 5. Vercel production projects and environment variables

There is only a preview project today (`docs/RUNBOOK.md:426-434`). Vercel Cron runs on production deployments only (`.github/workflows/preview-cron.yml:2`).

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 5.1 | Production deployment of the API | S, **BLOCKER (B1)** | One function; `src/server.ts` exports `fetch` (`src/server.ts:166-190`). Projects `<api-project>` and `<storefront-project>` in team `<vercel-team>`. | Decide: promote the existing projects to production (the production branch and domain), or create new `-prod` projects. Production deploys need the owner's go-ahead (`docs/RUNBOOK.md:21`). Production Deployment Protection must not block Stripe or the shopper: keep protection on preview only. | `vercel ls --prod` lists a ready deployment. `curl -s https://api.<domain>/health` returns 200 without a bypass header. |
| 5.2 | Production environment variables, API | S | See the table below. | Set each with `vercel env add NAME production` (value on stdin, never as an argument). | `vercel env ls production` lists every required name. Then `GET /internal/ops/health` with the cron secret returns counts (proves `DATABASE_URL` and `CRON_SECRET`). |
| 5.3 | Production environment variables, storefront | S | From RUNBOOK (`docs/RUNBOOK.md:511-512`): `NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN` (the API origin with `https://`), `NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN`, `NEXT_PUBLIC_SHOPIFY_SHOP_ID`, `SHOPIFY_WEBHOOK_SECRET`, `ARCHWAY_API_PROTECTION_BYPASS` (preview only). **Not checked in code**: the storefront repository is not in this checkout. | Set the first four for production. Do not set the bypass name in production. The storefront access token for production must not be the demo value `prototype-not-a-secret` (`docs/RUNBOOK.md:109`). | The storefront loads products from the API host. `seed` token is not accepted: `curl` the GraphQL endpoint with `prototype-not-a-secret` returns an authorization error. |
| 5.4 | Function limits | E | `DATABASE_POOL_MAX` defaults to 3 per instance (`src/server.ts:170`). Checkout close is time-budgeted (`CLOSE_BUDGET_MS`, `src/webhooks/stripe.ts:216`). No `maxDuration` in `vercel.json`. | Set the function region next to the Neon region. Keep `maxDuration` high enough for webhook work. **Open question:** the current limit and region. | `vercel inspect` shows region = Neon region. Webhook p95 (section 11) is below the limit. |

### Every variable the engine reads (API project)

From `grep` of `src/`, `scripts/`, `packages/mcp/` on this base. "Req" means required in production for the launch store.

| Name | Req | Read at | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | `src/server.ts:157,174` | Neon pooled string; the app connects with it. |
| `DATABASE_URL_UNPOOLED` | yes (migrations) | `scripts/db-migrate-remote.ts:20` | Direct string for migrations (advisory lock). |
| `DATABASE_POOL_MAX` | no (3) | `src/server.ts:170` | Pool size per function instance. |
| `DATABASE_STATEMENT_TIMEOUT_MS`, `DATABASE_LOCK_TIMEOUT_MS`, `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` | no | `src/db/client.ts:31` | Per-session timeouts. |
| `STRIPE_SECRET_KEY` | yes | `src/checkout/config.ts:41,44` | Live key. Guarded (1.5). |
| `STRIPE_PUBLISHABLE_KEY` | yes (Elements mode) | `src/checkout/config.ts:52` | Stripe.js on the checkout page. |
| `STRIPE_WEBHOOK_SECRET` | yes | `src/checkout/config.ts:40` | Signing secret of the live endpoint. |
| `STRIPE_PAYMENT_METHOD_CONFIGURATION` | no | `src/shop/settings.ts` | Default for the shop setting `stripe.paymentMethodConfiguration`. A `pmc_` id is per mode: use the live configuration's id or leave it unset (1.13). |
| `ARCHWAY_ALLOW_LIVE_STRIPE` | yes, once | `src/checkout/config.ts:34` | Lets a live key start (B2). |
| `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS` | no (`0`) | Phase 1 adapter gate | Opt-in flag (`1`) required to enable experimental BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud). Leave unset/0 in Phase 1 (Stripe, Stripe Tax, PayPal Complete Payments, and Braintree remain available). |
| `ARCHWAY_PUBLIC_URL` | yes | `src/checkout/config.ts:42`, `src/cart/resolvers.ts:205`, `src/email/config.ts:78`, `src/webhooks/outbox.ts:47` | Public API origin: checkout links, tag host. Default is localhost. |
| `ARCHWAY_STOREFRONT_URL` | yes | `src/checkout/config.ts:50`, `src/customer/config.ts:37`, `src/email/config.ts:79` | Where shoppers return to. |
| `STOREFRONT_ORIGIN` | yes | `src/content/common.ts:7`, `src/catalog/resolvers.ts:30` | Storefront origin used in content, product and sitemap URLs. No default outside a developer's machine. A shop may store it per shop (`urls.storefrontOrigin`), so a deployment without it starts and logs `config.env_recommended_missing`; a live one refuses it only when it is set to something that is not http(s) or names a loopback host (`src/ops/env-check.ts`). |
| `ARCHWAY_ENV`, `VERCEL_ENV` | auto | `src/checkout/environment.ts:21-24` | Environment name. `VERCEL_ENV` is set by Vercel. |
| `CHECKOUT_UI` | no | `src/checkout/config.ts:51` | `elements` (default) or `hosted`. |
| `CHECKOUT_SHIPPING_COUNTRIES` | yes | `src/checkout/config.ts:53` | Countries the checkout ships to; defaults to the shop's own. |
| `ARCHWAY_ADMIN_TOKEN` | yes | `src/admin/routes.ts:56` | Admin API and orders page. |
| `CRON_SECRET` | yes | `src/ops/cron.ts:8`, `src/ops/routes.ts`, `src/webhooks/outbox.ts:169` | Bearer for every `/internal/...` route. Vercel Cron sends it itself. |
| `ARCHWAY_STOREFRONT_WEBHOOK_URL` | for storefront hooks | `src/webhooks/outbox.ts:44` | Where the outbox posts storefront events. |
| `SHOPIFY_WEBHOOK_SECRET` | for storefront hooks | `src/webhooks/outbox.ts:45` | Signs those posts; same value on the storefront. |
| `ARCHWAY_SHOP_DOMAIN` | no | `src/webhooks/outbox.ts:47` | Defaults to the public URL's host. |
| `ARCHWAY_STOREFRONT_PROTECTION_BYPASS` | no (preview only) | `src/webhooks/outbox.ts:46` | Do not set in production. |
| `ARCHWAY_WEBHOOK_KEY`, `ARCHWAY_WEBHOOKS_ALLOW_HTTP` | no | `src/events/webhooks.ts:47-48` | Signing key for outgoing app webhooks. Never set `ALLOW_HTTP` in production. |
| `ARCHWAY_CUSTOMER_SECRET` | yes (customer accounts and status links) | `src/customer/config.ts:29`, `src/email/config.ts:80` | At least 32 characters or the feature is off. |
| `ARCHWAY_SHOP_ORG_ID` | no | `src/shop/resolve.ts` | Development-only shop override. |
| `ARCHWAY_GOVERNANCE`, `BASE_API_URL`, `BASE_AGENT_KEY` | decide | `src/governance/runtime.ts:17-24` | Governance mode (`standalone` by default). **Open question:** which mode runs in production, and the Base target must be production, never the preview. |
| `EMAIL_PROVIDER`, `EMAIL_FROM`, `RESEND_API_KEY` | yes | `src/email/config.ts:54-71` | Email. Default `log` sends nothing. |
| `EMAIL_ALLOWED_RECIPIENTS` | no | `src/email/config.ts:77` | Ignored in production. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `SMTP_PASSWORD` | fallback | `src/email/config.ts:60-65` | SES or other SMTP fallback. |
| `APPLE_PAY_DOMAIN_ASSOCIATION` | yes (Apple Pay) | `src/hydrogen/routes.ts:37` | File body for Apple Pay domain check. |
| `ABANDONED_CHECKOUT_AFTER_HOURS` | no | `src/abandoned/config.ts:14` | Turns on abandoned-checkout reminders (1 to 168). Unset means off. **D:** on or off at launch. |
| `META_PIXEL_ID`, `META_CAPI_TOKEN`, `TIKTOK_PIXEL_CODE`, `TIKTOK_EVENTS_TOKEN`, `GA4_MEASUREMENT_ID`, `GA4_API_SECRET`, `SEGMENT_WRITE_KEY` | no | `src/serverevents/adapters.ts:73-75` and GA4 | Server-side analytics. Each adapter turns on only when its pair is set. Nothing is sent until `SERVER_EVENTS_LIVE=1` (`SERVER_EVENTS_DRY_RUN=1` turns it off again; `src/serverevents/port.ts`). |
| `PORT` | no | `src/server.ts:161` | Local only. |
| Used only by scripts or tests, never set on Vercel | | | `ARCHWAY_ORG_ID`, `ARCHWAY_API_URL`, `ARCHWAY_AGENT_KEY`, `ARCHWAY_MCP_*`, `ARCHWAY_TIMEOUT_MS` (operator MCP package), `PRESSURE_PORT`, `ENGINE_URL`, `EVENTS_*`, `SHOPIFY_EVENTS_*`, `VERCEL_AUTOMATION_BYPASS_SECRET_API`, `E2E_TLS_*`, `CI`. |

The Neon integration also adds `POSTGRES_*`, `PG*`, `NEON_*` and `AWS_*` (`docs/RUNBOOK.md:508`). The app does not read them.

A live deployment checks its environment at start (`src/ops/env-check.ts`, `docs/RUNBOOK.md` 6, Start-up check). It refuses to start, naming every problem, only while `ARCHWAY_SECRETS_KEY` or `CRON_SECRET` is missing, or while a value the operator set is wrong: `ARCHWAY_PUBLIC_URL`, `ARCHWAY_STOREFRONT_URL` or `STOREFRONT_ORIGIN` not http(s) or a loopback host. A shop may store its addresses, email provider, customer signing secret and Stripe signing secret in its own settings, which the check cannot see. Startup logs one `config.env_recommended_missing` line at error level for missing addresses, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `ARCHWAY_ADMIN_TOKEN` or `ARCHWAY_CUSTOMER_SECRET`. It also warns if the trimmed customer secret is shorter than 32 characters or `EMAIL_PROVIDER` is missing or selects anything other than Resend or SMTP. Scripts and CI can use shop owner keys in place of the admin token. For Resend or SMTP, startup also warns if `EMAIL_FROM` is missing. Resend needs `RESEND_API_KEY`. SMTP needs `SMTP_HOST` and warns if only one of `SMTP_USER` and `SMTP_PASSWORD` is set. The optional storefront webhook triggers a warning only when exactly one of `ARCHWAY_STOREFRONT_WEBHOOK_URL` and `SHOPIFY_WEBHOOK_SECRET` is set. Live for this check means a live Stripe key, `VERCEL_ENV=production`, or no `VERCEL_ENV` and `NODE_ENV=production`. A preview, a Vercel preview with `NODE_ENV=production` included, is never refused: it starts and logs at error level. Before launch, confirm that every shop stores what the line names, or set it, with `vercel env ls production`, the shop's settings page and the smoke purchase.

## 6. Neon production database

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 6.1 | Production project and branch | S | A preview database on Neon. No production plan is in this repository. | Create a separate Neon project for production (not a branch of the preview). Same Postgres major as the preview (18). Region next to the Vercel function. | `psql "$DATABASE_URL_UNPOOLED" -Atc 'select version()'` shows the expected major. |
| 6.2 | Connection pooling | S, E (exists) | The app expects the pooled endpoint (`src/server.ts:168-170`). The migrator refuses a `-pooler` host (`docs/migrations.md:19`, `scripts/lib/migrate.ts`). | Put the pooled string in `DATABASE_URL` and the direct one in `DATABASE_URL_UNPOOLED` (both in Vercel production; the second only for migrations). | `node scripts/db-migrate-remote.ts ... --dry-run` against the pooled string refuses. The unpooled one prints `target ok`. |
| 6.3 | Migration procedure with the ledger rules | E (exists), S | `docs/migrations.md` and `docs/RUNBOOK.md:513-533`. Ledger `base.cm__schema_migrations`; hash check, order check, advisory lock, `--dry-run`, `--expect-db`, `--expect-host`. Migrations `0000` to `0017` exist in `db/`. | First production run: `--dry-run`, then apply without `--seed` (never seed production: `--seed` overwrites demo catalog edits, `docs/migrations.md:22`). Code that reads a table goes out after that table's migration (`docs/migrations.md:27-31`). | `select count(*) from base.cm__schema_migrations` equals the number of files in `db/` (18). A second run applies nothing. |
| 6.4 | Seed data | **D** | `pnpm seed` loads the public mock.shop catalog (`docs/RUNBOOK.md:101`) and the demo storefront token. | Do not seed production. Load the real catalog through the import route (`src/importer/routes.ts`) or admin writes. Create the real shop row, org id and storefront token. **Open question:** the exact procedure to create the production org and first admin key is not documented (`scripts/gov-keys.ts` makes governance keys). | `select count(*) from base.cm__products` matches the real catalog; no mock.shop handles remain. |
| 6.5 | Backups and point-in-time restore | S | Not found in the repository. Depends on the Neon plan. | Check the Neon plan's history retention window. Set it to the longest the plan allows. | Neon console, Settings, Restore window shows the number of days. |
| 6.6 | Restore drill | S | The PostgreSQL 18.7 baseline drill on 2026-12-20 covered 197 base tables and 189/189 tables with forced RLS. `pg_dump -Fc` took 136 ms (1.29 MB) and `pg_restore` took 640 ms. `pg_basebackup -X stream` took 422 ms and the restored cluster booted. `pnpm invariants` reported 0 violations after each restore. | After B1 provisioning, run a production Neon point-in-time restore (PITR) into a new branch from 10 minutes earlier. Run the read-only checks against that branch. | `DATABASE_URL=<restored branch> node scripts/check-invariants.ts` prints 0 violations. Record the restore time in section 14. |
| 6.7 | Read replica | **D** | Not found. The app has one `DATABASE_URL` and no read/write split. | Not needed for launch. Do not add one without code to route reads. Reports run on the primary. | Decision "no replica at launch" in section 14. |
| 6.8 | Append-only tables and erasure | E (exists) | `cm__inventory_adjustments`, `cm__order_lines`, `cm__order_discounts`, `cm__payment_transactions` refuse UPDATE, DELETE and TRUNCATE (`docs/migrations.md:25`). Tenant erasure is a deliberate owner step. | Nothing at launch. Record who holds the table-owner credential. | Not applicable. |
| 6.9 | Database access | S | One role `postgres` locally. | Production app role should not be the table owner if Neon allows it; the owner credential stays in Doppler `prd` only for migrations. **Open question:** does the app need owner rights today? (Not checked.) | `\du` in `psql` shows the roles. |

## 7. Monitoring and alerting (**B4**)

What exists today:

- Structured JSON logs, one line each, with emails masked and secrets stripped (`src/ops/log.ts`). Errors are logged server-side and never returned (`src/server.ts:96`, `src/ops/http.ts`).
- `GET /internal/ops/health` (bearer `CRON_SECRET`) reads order, checkout, provider event, outbox, reconciliation, and payment failure counts in one query. See the [health count reference](../RUNBOOK.md#recovery).
- `.github/workflows/health-poll.yml` runs `scripts/health-poll.ts` against the preview every five minutes and on manual dispatch. A failed run shows the breached rules or the request failure. The same script can run from cron.
- `.github/workflows/preview-cron.yml`: a GitHub job, every 30 minutes, that calls the cron routes and fails when a call is not 2xx, the sweep lists a paid checkout with no order, or delivery reports failures (`docs/RUNBOOK.md:604-612`). It targets the **preview** (`PREVIEW_API_URL`).
- `scripts/reconcile-stripe.ts`, `scripts/check-invariants.ts`, `scripts/replay-stripe-events.ts`, `scripts/recover-checkout.ts`: manual tools.

| # | Gap | Type | Do | Verify |
| --- | --- | --- | --- | --- |
| 7.1 | Error tracking (unhandled exceptions, 5xx) | S, E | Not found: no Sentry or equivalent in `package.json`. Add one (a Sentry connector exists in this workspace but is not signed in), or use Vercel log drains. Alert on any `http.error` log line (`src/server.ts:188`). | Throw a test error on a preview; the alert reaches a named person within 5 minutes. |
| 7.2 | Health poller | S | The preview workflow calls `/internal/ops/health` with the cron bearer. It alerts on nonzero stale events, exhausted outbox rows, expired open checkouts, cancelled orders with refunds owed, or reconcile differences. It also alerts when the outbox age exceeds 600 seconds, the last completed reconcile is missing or more than 36 hours old, or attention exceeds its baseline. Set the optional hourly decline limit in the poller. Configure the preview inputs, then schedule the poller for production and connect it to the paging channel in 7.9. See the [poller configuration](../RUNBOOK.md#recovery). | Insert a stale test row in a preview database. Run the workflow and verify it fails with a stale event alert. |
| 7.3 | Webhook failure alert | S | Failed Stripe events are kept with their error (`src/webhooks/stripe.ts:211-215`) and counted as stale after 10 minutes (7.2). Also enable Stripe's own "webhook endpoint failing" email (Developers, Webhooks). | Return a 500 from the preview endpoint on purpose and see both alerts. |
| 7.4 | Outbox backlog | S | `undeliveredOutboxRows` includes all undelivered rows. `oldestUndeliveredOutboxAgeSeconds` measures the oldest undelivered row with attempts left. The poller alerts above 600 seconds and also alerts on exhausted rows. | Leave an eligible undelivered test row more than 10 minutes old in a preview database. Verify the poller reports the age. |
| 7.5 | Stripe reconciliation drift | S | The reconcile job logs each difference at error level and reports `reconcileDifferences` and `lastReconcileAt` on the health route (8.3). The poller checks both fields. | Insert a wrong amount in a preview order and run reconciliation. Verify the poller alerts. |
| 7.6 | Payment failures | S | The webhook records `payment_intent.payment_failed` attempts and queues `checkouts/payment_failed`. The health route reports `paymentDeclinesLastHour` and `paymentDeclinesLast24h`. Set an hourly alert limit in the poller when the expected volume is known. Use Stripe's dashboard and an alert for the failed payment rate. Subscribe an app to `checkouts/payment_failed` for per-shop detail. | Decline a test card on a preview. Verify one attempt and one event appear and both counts rise by one. |
| 7.7 | Cron execution alert | S | The health poll fails if the route is unreachable or returns a non-2xx response. Its backlog and reconcile rules detect stalled work. Add a log alert for missed `outbox/deliver` calls to detect a stopped cron when its queue is empty. | Verify a failed health request fails the preview workflow. Pause an outbox cron on a preview with pending deliveries and verify the age alert. |
| 7.8 | Uptime of storefront, API and checkout | S | `GET /health` exists (`docs/RUNBOOK.md:116`). | Monitor `https://api.<domain>/health`, the storefront home, and `https://api.<domain>/checkout/...` (a stable test checkout). | Monitor shows green; stop the API and see red. |
| 7.9 | Who is paged | **D** | Not found. | Name the on-call person and the channel. | A test alert reaches that person. |

## 8. Reconciliation and crons

### Crons (`vercel.json`)

| Route | Schedule | Handler | Bearer |
| --- | --- | --- | --- |
| `/internal/cron/sweep-checkouts` | every 5 min | `src/ops/cron.ts:21` | `CRON_SECRET` |
| `/internal/cron/sweep-tax` | every 15 min | `src/ops/cron.ts` | `CRON_SECRET` |
| `/internal/cron/reconcile-stripe` | hourly at minute 17 UTC | `src/ops/cron.ts`, `src/ops/reconcile-job.ts` | `CRON_SECRET` |
| `/internal/outbox/deliver` | every minute | `src/webhooks/outbox.ts:174` | `CRON_SECRET` |
| `/internal/email/deliver` | every minute | `src/email/deliver.ts:219` | `CRON_SECRET` |
| `/internal/abandoned/queue` | every 15 min | `src/abandoned/routes.ts:11` | `CRON_SECRET` |
| `/internal/webhooks/deliver` | every minute | `src/events/routes.ts:59` | `CRON_SECRET` |
| `/internal/serverevents/dispatch` | every minute | `src/serverevents` | `CRON_SECRET` |

The preview scheduler calls all of these routes, including `/internal/webhooks/deliver` and `/internal/abandoned/queue` (`.github/scripts/preview-cron.sh`).

| # | Item | Type | Do | Verify |
| --- | --- | --- | --- | --- |
| 8.0 | Cron plan limit | S | Vercel's plan limits cron count and frequency. Per-minute jobs need a plan that allows them. **Open question:** the current plan. | Vercel project, Cron tab lists all eight as "Active" after the production deploy. |
| 8.1 | Verify each cron in production | S | After the first production deploy, check each route ran: Vercel, Cron tab, "View logs". | For each route, the last run shows status 200 within its period. `curl -s -H "authorization: Bearer $CRON_SECRET" https://api.<domain>/internal/cron/sweep-checkouts` (under `doppler run -c prd`) returns `{"released":0,"closed":0,"paid":[],"unresolved":0}`. |
| 8.2 | Cron secret | S | `CRON_SECRET` set in Vercel production; Vercel sends it as the bearer itself (`src/ops/cron.ts:1`). Without it every route answers 503 (`src/ops/cron.ts:12`). | The curl above gives 200, and the same call without the header gives 401. |
| 8.3 | Reconcile schedule | S | Done: `/internal/cron/reconcile-stripe` compares the last 48 hours of sessions, charges and refunds with the orders, keeps the result in `cm__reconcile_runs`, and logs each difference at error level. The health poller checks `reconcileDifferences` and `lastReconcileAt` (7.2). Run `scripts/reconcile-stripe.ts` by hand each morning during the first week. | Check that the scheduled health poller runs. The reconcile route's last run shows 200 in the Cron tab and reports `differences: 0` and `failed: 0`. |
| 8.4 | Invariants | E | `scripts/check-invariants.ts` checks the database. | Run it weekly against a restore (6.6), and after any manual repair. | Prints 0 violations. |

## 9. Legal pages, consent and privacy

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 9.1 | Policy pages: terms, privacy, refund, shipping | **D**, S | The shop has a policies table with kinds `privacy, refund, shipping, terms_of_service, terms_of_sale, subscription, contact, legal_notice` (`db/0001_core.sql:38`). The Storefront API serves them (`src/catalog/port.ts:493`), and `GET /admin/v1/orgs/:org/policies` reads them (`src/events/manifest.ts:177`). Menu links point to `/policies/<handle>` on the storefront (`src/content/menus.ts:103`). The seeded text is mock.shop's. Policy text is edited with `PUT /admin/v1/orgs/:org/policies` (`cm.policy.set`, level 1: a person approves; `src/content/blog.ts` `setPolicy`). | Mike supplies or approves real text for privacy, refund, shipping and terms. Have a lawyer review. Load it (import or SQL by the table owner) and link the footer. | `curl` the storefront `/policies/refund-policy` and read it. Each footer link returns 200. The refund window matches the real refund process. |
| 9.2 | Policy links at checkout | E (exists) | The checkout page loads every policy of the shop, renders them in the footer nav, and places a policy review link block (`#pay-policies`, `aria-describedby="pay-policies"`) directly alongside the Pay button (`src/checkout/checkout-page.ts`, tested in `src/checkout/checkout-page.test.ts`). | Nothing to build. The links work once real policies are loaded (9.1). | Open a live checkout: policy links appear beside the Pay button and in the footer, and each opens a real page or policy dialog. |
| 9.3 | Cookie consent | **D**, E | Server-side events adapters exist (Meta, TikTok, GA4, Segment: `src/serverevents/adapters.ts:73-75`) and `customer_consents` is kept (`src/customer/privacy.ts:8`). Not found: a consent banner in this repository. It would be in the storefront (not checked). | Decide the regions served. If the EU or UK is in `CHECKOUT_SHIPPING_COUNTRIES`, a banner and consent-gated analytics are needed. Keep all server-side adapters unset at launch unless consent is handled. | The storefront shows a banner on a fresh visit from an EU address (storefront review, not done here). No third-party cookie is set before consent. |
| 9.4 | Privacy endpoints | E (exists) | `POST /admin/v1/orgs/:org/customers/:id/privacy/data-request` and `.../privacy/redact` (`src/customer/admin.ts:30,38`; governed actions `cm.customers.data_request`, `cm.customers.redact`; `src/events/manifest.ts:67-68`). Redaction keeps orders and removes the person's data, and leaves a hash on the suppression list (`src/customer/privacy.ts:1-14`). Requests are recorded in `cm__privacy_requests`. | Write the manual procedure: who receives a request, how identity is checked, the deadline (30 days, or 45 for some US states). Test it once on a smoke-test customer. | Run `data-request` and `redact` for the smoke customer; the second response shows the person removed; `GET .../customers/:id` shows `redactedAt`. |
| 9.5 | Platform privacy webhooks | E | The Shopify topics `customers/data_request` and `customers/redact` are queued as outbox events (`src/customer/privacy.ts:2-3`). | Nothing at launch unless the storefront subscribes to them. | Not applicable. |
| 9.6 | Business identity | **D** | Not found in code. | The footer shows legal entity name, address, contact email (the `contact` and `legal_notice` kinds exist). | Footer reviewed. |

## 10. Accessibility check of checkout

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 10.1 | Automated audit | E | `scripts/bench/lighthouse.ts` records an accessibility score per page (`scripts/bench/tables.ts:53`). I did not run it. Not checked: the checkout page's markup (`src/checkout/checkout-page.ts`). The refusal pages use `<main id="main">` (`src/checkout/pages.ts:71`). | Run Lighthouse on the checkout page and the thank-you page, mobile and desktop. Fix anything under 95 on accessibility. | `node scripts/bench/lighthouse.ts` (needs its own install, see `scripts/bench/package.json`) prints an accessibility score per page. |
| 10.2 | Keyboard and screen reader pass | S | Not found. | One person completes the live-mode form with the keyboard only, then with VoiceOver or NVDA: every field has a label, errors are announced, focus is visible, the pay button is reachable. Stripe's Elements fields are labelled by Stripe. | A written pass or fail list in section 14. |
| 10.3 | Contrast and zoom | S | Not found. | Check at 200% zoom and in forced-colors mode. | No clipped fields at 200%. |

## 11. Load budgets

| # | Item | Type | Exists today | Do | Verify |
| --- | --- | --- | --- | --- | --- |
| 11.1 | Budgets | **D** | A bench harness exists: `scripts/bench/api-bench.ts` reports p50, p95, p99, rps and errors at several concurrency levels (`scripts/bench/lib.ts:75`). Not found: any stated budget number. | Mike picks the launch numbers. Suggested start (my guess, not measured): cart add p95 under 400 ms, checkout start p95 under 1.5 s, webhook handle p95 under 3 s, error rate under 0.5%. Expected launch peak: set from the campaign plan. | `scripts/bench/api-bench.ts` against a production-sized preview prints p95 below each budget at the expected concurrency. |
| 11.2 | Pool and connections | E | 3 connections per function instance (`src/server.ts:170`); Neon's pooler absorbs the rest. | Compare the peak instance count times 3 with the pooler's client limit. | Neon console shows connections below the limit during the bench. |
| 11.3 | Stripe rate limits | S | Stripe retries are set (`STRIPE_MAX_NETWORK_RETRIES`, `src/checkout/stripe.ts`). | Stripe documents default live-mode limits (about 100 requests per second; from memory, confirm in Stripe's docs). Keep the launch burst well under that. | Dashboard, Developers, shows no `rate_limit` errors in the bench. |
| 11.4 | Stock on the launch item | E | Stock is held at checkout start (`src/checkout/start.ts`, hold margin at `:32`) and released by the sweep (`src/ops/cron.ts:21`). The pressure script races checkouts for scarce stock (`scripts/pressure.ts`). | Run `node scripts/pressure.ts --runs 1` on the final code; it must pass. | Exit code 0 and `scripts/check-invariants.ts` reports 0 violations. |

## 12. Go-live smoke and rollback

### The smoke purchase (one real low-value purchase and refund)

Do this once on production, with the final domain, after sections 1 to 8 are green.

1. Create a throwaway product at the lowest price Stripe allows (for example 0.50 in the shop currency) with one unit of stock. If the store uses tax, ship to a taxed state. Mike's own card.
2. Open the storefront, add it, check out, pay. Watch `https://api.<domain>/internal/ops/health` (with the cron secret) while it happens.
3. Verify, in order:
   - The thank-you page shows the order and the card's last four.
   - The order exists: admin `GET /admin/v1/orgs/:org/orders` shows it `paid` with the right total, tax and shipping.
   - Stripe dashboard: payment succeeded, `archway_env=production` in metadata, statement descriptor correct, tax recorded (if on).
   - The confirmation email arrived; headers show `spf=pass dkim=pass dmarc=pass`.
   - The storefront received the order webhook (the outbox row is `delivered`).
   - Stock dropped by 1.
4. Refund it in full: `POST /admin/v1/orgs/:org/orders/<number>/refunds` with the full `amountMinor` (`src/orders/refund.ts`). Verify: the order shows `refunded`, the refund email arrives, the Stripe refund is `succeeded`, the Tax transaction has its reversal (2.7), and `cancelledOrdersWithRefundOwed` is 0.
5. Run reconcile for the day with production env loaded: `node scripts/reconcile-stripe.ts --org <org uuid> --since <today>` exits 0.
6. Run `node scripts/check-invariants.ts` with production `DATABASE_URL` loaded (reads only) and expect 0 violations.
7. Archive the smoke product and note the order number in section 14. The card statement shows the charge and the refund; keep the evidence.

Fees on a refunded charge are normally not returned by Stripe. Expect to lose the processing fee on the smoke purchase.

### Rollback plan

| Situation | Action | Verify |
| --- | --- | --- |
| Bad code deploy, database unchanged or only older migrations | In Vercel, Promote the previous production deployment (instant rollback). Migrations are additive and code that predates a table keeps working (`docs/migrations.md:27-31`), so rolling back the code is safe. | `curl https://api.<domain>/health` is 200 and the smoke checks in this section pass. |
| Bad migration | The runner applies each file in one transaction with its ledger row, so a failed file leaves no partial change. Ship behavior changes in a new higher-numbered file. See [Database migrations](../migrations.md). For a data mistake, restore a Neon branch from before the change (6.6) and compare. | `select * from base.cm__schema_migrations order by 1` lists the expected files only. |
| Stripe is down or wrong | Stop selling: remove the checkout link from the storefront, or set a store banner, or revoke the live key in Doppler and redeploy. Open sessions expire; the sweep releases holds (`src/ops/cron.ts:21`). | New checkouts return an error page; the dashboard shows no new sessions. |
| Wrong keys or mode (test key in production, or live in preview) | The webhook refuses events whose mode differs from the key (`src/webhooks/stripe.ts:255`) and the guard stops a live key without the flag. Fix the env and redeploy. | Webhook "livemode mismatch" log lines stop. |
| Need to stop real money quickly | Unset `STRIPE_SECRET_KEY` in Vercel production and redeploy: checkout and webhook routes answer 503 (`src/checkout/config.ts:1-2`). | `curl -X POST https://api.<domain>/webhooks/stripe/<org>` returns 503 or 400, and a new checkout is refused. |
| Full return to preview-only | Remove the production domain, revoke the live key and webhook endpoint in Stripe, keep the database (it holds real orders: do not drop it). | Stripe live dashboard shows the endpoint disabled. |

Time budget: keep the previous deployment and the previous Doppler `prd` values available (Doppler keeps a change log) for the first two weeks.

## 13. Incident runbooks

Each runbook is a start; none has been rehearsed. The tools named exist today.

### 13.1 Stripe outage or elevated errors
1. Check `status.stripe.com`. Check `GET /internal/ops/health`: `openCheckoutsPastExpiry` and `staleProviderEvents` grow when Stripe or the webhook is down.
2. If sessions cannot be created: put a banner on the storefront or remove checkout (rollback table). Open sessions keep their hold until expiry, then the sweep releases them.
3. When Stripe is back: events are retried by Stripe for up to three days. For events that did not arrive, run `node scripts/replay-stripe-events.ts` (stored events) and `scripts/recover-checkout.ts` or `POST /admin/v1/orgs/:org/checkouts/:id/recover` (`src/ops/routes.ts:20`) for a paid session with no order.
4. Run reconcile for the outage window. Expect exit 0.

### 13.2 Webhook backlog
1. Health shows `staleProviderEvents` above 0. Look at the failed event rows (`cm__provider_events` where `processed_at is null`, with `last_error`).
2. Fix the cause (usually a code bug or a database problem). Deploy the fix.
3. Replay: `doppler run -c prd -- node scripts/replay-stripe-events.ts` (read the script header for flags: `scripts/replay-stripe-events.ts`). Replays are idempotent (`src/webhooks/stripe.ts:200-204`).
4. Confirm `staleProviderEvents` is 0, then reconcile.

### 13.3 Oversell
1. A paid order for stock that is not there: the order is flagged with an attention note or held (`heldOrders`, `ordersWithAttention`).
2. Decide: backorder, substitute, or refund. A refund uses the refund route (13.4).
3. Fix the stock count with an inventory adjustment (append-only, `cm__inventory_adjustments`), then run `scripts/check-invariants.ts`.
4. Check the cause: `node scripts/pressure.ts --runs 1` should still pass; if it does not, stop selling the item.

### 13.4 Refund stuck
1. Health shows `cancelledOrdersWithRefundOwed` above 0, or a refund shows `pending` or `failed` (webhook cases `refund.updated`, `refund.failed`: `src/webhooks/stripe.ts:68-70`).
2. Open the refund in the Stripe dashboard. A failed refund to a closed card is returned by Stripe to the account: refund by another route (check, bank transfer) and note it on the order.
3. If Stripe says succeeded but the order is not updated, replay the event (13.2).
4. A repeated refund request with the same idempotency key returns the first refund (`src/orders/refund.ts:6`); never create a second refund by hand in the dashboard for the same amount without checking.

### 13.5 A key is leaked
1. Roll the key in Stripe (Developers, API keys, Roll key with a short expiry), update Doppler `prd`, redeploy, confirm the smoke checks, then expire the old key.
2. Rotate `STRIPE_WEBHOOK_SECRET` (roll the endpoint secret), `CRON_SECRET`, `ARCHWAY_ADMIN_TOKEN`, `SHOPIFY_WEBHOOK_SECRET` (both projects at once), `ARCHWAY_CUSTOMER_SECRET` (existing sign-in links stop working), `RESEND_API_KEY`. Governance keys: `scripts/gov-keys.ts`. **Open question:** the order to rotate `SHOPIFY_WEBHOOK_SECRET` without dropping deliveries is not documented.
3. Write each rotation date in section 14. Rotate at least once a year, and when anyone with access leaves.

## 14. Decisions and open questions for Mike

Fill this in as you go. Each line is a decision (D) or an open question (Q).

| # | Kind | Question | Answer |
| --- | --- | --- | --- |
| 1 | D | Which Stripe account is live for this store, and the business name and statement descriptor? | |
| 2 | D | Full secret key or restricted key (1.4)? | |
| 3 | D | One store on env keys at launch, or build the per-shop payment port first (1.7)? | |
| 4 | D | Collect tax at launch? Where are registrations needed (2.1)? Who files (2.8)? | |
| 5 | D | Product tax codes: account default, or per product (2.3)? | |
| 6 | D | Shop currency and sold currencies; payout currencies (1.14)? | |
| 7 | D | Radar rules, 3DS, Link on or hidden, payment methods (1.9 to 1.13)? | |
| 8 | Q | Which SAQ applies to the Elements page; hosted checkout for launch (3.2)? | |
| 9 | D | The three hostnames and the checkout host for Apple Pay (4.1, 1.12)? | |
| 10 | D | SES fallback at launch, and the sender name and reply mailbox (4.5, 4.7)? | |
| 11 | D | Promote the existing Vercel projects, or create `-prod` projects (5.1)? | |
| 12 | Q | Vercel plan: cron frequency, function region and `maxDuration` (5.4, 8.0)? | |
| 13 | D | Governance mode in production (`ARCHWAY_GOVERNANCE`, 5.2)? | |
| 14 | Q | How is the production org and first admin key created (6.4)? App role versus table owner (6.9)? | |
| 15 | D | Policy text, who reviews it, and the cookie consent plan by region (9.1, 9.3)? | |
| 16 | D | Load budget numbers and expected peak (11.1)? | |
| 17 | D | Who is on call, and where alerts go (7.9)? | |
| 18 | D | Who answers disputes (1.8)? | |
| 19 | Q | Does the storefront repository meet the checklist items marked "not checked" (3.4, 5.3, 9.3)? | |
| 20 | Q | Does `.github/scripts/preview-cron.sh` call all five cron routes (section 8)? | |

Restore drill (6.6): PostgreSQL 18.7 baseline passed on 2026-12-20. Production Neon PITR after B1 provisioning: ____ minutes. Smoke order number (12): ____. SAQ type (3.2): ____. Replica decision (6.7): none at launch / ____.

## 15. Engineering gaps found (for us)

1. **Implemented since the baseline.** The engine supports multiple payment, tax, landed cost and fraud providers, Smart Multi-MID Routing and TAX-02 Tax-Inclusive Pricing. It uses `ARCHWAY_SECRETS_KEY` for encrypted per-shop credentials in `cm__shop_secrets` and tracks MIDs in `cm__payment_merchant_accounts`. The single-shop environment fallback still works for launch. Follow the [payments release runbook](../payments-release-runbook.md).
2. **Implemented since the baseline.** Stripe ingests `charge.dispute.*` events (`src/webhooks/stripe.ts`). The engine books dispute money (`src/checkout/disputes.ts`) and hands eligible claims to Signifyd. Admin Finance lists disputes and shows details (`apps/admin/src/app/(admin)/finance/disputes/`). [Payments Wave 4](../payments-wave4-connect-capture-3ds-adr.md) plans in-app evidence submission and consistent Finance status filters and lookups across providers.
3. `payment_intent.payment_failed` is recorded and announced. Health reports the past hour and 24 hours, and the poller accepts an hourly limit (7.6). Only the scheduled email worker sends a generic retry notice, at most once per checkout and at least 10 minutes after the decline. It requires an open, unexpired checkout with an existing buyer email, skips successful payment retries and omits Stripe details. The worker claims this optional notice once. A crash or mail provider failure can prevent delivery, but a lost acknowledgement cannot trigger a second attempt.
4. [Stripe's documentation](https://docs.stripe.com/tax/reports#tax-calculations-recorded-in-reports) confirms that for Checkout Sessions with `automatic_tax[enabled]=true`, Stripe Tax automatically records the transaction on payment and records a tax reversal on an API refund. Gift card checkouts handle tax recording and reversal separately in `src/checkout/tax-sale.ts`, with retries through `/internal/cron/sweep-tax`. At go-live, verify the reversal (§2.7) with the live-mode smoke refund (§12). Per-product tax codes ride on each line when set (2.3).
5. A live deployment refuses to start only without `ARCHWAY_SECRETS_KEY` or `CRON_SECRET`, or with a value the operator set and got wrong: one of the three addresses not http(s) or a loopback host (`src/ops/env-check.ts`, called from `src/server.ts`; the lists, the messages and what counts as live are in `docs/RUNBOOK.md` 6, Start-up check). A missing or too short customer secret, a missing address, `EMAIL_PROVIDER` (or one that sends nothing), `STRIPE_WEBHOOK_SECRET` or `ARCHWAY_ADMIN_TOKEN` is logged at error level (`config.env_recommended_missing`), not refused, because a shop may store it in its own settings. A preview is never refused, a Vercel preview with `NODE_ENV=production` included: it starts and logs at error level. A Vercel preview or production counts as deployed whatever `ARCHWAY_ENV` says, and a checkout link refuses every loopback form (trailing dot, IPv4-mapped IPv6, `0.0.0.0`, all of 127/8). Startup also warns about a missing `STRIPE_PUBLISHABLE_KEY` and missing sender or required credentials for the selected email transport. SMTP also needs `SMTP_HOST` (section 5). The optional storefront hook triggers a warning only when exactly one of `ARCHWAY_STOREFRONT_WEBHOOK_URL` and `SHOPIFY_WEBHOOK_SECRET` is set. Verify per-shop settings separately.
6. Health reports outbox age (7.4), the preview workflow polls `/internal/ops/health` (7.2), `.github/workflows/prod-health-poll.yml` checks external production uptime and sealed `/internal/ops/health` (7.8), `scripts/health-poll.ts` is bundled in the engine container for on-host scheduled deep polling, and `src/ops/alerts.ts` delivers rate-limited zero-PII alerts on unhandled 5xx (`http.error`, `graphql.error`) and poller breaches via `ARCHWAY_OPS_ALERT_WEBHOOK_URL` or `ARCHWAY_OPS_SLACK_BOT_TOKEN` + `ARCHWAY_OPS_SLACK_CHANNEL`. Mike only needs to pick and supply the live alert channel/webhook (7.1, 7.9).
7. The poller checks reconcile differences and the time of the last completed run (7.2 and 7.5). Email bounce and complaint handling is built; registering the Resend webhook for each shop remains an owner action (4.6).
8. Policy text is editable: `PUT /admin/v1/orgs/:org/policies` is the governed action `cm.policy.set` (level 1, a person approves; 9.1). The checkout page renders policy links both beside the Pay button (`#pay-policies`) and in the footer (9.2).
9. `docs/RUNBOOK.md` rules (lines 19-21) now state the preview and live rules: sandbox keys everywhere but the production project, a live key only with `ARCHWAY_ALLOW_LIVE_STRIPE=1` set by the owner, and a production deploy only with the owner's go-ahead. Revisit them when production exists.
