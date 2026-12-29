# Shopify compatibility for app and storefront developers

Archway implements part of the [Admin](https://shopify.dev/docs/api/admin-graphql/2026-10), [Storefront](https://shopify.dev/docs/api/storefront/2026-10) and [Customer Account](https://shopify.dev/docs/api/customer/2026-10) APIs. Pin clients to `2026-10`. The Admin and Storefront queries `publicApiVersions { handle supported }` report the version the server accepts. A later release candidate does not establish support.

## Check an integration

1. Validate the documents the client actually sends against the [Admin](../src/admin-graphql/schema.graphql), [Storefront](../src/storefront.schema.graphql) or [Customer Account](../src/customer/customer-account.schema.graphql) schema. Exclude deprecated operations, arguments and fields from new integrations.
2. Run them against a test shop with the [intended scopes](apps.md). The storefront and account schemas describe more fields than the engine executes. Check the result data, top-level errors, warnings and mutation user errors, including on a second shop.
3. Read the result back with the same principal. Replay writes with the original key and test conflicts. Check [governance](admin-graphql.md#supported-mutations-and-governance) for requests awaiting approval before treating any change as complete.

## Compare API versions offline

Use one or more Shopify GraphQL introspection JSON files for the version you target. Include deprecated fields and input values with their deprecation metadata so the comparison can exclude them.

```sh
node scripts/compare-shopify-operations.ts --admin admin.json --storefront storefront.json --customer customer-account.json
```

The report compares active queries and mutations against the handlers registered before the server adds permission and cost checks. A match requires the same return type, active arguments, argument types and defaults. `changed` lists signature differences. `missing` lists operations without a local handler. `outsideTarget` includes deprecated and local-only handlers.

The `scope` lists explain what to build. The top-level counts keep the entire nondeprecated schema for version comparisons.

- `deprecated` contains operations the supplied schema has retired. These are already excluded from active counts.
- `legacy` identifies operations that remain in the schema after a product deprecation. Skip [legacy accounts](https://shopify.dev/changelog/posts/legacy-customer-accounts-are-deprecated) and [script tags](https://shopify.dev/changelog/posts/online-store-script-tags-deprecation) for new integrations. Use the Customer Account API for authenticated customer actions.
- `provider` separates integrations such as Shopify Payments disputes, marketplace billing and named wallets. An adapter can support the local workflow. Verify it with the intended provider before claiming end-to-end support.
- `candidate` is the remaining review queue. Confirm access, documentation and merchant need before implementing a field. Check each API version separately.

Add `--nested` to check each matching operation through its reachable input and output types. The command follows object fields, arguments, input defaults, enum values and abstract types. `nested.gaps` gives one affected path per operation. A missing field can hide another gap farther down the same path, so repeat the comparison after fixing it.

A clear result means the active fields were present in the schema. To check behavior, send the selection to the local endpoint, verify scopes, persist a change and read it back. Test payment and fulfillment integrations separately.

## Conditional metafield writes

For a product, variant, collection or order, read `metafield(namespace: "custom", key: "color") { compareDigest }` with the other fields you need. Send the returned string in the corresponding `metafieldsSet` input to update only that value. Send an explicit `null` to create only when absent. Omit the input to write unconditionally. A stale value rolls back the full batch. Read the latest value and make a new decision before retrying. Digests are opaque and local to the shop. A key change or a restart without a persistent key can require a fresh read.

## Storefront and checkout

- `productRecommendations` accepts a product ID or handle and returns up to ten results. Activate the standard product recommendation metafields to set a manual order. For `RELATED`, choose `only manual` to keep just that list or `ahead` to fill remaining places from shared collections. `COMPLEMENTARY` requires available stock and uses the merchant’s selections. Archway uses collection overlap for automatic ranking. Results can differ from Shopify’s personalized recommendations.

- [Pickup locations](local-pickup.md) expose availability and pickup estimates for stores that opt in. Choosing a delivery option and reserving stock are separate steps.
- `cartBillingAddressUpdate` requires the cart key. Pass an address with its country, or null to clear it. This leaves delivery and tax destinations unchanged. The provider’s address takes precedence on the order. Fallback requires the reserved cart revision and matching buyer emails. Changing the buyer clears the old billing address.
- The four `cartDeliveryAddresses` mutations support one selected destination. Replacing it invalidates the previous address ID. Read the cart again after replacing a destination or changing fields that affect rates. Existing carts retain their previous address IDs until replacement.
- `cartClone` creates new credentials and revalidates merchandise, quantities, selling plans and stock through cart creation. It leaves the source alone. Custom text, gift cards, discount codes, cart and line attributes, metafields, buyer details and delivery choices stay behind. A cart with a line-specific discount exclusion cannot be cloned.
- `cartRemovePersonalData` clears those buyer details, codes and free-text fields, unlinks the verified session, deselects store credit and reprices an open cart. Checking-out carts and checkout sessions with redirects or expiration are ineligible. This action only changes the cart. It does not erase customer accounts or historical orders.
- Use Archway hosted checkout for payment. Integrated Shop Pay sessions and the full Storefront payment and completion sequence are unavailable.

## Accounts, orders and apps

- [Customer Account return previews](https://shopify.dev/docs/api/customer/2026-10/queries/returnCalculate) apply shop policy to fulfilled units of the signed-in customer’s order. Credits and taxes are negative, fees are positive and fees cannot turn a return into a charge. The preview makes no reservation. Submission checks available units again. On discounted orders, fields requiring the original split by discount target report an error when the order lacks that breakdown.
- The signed-in customer can read eligible draft orders, returns and their order links. A matching email alone does not authorize access to an assigned draft. The draft projection suppresses addresses and notes that could have belonged to an earlier customer.
- Customers can unskip eligible subscription cycles. Apps with the required scopes can pause, activate or cancel their own contracts. Payment recovery and ownership checks still apply. Subscription delivery option changes, payment method updates and arbitrary cycle rescheduling need separate support.
- Merchants can edit drafts, manage menus and redirects, publish pages and articles, work with gift card metadata, and move inventory during location deactivation. See [Admin workflows and limits](admin-graphql.md#merchant-workflows) before porting an app.
- The [Admin reference](admin-graphql.md) covers inventory client changes, product and variant search, counts, merchant metaobjects, translations, bulk operation visibility, discount codes, fulfillment and refund reads. An order can be closed and reopened. Updates accept a limited set of fields.
- [Order restrictions](../src/orders/fence.ts) prevent exchanges. An edited or exchanged order or an order with multiple Stripe sales cannot be returned or refunded by item. An amount refund remains possible subject to the payment balance and approval policy.
- For merchant workflows see the [merchant tracker](parity/merchant-gaps.md). For operating limits see [self-hosting](self-hosting.md) and the [payment adapter verification record](payments-release-runbook.md#adapter-verification-status). Shopify POS, its app marketplace, Liquid theme execution and Shopify-operated financial services are outside the headless engine.

## Upgrade notes

Apply [0920](../db/0920_customer_consent_sources.sql), [0921](../db/0921_app_pixel_settings.sql) and [0922](../db/0922_cart_billing_address.sql) before enabling the consent, app pixel and cart billing changes. Existing carts start without a separate billing address. Existing pixel connections keep their status.

Apply [migration 0906](../db/0906_return_fulfillment_lines.sql) before running the new return code. Earlier rows keep a null shipment reference. Apply [migration 0905](../db/0905_cart_delivery_address_identity.sql) before running the new cart code. Update existing inventory clients for the [required idempotency directive and explicit balance](admin-graphql.md#upgrading-inventory-clients). Keep the previous version of the service available until clients have migrated. For client contract checks against a disposable test database run `pnpm conformance:admin-graphql`. The [Storefront fixture inventory](../conformance/COVERAGE.md) explains what replay tests cover.
