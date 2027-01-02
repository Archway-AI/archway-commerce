# Shopify compatibility matrix

Archway Commerce implements bounded subsets of the Shopify [Admin GraphQL](https://shopify.dev/docs/api/admin-graphql/2026-10), [Storefront GraphQL](https://shopify.dev/docs/api/storefront/2026-10), and [Customer Account](https://shopify.dev/docs/api/customer/2026-10) APIs. Start with the machine-generated [operation matrix](compatibility-matrix.md) and run [`archway shopify adapt`](shopify-adapt.md) on your app. This page lists what works, what is partial or alias-only, what stays behind flags, and what Archway does not support.

## API version window

`src/http/api-version.ts` accepts `2026-01`, `2026-04`, `2026-07`, and `2026-10`. Every accepted version runs `2026-10` behavior and returns `X-Shopify-API-Version: 2026-10`. Any other version returns HTTP `404` with `extensions.code: "UNSUPPORTED_API_VERSION"`, except a narrow, tokenless, read-only `consentManagement` shim on `POST /api/unstable/graphql.json` for unmodified Hydrogen storefronts.

Pin clients to `2026-10`. Query `publicApiVersions { handle supported }` on Storefront or Admin GraphQL to inspect the active window.

## Phase 1 workflow limits

| Workflow | What to plan for |
| --- | --- |
| Storefront payment | Use `checkoutUrl` for paid or shippable carts. [GraphQL completion](../src/cart/completion.ts) requires an eligible shop, a keyed open cart, valid buyer email, billing address, and `cartPaymentUpdate` with `freePaymentMethod` for the current revision. The [eligibility check](../src/cart/cart.ts) requires a nonempty zero-total cart, no shipping, tax mode `none`, no gift card products or tender, no store credit, and no selling plans. Direct cards, wallets, and integrated Shop Pay sessions do not work here. |
| Completion retry | Call `cartPrepareForCompletion`, then `cartSubmitForCompletion` with a nonblank attempt token of up to 255 characters. Reuse the token on retry and query `cartCompletionAttempt`. Reconfirm after changes. |
| [Order edits, returns, refunds, and exchanges](../src/orders/fence.ts) | Exchanges are unavailable everywhere (return items and place a new order). A committed order edit, an exchange, or more than one Stripe sale payment blocks item-level refunds and returns; amount-based refunds remain available within the payment balance and approval policy. A live item refund, a return claiming units, or a pending authorization operation blocks order edits (staged or direct). DDP orders block line and shipping edits. |
| [`returnProcess`](../src/admin-graphql/return-process.ts) | Supply positive line quantities and a location for restocking. The mutation rejects exchange lines, duty or shipping refunds, tips, over-refunding, and custom refund methods. A refund needs `write_orders`, original transactions, and positive amounts in the original currency. Base governance mode refuses the financial transfer. |
| [Shopify import](shopify-import.md) | Historical orders and refunds default to quiet import. `liveEvents: true` opts into events. Imported orders still skip buyer mail and conversion reporting. Invite customers to sign in with one-time codes. Passwords cannot transfer. Arrange payment-token transfer separately with the providers or keep existing subscriptions on Shopify until they end. |
| Apps and channels | Legacy Admin REST covers shop reads and webhook subscriptions. Port other resources to supported GraphQL operations. Liquid themes, embedded App Bridge iframes, and the Shopify marketplace are outside scope. B2B, POS, and Flow are Phase 2 roadmap items. |

## Compatibility summary

| Area | Supported in this repository | Explicit boundaries and gaps |
| --- | --- | --- |
| Storefront GraphQL (`2026-10`) | Documented catalog, collection, search, predictive search, cart, discount, gift card, sitemap, policy, blog, page, and localization subset (`src/storefront.schema.graphql`, [conformance/COVERAGE.md](../conformance/COVERAGE.md)) | No Shop Pay sessions or Storefront checkout payment completion. Checkout redirects to Archway hosted checkout. |
| Customer Account API (`2026-10`) | OIDC authentication plus 23 hand-written Customer Account query and mutation fixtures (`src/customer/customer-account.schema.graphql`, `conformance/customer-account/`) | Hand-written schema-shape tests only; no live Shopify shopper recording. |
| Admin GraphQL (`2026-10`) | Pruned SDL (`src/admin-graphql/schema.graphql`) with 276 scope-guarded mutations in `src/apps/guard.ts`, Relay cursor pagination, search syntax, Bulk Operations, and governance ([docs/admin-graphql.md](admin-graphql.md)) | Unsupported fields fail GraphQL validation with `undefinedField`. No B2B Companies, POS, or Shopify Payments financial resources. |
| REST Admin API | `GET /admin/api/:version/shop.json`, `/admin/api/:version/webhooks*.json`, `GET /admin/oauth/access_scopes.json`, and `DELETE /admin/api_permissions/current.json` | No other legacy REST Admin resources exist. `/admin/v1/*` is Archway's native admin API. |
| Shopify Functions (Wasm) | `wasmi` WASI preview1 host supporting 8 target IDs across 5 APIs (`src/functions/targets.ts`) | 6 distinct extension points; 2 of the 8 target IDs are legacy aliases. No `shopify_function_wasm_api` hostcall ABI, no fulfillment constraint or order routing targets. |
| Access scopes (`src/apps/scopes.ts`) | 184 registered handles: 81 enforced `api` scopes across Admin GraphQL and governed writes | 103 handles are recorded-only (74 Admin including 2 retired `price_rules` handles, 13 Storefront, 16 Customer Account) and grant zero Admin GraphQL access. |
| Webhooks (`src/events/shopify/topics.ts`) | 99 of 234 Shopify `2026-10` enum topics emitted (73 Shopify REST-shaped, 26 Archway-shaped) plus 3 compliance topics (`complianceUrls`) | 135 enum topics are not emitted ([docs/webhooks.md](webhooks.md)). HTTPS JSON only; no XML, Pub/Sub, or EventBridge. |
| Payments and tax | Phase 1 default: Stripe, Stripe Tax, PayPal Complete Payments, and Braintree ([docs/payments-release-runbook.md](payments-release-runbook.md#adapter-verification-status)) | PayPal and Braintree have fixed-price checkout limits. Other BYOK adapters stay gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`. |

## Storefront GraphQL, Customer Account API, and conformance corpus

Verify Storefront and Customer Account coverage directly from committed files. Public and private test data are kept strictly separate ([docs/data-provenance.md](data-provenance.md), [docs/verification-oracle.md](verification-oracle.md)):

- **Committed public corpus (runs out of the box):**
  - **Public rights-cleared reference suite** in `conformance/reference/run.ts` covering catalog, cart, checkout review and POST confirmation, orders, fulfillments, refunds, returns, webhooks, and Customer Account journeys without external fixtures.
  - **7 committed Storefront cart fixtures** under `conformance/fixtures/`, generated by `conformance/cart/build-gift-card-fixtures.py` for gift-card cart flows. Replay with `PORT=4318 node conformance/cart/flow.ts`.
  - **MIT Storefront query corpus** in `conformance/storefront-queries.json` containing GraphQL documents and request variables with zero recorded Shopify responses.
  - **23 hand-written Customer Account API and OIDC fixtures** under `conformance/customer-account/`. Replay with `pnpm conformance:customer-account`.
  - **Hand-written suites** for discovery (`pnpm conformance:discovery`), subscriptions (`pnpm conformance:subscriptions`), Admin GraphQL (`pnpm conformance:admin-graphql`), ACP (`pnpm conformance:acp`), and UCP (`pnpm conformance:ucp`).
- **Optional companion oracle (`ARCHWAY_ORACLE_DIR`):**
  - Supplies **96 recorded non-cart Storefront fixtures**, **8 recorded or derived `Cart*` fixtures** (111 Storefront fixtures across 18 non-cart and 11 cart operations in total), `conformance/events/fixtures/`, and archived upstream GraphQL introspection JSON snapshots.
  - Without `ARCHWAY_ORACLE_DIR`, `conformance/cart/flow.ts` replays only the 7 committed cart fixtures, and `pnpm conformance` and `pnpm conformance:events` report `SKIPPED` (pass `--require-oracle` to exit 1 when the oracle is absent).

### Storefront and checkout notes

- `productRecommendations` accepts a product ID or handle and returns up to ten results. Standard product recommendation metafields control manual ordering (`only manual` or `ahead` for `RELATED`; available stock only for `COMPLEMENTARY`). Automatic ranking uses collection overlap, so results can differ from Shopify's personalized recommendations.
- [Pickup locations](local-pickup.md) expose availability and pickup estimates for stores that opt in. Choosing a delivery option and reserving stock are separate steps.
- `cartBillingAddressUpdate` requires the cart key and leaves delivery and tax destinations unchanged. The payment provider's address takes precedence on the order. Changing the buyer clears the stored billing address.
- The four `cartDeliveryAddresses` mutations support one selected destination. Replacing it invalidates the previous address ID, so callers must read the cart again after replacement.
- `cartClone` creates new credentials and revalidates merchandise, quantities, selling plans, and stock while leaving the source cart unchanged. Custom text, gift cards, discount codes, attributes, metafields, buyer details, and delivery choices are not copied. A cart with a line-specific discount exclusion cannot be cloned.
- `cartRemovePersonalData` clears buyer details, codes, and free-text fields, unlinks the verified session, deselects store credit, and reprices an open cart. It does not erase customer accounts or historical orders.
- Use Archway hosted checkout for payment. Integrated Shop Pay sessions and the Storefront checkout payment and completion sequence are not supported.

## Shopify Functions targets

`src/functions/targets.ts` defines **8 accepted target IDs** across **5 APIs**, enforced in PostgreSQL by `cm__functions_target_ck` and accepted by `archway.app.v1` manifests (`src/apps/manifest.ts`). Two of those target IDs are legacy aliases for earlier standalone and source-app deployments, so Archway exposes **6 distinct extension points**, not 8 separate capabilities.

| Target ID | API (`apiType`) | Status | Notes |
| --- | --- | --- | --- |
| `cart.lines.discounts.generate.run` | `discounts` | Current | Product and order subtotal discounts (`PRODUCT`, `ORDER`) |
| `cart.delivery-options.discounts.generate.run` | `discounts` | Current | Shipping and delivery option discounts (`SHIPPING`) |
| `cart.transform.run` | `cart_transform` | Current | Expand, merge, or update cart lines (`cartTransformCreate`, `cartTransformDelete`) |
| `cart.validations.generate.run` | `validation` | Current | Cart and checkout validation errors (`validationCreate`, `validationUpdate`) |
| `cart.delivery-options.transform.run` | `delivery_customization` | Current | Hide, rename, or reorder delivery options via app registrations (`deliveryCustomizationCreate`) |
| `purchase.delivery-customization.run` | `delivery_customization` | Legacy alias | Earlier operation name for delivery customizations (same `delivery_customization` API) |
| `cart.payment-methods.transform.run` | `payment_customization` | Current | Hide, rename, or reorder payment methods via app registrations (`paymentCustomizationCreate`) |
| `purchase.payment-customization.run` | `payment_customization` | Legacy alias | Earlier operation name for payment customizations (same `payment_customization` API) |

Runtime constraints ([docs/functions.md](functions.md)):

- Guest modules must use the WASI preview1 stdin and stdout JSON ABI (`wasm32-wasip1` or Javy), not Shopify's `shopify_function_wasm_api` hostcall ABI.
- Fulfillment constraint rules and order routing function targets are not supported.
- Stripe hosted checkout (`CHECKOUT_UI=hosted`) chooses payment methods on Stripe's hosted page and ignores payment customizations.

## Admin GraphQL scopes and webhooks

Every count below comes from `src/apps/scopes.ts`, `src/apps/guard.ts`, and `src/events/shopify/topics.ts` at the current commit. Regenerate them with:

```sh
node --input-type=module -e '
  import { SCOPES } from "./src/apps/scopes.ts";
  import { MUTATION_NEEDS } from "./src/apps/guard.ts";
  import "./src/events/shopify/register.ts";
  import { hasRenderer } from "./src/events/shopify/render.ts";
  import { parityTable } from "./src/events/shopify/topics.ts";
  const emitted = parityTable().filter((r) => r.support === "emitted");
  console.log({
    scopesTotal: SCOPES.length,
    scopesApi: SCOPES.filter((s) => s.support === "api").length,
    scopesWebhooksOnly: SCOPES.filter((s) => s.support === "webhooks").length,
    scopesRecordedOnly: SCOPES.filter((s) => s.support === "recorded").length,
    guardedMutations: Object.keys(MUTATION_NEEDS).length,
    webhooksEnum: parityTable().length,
    webhooksEmitted: emitted.length,
    webhooksShopifyPayload: emitted.filter((r) => hasRenderer(r.via)).length,
    webhooksArchwayPayload: emitted.filter((r) => !hasRenderer(r.via)).length,
  });
'
```

### Access scopes

`src/apps/scopes.ts` registers **184 Shopify scope handles** (155 Admin, 13 Storefront, 16 Customer Account):

- **81 enforced `api` handles:** checked by `src/apps/guard.ts` on Admin GraphQL object types, root queries, and 276 mutations, plus governed write actions (`src/apps/scopes.ts`). This includes `read_all_orders` (extends order reads past 60 days), `read_customer_events` (required alongside `write_pixels`), and the Shopify aliases `read_channels`, `write_channels`, `read_online_store_pages`, and `write_online_store_pages`.
- **0 `webhooks`-only handles:** `read_shipping` and `write_shipping` are enforced on Admin GraphQL as well as webhook subscriptions.
- **103 `recorded`-only handles:** 74 Admin handles (including the 2 retired `price_rules` handles, which `parseScopes` rejects on new requests), all 13 `unauthenticated_*` Storefront handles, and all 16 `customer_*` Customer Account handles. Merchants can grant non-retired recorded handles so `accessScopes` reports them, but they grant zero Admin GraphQL permissions. Storefront and Customer Account APIs use their own credentials.

`GET /admin/v1/orgs/:orgId/scopes` returns the full handle list with each handle's support state. See [docs/apps.md](apps.md) for OAuth flows and scope departures.

### Webhooks

`src/events/shopify/topics.ts` classifies all **234** values in Shopify's `2026-10` `WebhookSubscriptionTopic` enum (`src/events/shopify/docs.test.ts` fails if `docs/webhooks.md` drifts from code):

- **99 emitted topics:** **73** deliver Shopify REST-shaped JSON payloads (contract-tested in `src/events/shopify/*.contract.test.ts`) and **26** deliver Archway-shaped JSON payloads with Shopify signing headers.
- **135 unemitted topics:** listed individually with reasons in [docs/webhooks.md](webhooks.md).
- **3 mandatory compliance topics:** `customers/data_request`, `customers/redact`, and `shop/redact`, configured via `complianceUrls` rather than webhook subscriptions.
- **Transport limits:** HTTPS JSON endpoints only. XML format, Google Pub/Sub (`pubsub://`), and Amazon EventBridge (`arn:aws:events:`) are refused.

## Payment, tax, fraud, and shipping adapters

Phase 1 defaults and experimental gates are defined in `src/checkout/start.ts` and [docs/payments-release-runbook.md](payments-release-runbook.md#adapter-verification-status).

| Tier | Adapters | Scope and known limits |
| --- | --- | --- |
| Phase 1 default (enabled out of the box) | Stripe, Stripe Tax | Full checkout flow: Stripe Tax (respecting per-variant `taxable=false` via `txcd_00000000` and refund reversals), gift cards, store credit, subscriptions and selling plans, pre-order deposits and deferred balances, multi-currency, 3DS/SCA, Elements and hosted checkout, and Stripe Connect. |
| Phase 1 default (enabled out of the box) | PayPal Complete Payments | Fixed-price checkouts (shippable carts require a validated delivery address forwarded with `SET_PROVIDED_ADDRESS`, digital carts use `NO_SHIPPING`), capture, governed refunds, append-only pending refund recovery, and webhooks. Requires `taxProvider = "none"`; no gift cards, store credit, subscriptions, pre-order deferred balances, or agent checkouts. |
| Phase 1 default (enabled out of the box) | Braintree | Fixed-price checkouts, card payments, vault, capture, void, governed refunds with lost-response recovery and manual ambiguity resolution, and webhooks. Same fixed-price limits as PayPal; until 3DS2 linkage is proven (`threeDSecureLinkageProven = false` in `src/payments/braintree-sdk.ts`), Braintree checkout routing and card selection require both shop country and destination country to be in `US` or `CA` regardless of `braintree.threeDSecure` policy (`off`, `sca_only`, or `required`). |
| Experimental BYOK preview (`ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`) | Adyen, NMI, Authorize.Net, Avalara AvaTax, Anrok, Zonos DDP, Signifyd v3, NoFraud | Contract and fake-server tested; disabled by default until live vendor sandbox traces finish. |
| Shipping and fulfillment BYOK preview | EasyPost, ShipEngine, manual zones/rates, ShipStation V1, ShipBob | Contract and fake-server tested; merchant sandbox verification pending. Shippo is not implemented. |

## Unsupported Shopify features

Do not plan an integration around any of the features below. They are outside Archway Commerce:

- **Liquid theme rendering and Online Store 2.0 runtime:** Archway is headless. Run Hydrogen, Astro, or Next.js as a separate storefront.
- **Shop Pay network:** Shop Pay accelerated checkout, Shop Pay Installments, and Storefront checkout payment completion are not supported.
- **Retail POS:** Shopify POS, hardware integrations, and cash drawer tracking (`cash_tracking`) are not supported.
- **B2B Companies and Catalogs:** B2B company profiles, company locations, company contacts, B2B catalogs, and company purchasing workflows are not supported (`companies` scopes are recorded-only; all `companies/*` and `company_*` webhooks are unemitted).
- **Legacy REST Admin API:** No legacy REST Admin resource endpoints exist beyond `GET /admin/api/:version/shop.json`, `/admin/api/:version/webhooks*.json`, `/admin/oauth/access_scopes.json`, and `/admin/api_permissions/current.json`.
- **Embedded Shopify App Bridge:** Archway does not host embedded App Bridge iframes, Shopify Admin UI Extensions, or Shopify App Store billing and marketplace flows. Apps link to their own authenticated URLs and install through OAuth or SHA-pinned `archway.app.v1` GitHub manifests.

## Check an integration

1. Validate the operations your client sends against `src/admin-graphql/schema.graphql`, `src/storefront.schema.graphql`, or `src/customer/customer-account.schema.graphql`. Exclude deprecated operations, arguments, and fields.
2. Run those operations against a test shop with the intended [scopes](apps.md). The Storefront and Customer Account schemas declare more fields than the engine executes. Inspect response data, top-level errors, warnings, and mutation `userErrors`, including against a second shop to confirm tenant isolation.
3. Read changes back with the same principal, replay writes with the original idempotency key, and check [governance](admin-graphql.md#supported-mutations-and-governance) for `PENDING_APPROVAL` states before treating a mutation as settled.

## Compare API versions offline

Diff Archway's registered handlers against Shopify GraphQL introspection JSON stored outside this repository:

```sh
node scripts/compare-shopify-operations.ts --admin admin.json --storefront storefront.json --customer customer-account.json
```

The report compares active queries and mutations against registered handlers before permission and cost checks. `changed` lists signature differences, `missing` lists unhandled operations, and `outsideTarget` lists deprecated and local-only handlers. Scope buckets (`deprecated`, `legacy`, `provider`, `candidate`) separate retired operations and Shopify-hosted services from the review queue. Pass `--nested` to walk reachable input and output types; rerun after fixing a missing field because a gap hides deeper paths.

## Conditional metafield writes

For a product, variant, collection, or order, read `metafield(namespace: "custom", key: "color") { compareDigest }` alongside the fields you need. Pass that string in `metafieldsSet` to update only when unchanged, pass explicit `null` to create only when absent, or omit `compareDigest` to write unconditionally. A stale digest rolls back the full batch. Digests are opaque and shop-local; rotating the shop key or restarting without a persistent key requires a fresh read.

## Accounts, orders, and apps

- [Customer Account return previews](https://shopify.dev/docs/api/customer/2026-10/queries/returnCalculate) apply shop policy to fulfilled units of the signed-in customer's order. Credits and taxes are negative, fees are positive, and fees cannot turn a return into a charge. Previews do not reserve units; submission rechecks availability. On discounted orders, fields requiring the original split by discount target report an error when the order lacks that breakdown.
- Signed-in customers can read eligible draft orders, returns, and their order links. A matching email alone does not authorize access to an assigned draft. The draft projection suppresses addresses and notes that could have belonged to an earlier customer.
- Customers can unskip eligible subscription cycles. Apps with `write_own_subscription_contracts` can pause, activate, or cancel only contracts they own. Subscription delivery option changes, payment method updates, and arbitrary cycle rescheduling are not supported through this subset.
- [Order restrictions](../src/orders/fence.ts) apply across Admin REST, Admin GraphQL, and Merchant Admin: exchanges are unavailable; orders with a committed edit, an exchange, or more than one Stripe sale payment cannot be returned or refunded by item (amount-based refunds remain available within the payment balance and approval policy); and order edits are refused while a live item refund, a unit-claiming return, or a pending authorization operation is present, or on DDP orders.
- See [docs/admin-graphql.md](admin-graphql.md#merchant-workflows) for per-workflow Admin GraphQL limits, [docs/parity/merchant-gaps.md](parity/merchant-gaps.md) for merchant parity tracking, and [docs/self-hosting.md](self-hosting.md) for operational limits.

## Upgrade notes

Apply `db/0905_cart_delivery_address_identity.sql`, `db/0906_return_fulfillment_lines.sql`, `db/0920_customer_consent_sources.sql`, `db/0921_app_pixel_settings.sql`, and `db/0922_cart_billing_address.sql` before enabling the corresponding cart, return, consent, and app pixel paths. Update inventory clients for the [required `@idempotent` directive and explicit balance](admin-graphql.md#upgrading-inventory-clients). Run `pnpm conformance:admin-graphql` against a disposable test database to check Admin GraphQL client contracts.
