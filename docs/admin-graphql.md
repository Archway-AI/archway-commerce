# Shopify Admin GraphQL API subset (`2026-10`)

Archway serves a subset of Shopify's Admin GraphQL API at `POST /admin/api/:version/graphql.json` across the rolling `2026-01` to `2026-10` version window (`src/http/api-version.ts`). Every supported version is served with `2026-10` behavior and sets `X-Shopify-API-Version: 2026-10`. Any version outside that window returns HTTP `404` with `extensions.code: "UNSUPPORTED_API_VERSION"`.

For OAuth apps and connectors that verify access tokens immediately after installation, Archway also serves the minimal REST Admin shop probe `GET /admin/api/:version/shop.json` across the same rolling `2026-01` to `2026-10` window (`src/admin-graphql/shop-rest.ts`). It accepts the same `X-Shopify-Access-Token` credentials as Admin GraphQL and returns basic shop metadata (`id`, `name`, `email`, `domain`, `myshopify_domain`, `currency`, `country_code`, `country_name`, `iana_timezone`, `weight_unit`, `taxes_included`, `money_format`, `money_with_currency_format`, `created_at`, `updated_at`).

## Schema generation

The zero-description SDL contract at `src/admin-graphql/schema.graphql` is generated from Shopify's `2026-10` Admin GraphQL type graph by `scripts/generate-admin-graphql-schema.ts` with all descriptions and deprecation reasons stripped. Do not edit the SDL by hand. Use a full versioned Admin API introspection response as input. A snapshot already pruned to an earlier Archway release lacks the new fields. Keep upstream JSON outside the public repository.

The generator excludes deprecated arguments and input fields before collecting their types. Snapshots with or without those deprecated inputs should produce the same SDL. Regenerate and check the contract with these commands.

```sh
node scripts/generate-admin-graphql-schema.ts --input /path/to/shopify-admin-2026-10-full.json
node scripts/generate-admin-graphql-schema.ts --input /path/to/shopify-admin-2026-10-full.json --check
```

Omit `--input` to fetch the versioned graph from Shopify’s public developer proxy. Use `--check` to compare it with the committed SDL without writing files.

Unsupported root fields and unsupported fields on supported types are pruned out of `schema.graphql`. Querying any unsupported field fails GraphQL validation with Shopify's `undefinedField` error shape (`message`, `locations`, `path`, `extensions: { code: "undefinedField", typeName, fieldName }`).

## Authentication, permissions, and PII

Send an existing Archway staff key, owner key, agent key, or shop-bound `ARCHWAY_ADMIN_TOKEN` in the `X-Shopify-Access-Token` header.

- Missing, unknown, revoked, or expired keys return HTTP `401` with `{"errors":"[API] Invalid API key or access token (unrecognized login or wrong password)"}`.
- Shop isolation is enforced by `src/shop/resolve.ts` (`resolveByStaffKey`). A key only accesses the shop that owns it.
- An agent key without the `customer_pii` scope receives `x-archway-pii: redacted`. Customer and order personal fields (`email`, `phone`, `firstName`, `lastName`, `defaultEmailAddress`, `defaultPhoneNumber`, `shippingAddress`, `billingAddress`, `defaultAddress`, `addresses`, `addressesV2`, an order's and a line's `customAttributes`, a `FulfillmentHold`'s `handle` and `reasonNotes`, and a `SubscriptionBillingAttempt`'s `errorMessage`) are returned empty or `null`, and personal search filters (`email`, `first_name`, `last_name`, `phone`) match nothing.
- A shared `ARCHWAY_ADMIN_TOKEN` reads queries in its bound shop and is refused on mutations unless `ARCHWAY_ADMIN_TOKEN_WRITES=1`.

## Supported queries

Resource connections use Relay cursor pagination (`first`, `after`, `last`, `before`, `reverse`, default `50`, max `250`), Shopify GIDs, and Shopify `query:` search syntax (bare terms, `"quoted strings"`, prefix `val*`, `field:value`, `>`, `>=`, `<`, `<=`, `-` / `NOT`, `AND`, `OR`, and parentheses).

Query `order(id: $id) { statusPageUrl }` with the order's Shopify GID to get a fresh status link on demand. The field follows the order's read scope and personal data permissions. It returns `null` when the shop has no usable `customer.secret` or the caller lacks access to personal data. The field takes no arguments and works independently of webhook opt-in.

The URL is a bearer credential for one order. Its holder can view the order and request a return if eligible. Links expire after 90 days. Staff can revoke an order's existing links with `POST /admin/v1/orgs/{orgId}/orders/{id}/status-links/revoke`. Rotating the shop's customer signing key (`customer.secret`) invalidates all existing order status links for that shop.

| Root query | Key nested fields | Supported `query:` filters |
| --- | --- | --- |
| `publicApiVersions` | Supported version handles | none |
| `productVariant`, `productVariants` | `sku`, `barcodes(first: 1) { nodes { value } }`, `price`, `product` | `id`, `product_id`, `title`, `product_title`, `product_type`, `vendor`, `tag`, `sku`, `barcode`, `inventory_quantity`, `taxable` |
| `bulkOperations` | Jobs visible to this caller, including expired results | `id`, `created_at`, `operation_type`, `status` |
| `fulfillment`, `fulfillmentOrder`, `refund` | Existing order projections, with the same order history window and field permissions | ID only |
| `shop` | `primaryDomain`, `currencyFormats`, `billingAddress` | none |
| `products`, `product`, `productByHandle` | `variants`, `media`, `featuredMedia`, `collections`, `options`, `seo`, `priceRangeV2`, `totalInventory`, `metafield` on products and variants | `title`, `handle`, `status`, `vendor`, `product_type`, `tag`, `sku`, `barcode`, `id`, `gift_card`, `inventory_total`, `created_at`, `updated_at`, `published_at` |
| `collections`, `collection` | `products`, `productsCount`, `image`, `seo`, `ruleSet`, `metafield` | `title`, `handle`, `id`, `collection_type`, `updated_at` |
| `orders`, `order` | `lineItems`, `transactions`, `fulfillments`, `fulfillmentOrders`, `refunds`, `customer`, addresses, money sets | `name`, `status`, `financial_status`, `fulfillment_status`, `tag`, `email`, `sku`, `customer_id`, `id`, `created_at`, `processed_at`, `updated_at` |
| `customers`, `customer` | `defaultEmailAddress`, `defaultPhoneNumber`, `defaultAddress`, `addresses`, `addressesV2`, `orders`, `numberOfOrders`, `amountSpent` | `email`, `first_name`, `last_name`, `phone`, `tag`, `tags`, `tax_exempt`, `accepts_marketing`, `email_marketing_state`, `id`, `created_at`, `updated_at` |
| `inventoryItems`, `inventoryItem`, `inventoryLevel` | `inventoryLevels`, `inventoryLevel`, `quantities`, `location`, `variants`, `measurement`, `unitCost` | `sku`, `tracked`, `requires_shipping`, `id` |
| `locations`, `location` | `address`, `inventoryLevels` | `name`, `active`, `id`, `city`, `country` |
| `codeDiscountNode`, `codeDiscountNodeByCode` | `codeDiscount` with basic, free shipping or buy X get Y details | none |
| `node`, `nodes` | Polymorphic lookup across all supported node GID types | none |

### Counts, content and translations

Use `productsCount`, `productVariantsCount`, `ordersCount`, `customersCount`, `collectionsCount` and `locationsCount` with the resource's supported filters. A count above the default limit of 10,000 reports `AT_LEAST`. Pass `limit: null` for an uncapped count. Locations include inactive rows by default for counting. Variant timestamp filters and saved searches are unavailable.

Read merchant content with `metaobject`, `metaobjectByHandle`, `metaobjects`, `metaobjectDefinition`, `metaobjectDefinitionByType` and `metaobjectDefinitions`. The API excludes app-reserved types. Built-in section definitions are read-only.

Use `availableLocales` for supported base languages and `shopLocales` for configured store languages. List translation sources with `translatableResources` for products, collections, articles, pages and shop policies. Fetch source text and digests via `translatableResource` or `translatableResourcesByIds` for products, variants, collections, pages, articles, shop policies and menu items. Send the current source digest on registration. Each register or remove call accepts a single locale and at most one market. Omit the market for global changes.

### Merchant workflows

| Workflow | Supported behavior | Limits |
| --- | --- | --- |
| Payment authorizations | Use `orderCapture` or `transactionVoid` with the successful authorization’s ID. Supply a unique `Idempotency-Key` and reuse it after a lost response. Read `totalCapturableSet` after edits and tender holds. | A named person is required. One capture closes the authorization. A reduced capture requires a documented reduction, supported route and compatible taxes. |
| Saved methods | Read `customerPaymentMethod` with `read_customer_payment_methods`. Use `showRevoked` to include a revoked card. `customerPaymentMethodSendUpdateEmail` queues a notice for the selected card with `write_customers`. | The shop controls the template, sender and destination. Custom mail headers and content are rejected. Mandates cover active merchant-initiated stored-card consent. |
| Marketing consent | Use `customerEmailMarketingConsentUpdate` and `customerSmsMarketingConsentUpdate` with `write_customers`. Read the current decision from the default email address or phone number. | Replacing a contact requires a fresh opt-in. The legacy importer skips pending email decisions. |
| Saved addresses | Query a customer’s address by ID with customer and personal data access. Saved addresses have creation times. Order snapshots omit unknown dates. | No geocoding. Coordinates remain unvalidated. |
| App pixels | Use `webPixel`, `webPixelCreate`, `webPixelUpdate` and `webPixelDelete` for [app-owned settings](custom-pixels.md#app-pixel-settings). | An app can configure its own installed extension. Only a merchant can authorize connection. |
| Order edits | Begin an edit, stage items, change quantities, apply or replace a line discount, and add, update or remove shipping. Review the calculated order and commit with `write_order_edits`. | Native shop-currency orders only. Each editor can access only its own sessions. No location override or per-item tax exemption. Update only shipping lines added in this edit. |
| Tender history | Read `tenderTransactions` in processing order with `read_orders`. Refunds reduce the amount. Follow the cursor through transactions at the same time. | Shows current settlements. The provider label and recorded time stand in for payment method and processing time. Historical imports may be aggregated. Staff, card details and a complete reversal journal are unavailable. |
| Payment reminders | Call `paymentReminderSend` with the ID of a dated, unpaid schedule and `write_orders`. A successful request queues one notice. Reuse the same key to retry. | Limited to one reminder per order in 24 hours. Delivery checks the balance again and falls back to the order status link if the deferred checkout link expired. This operation never charges a card. |
| Cancellation | Call `orderCancel` with `write_orders`. Choose whether to restock, set a reason and optionally add a private staff note. Set `notifyCustomer` to send email. Check `orderCancelUserErrors` and the returned job. | Authorizations are voided. A request to refund captured funds inline is rejected before cancellation. Submit a separate governed refund with `refundCreate`. The cancellation finishes synchronously on success. |
| Manual payments | Use `orderMarkAsPaid` or `orderCreateManualPayment` to record the full amount received on a pending manual order. Check `canMarkAsPaid` and read the resulting sale. | Requires `write_orders`. No partial payments, backdating, arbitrary gateway names or card captures. |
| Refunds | `refundCreate` verifies transaction parents, gateway and currency against the actual payment allocation. The mutation, order and node reads group all legs of that request. | Send the calculated amounts per payment. Over-refunding and replacement gift cards are unavailable here. A key from an older release that discarded payment or restock details may conflict. Verify its receipt before considering another request. |
| Returns | Use `read_returns` for reasons, eligible units, `returnCalculate` previews and returns. Request or create returns, approve or decline requests and close eligible returns with `write_returns`. The default policy uses `read_legal_policies`. | Returnable shipment details need order or matching fulfillment access. Choose a fulfillment line and submit separate requests for different shipments of the same order line. If earlier claims lack a shipment ID, the API withholds ambiguous units. Historical lines without a known shipment return a field error when you select `fulfillmentLineItem`. Processing, exchanges, refunds, reverse shipping, notifications and cancellation or reopening are separate workflows. |
| Fulfillment | List fulfillment orders and move or reschedule them. Record carrier events, view event history, update tracking and cancel a fulfillment. | Routing requires a merchant-managed or third-party write grant. Assigned access follows the app’s active service locations. Carrier events require `write_fulfillments`. Tracking supports one package. Archway can also schedule an open fulfillment order. |
| Purchase orders | Read open orders, supplier names, destinations and line costs with `read_inventory_purchase_orders`. | Drafts show as `DRAFT`. Ordered and received purchases show as `ORDERED` until closure. Native purchase order writes remain separate. |
| Markets | Use `read_markets` to page markets, read country conditions and resolve currency and tax settings. Use `write_markets` to create, update and delete markets. | One currency per market and a single market per country. New markets default to draft status and the shop currency. Currency pairs share a rate across the shop. Change a shared rate through the exchange rate API. |
| Sales channels | Read channels, publications, publication membership and counts with `read_publications`. Use `publishablePublish` or `publishableUnpublish` with `write_publications` for a product or collection. | One publication per channel. Use up to 50 immediate destinations. Catalog bindings, scheduled publication and remote channel sync are unavailable. Included products reflect assignment. Published products also require an enabled channel, active status and a publication time that has arrived. |
| Inventory transfers | Read transfers and shipments with their respective scopes. Create, duplicate, edit and cancel transfers. Pack or repack draft shipments, dispatch them, update tracking and barcodes, and receive units. | Locations and inventory items require their own grants. Location snapshots link to current locations. Route changes stop once a shipment exists. Receiving supports acceptance and rejection. Ready-to-ship reservations and custom shipment dates are unavailable. |
| Automatic discounts | With `write_discounts`, create, update, activate, deactivate and delete basic, free shipping and buy X get Y discounts. Use `read_discounts` to search and count both discount methods. Code search includes secondary redeem codes. | Product and collection details require catalog access. The engine does not support segment targeting, per-order reward caps, discount tags or separate recurring line controls. |
| Code discounts | Create and update basic, free shipping and buy X get Y codes. Activate, deactivate or delete them with `write_discounts`. | The code and type are fixed. Free shipping requires a destination selection and can cap the shipping price. Buy X get Y requires a quantity and a percentage reward. Both sides must use the same items or disjoint product lists. |
| Subscription failure | Mark a merchant-billed contract failed with `subscriptionContractFail`. Apps need `write_own_subscription_contracts` and must own the contract. | An unresolved charge blocks the change. See [renewal and delivery rules](subscriptions.md). |
| Contract details | Read a subscription line’s recurring unit price, variant image and the shipping, local delivery or pickup option on the contract. | Fixed recurring prices have no scheduled adjustments. Live images require product read access. Delivery details require a visible origin when one is recorded. |
| Product discovery | Page through distinct `productTags`, `productTypes` and `productVendors`. Look up collections by ID, handle or unique metafield. Delete a collection by ID. | Custom IDs require an explicit namespace and an existing merchant definition with unique values enabled. |
| Identifiers | Look up variants, customers and locations by ID or custom ID. Customers also support email or phone. Supply exactly one identifier. | Contact searches require personal data access. Ambiguous matches return null. `orderByIdentifier` uses the order ID and the caller's order history window. |
| Content | List, create, edit and delete blogs, articles and pages. Read authors, tags, counts and merchant metafields. | Admin reads can include drafts. Storefront publication rules still apply. Unpublish a live page before rescheduling it. |
| Store policies | Use `shop.shopPolicies` and `shopPolicyUpdate` with legal policy scopes. | The editor sanitizes rich text. Saving an empty body clears the policy. |
| Menus and redirects | Read and write three-level menus and URL redirects with `read_online_store_navigation` or its write grant. Pass the complete item tree and retain existing item IDs on update. | Omitted items are removed. An ID from a different menu or a repeated ID rejects the update. Redirect loops are refused. |
| Draft orders | Read, count, create, update and delete drafts, including lines and fixed discounts in the shop currency. | Completion, invoicing, automatic discounts and B2B purchasing are outside this adapter. |
| Gift cards | Read masked cards and balances, update expiry or note and request deactivation. | No code issuance, credit or debit through this API. Personal data permissions apply to notes and note searches. |
| Customers | Create, edit, delete or select a default address. Add, remove or replace regional tax exemptions. | Recording regional exemptions leaves the checkout `taxExempt` flag unchanged. |
| Segments | Read, count, create, update and delete customer segments. Combine supported predicates with `AND`, `OR` and parentheses. | Personal data access is required. The supported predicates cover tags, order count, spending and email or SMS subscription status. |
| Metafields | Read definitions, supported types and values. Create, edit, pin, unpin or delete merchant definitions. Delete values with `metafieldsDelete`. | App-owned definitions and direct deletion of order values are excluded. Removing a definition retains values unless explicitly requested. |
| Inventory | Discover supported quantity names with `inventoryProperties`. Physical `on_hand` includes committed, reserved, damaged, quality control, safety stock and other unavailable units as well as available units. | Incoming stock remains separate. Usage flags reflect tracked levels and retained ledger and reservation history. |
| Locations | Add and edit merchant locations. Activate or deactivate with a unique `@idempotent(key: $key)` per logical change. | Service-managed locations, deletion and local pickup setup are outside these mutations. |

`webhookSubscriptionsCount` observes the same installation boundary as the subscription list. `discountCodesCount` includes the first and bulk-added codes, accepts code text and usage filters, and does not support creation-date filters.

For example, after creating a merchant collection definition with unique values, look up its owner with this query.

```graphql
query ByWarehouseReference($value: String!) {
  collectionByIdentifier(identifier: {
    customId: {namespace: "warehouse", key: "reference", value: $value}
  }) {
    id
    handle
    title
  }
}
```

## Supported mutations and governance

Every mutation delegates to an existing governed action in `src/governance/actions.ts`. There is no second write path. Use `X-Archway-Approval: required` to request approval. For inventory writes and location activation and deactivation use the directive below. Each `refundCreate` field requires `@idempotent(key: $key)`. An `Idempotency-Key` header alone is insufficient. If present, it must match the field key. Other governed mutations can use the `Idempotency-Key` header.

| GraphQL mutation | Governed action | Default level | Money moving |
| --- | --- | --- | --- |
| `productCreate` | `cm.product.create` (plus `cm.product_media.set` and `cm.collection.update` when `media` or `collectionsToJoin` are given) | 2 | No |
| `productUpdate` | `cm.product.update` (plus `cm.product_media.set` and `cm.collection.update` when given) | 2 | No |
| `productVariantsBulkUpdate` | `cm.price.set` (when price changes) or `cm.variant.update` | 2 (level 1 when price changes by more than 10%) | No |
| `inventoryActivate`, `inventoryItemUpdate` | `cm.inventory.activate`, `cm.inventory.item_update` | 2 | No |
| `inventorySetQuantities`, `inventoryAdjustQuantities` | `cm.inventory.adjust` | 2 | No |
| `inventoryMoveQuantities` | `cm.inventory.move` | 2 | No |
| `inventoryTransferCreate`, `inventoryTransferDuplicate` | `cm.inventory.transfer_create` | 2 | No |
| `inventoryTransferEdit`, `inventoryTransferSetItems`, `inventoryTransferRemoveItems` | `cm.inventory.transfer_update` | 2 | No |
| `inventoryTransferCancel` | `cm.inventory.transfer_cancel` | 2 | No |
| `inventoryTransferDelete` | `cm.inventory.transfer_delete` | 1 | No |
| `inventoryShipmentAddItems`, `inventoryShipmentRemoveItems`, `inventoryShipmentUpdateItemQuantities`, `inventoryShipmentSetTracking`, `inventoryShipmentSetBarcode` | `cm.inventory_shipment.update` | 2 | No |
| `inventoryShipmentDelete` | `cm.inventory_shipment.delete` | 1 | No |
| `inventoryShipmentCreateInTransit` | `cm.inventory_shipment.create_in_transit` | 2 | No |
| `publishablePublish`, `publishableUnpublish` | `cm.channel.publish` | 1 | No |
| `marketCreate`, `marketUpdate`, `marketDelete` | `cm.market.create`, `cm.market.update`, `cm.market.delete` | 1 | No |
| `inventoryShipmentCreate`, `inventoryShipmentMarkInTransit`, `inventoryShipmentReceive` | `cm.inventory_shipment.create`, `cm.inventory_shipment.ship`, `cm.inventory_shipment.receive` | 2 | No |
| `orderCancel` | `cm.order.cancel` | 1 | No |
| `paymentReminderSend` | `cm.order.send_payment_reminder` | 1 | No |
| `orderClose`, `orderOpen` | `cm.order.close`, `cm.order.open` | 2 | No |
| `subscriptionContractFail` | `cm.subscription.fail` | 2 | No |
| `subscriptionContractPause`, `subscriptionContractActivate`, `subscriptionContractCancel` | `cm.subscription.pause`, `cm.subscription.resume`, `cm.subscription.cancel` | 2 | No |
| `metaobjectCreate`, `metaobjectUpdate`, `metaobjectUpsert`, `metaobjectDelete` | `cm.metaobject.*` | 2, delete 1 | No |
| `metaobjectDefinitionCreate`, `metaobjectDefinitionUpdate`, `metaobjectDefinitionDelete` | `cm.metaobject_definition.*` | 2, delete 1 | No |
| `translationsRegister`, `translationsRemove` | `cm.translation.upsert`, `cm.translation.delete` | 2 | No |
| `tagsAdd`, `tagsRemove` | `cm.order.update`, `cm.product.update`, or `cm.customer.update` | 2 | No |
| `orderUpdate` | `cm.order.update` | 2 | No |
| Order edit staging | `cm.order_edit.begin` and staged line, discount and shipping actions | 2 | No |
| `orderEditCommit` | `cm.order_edit.commit` | 1 | Yes |
| `orderMarkAsPaid`, `orderCreateManualPayment` | `cm.order.mark_as_paid` | 1 | Yes |
| `returnProcess` without refund, `reverseFulfillmentOrderDispose` | `cm.return.process`, `cm.return.dispose` | 2 | No |
| `returnProcess` with an original-payment refund | `cm.payment.refund` | Refund policy | Yes |
| `returnRequest`, `returnCancel`, `returnClose`, `returnReopen` | `cm.return.request`, `cm.return.cancel`, `cm.return.close`, `cm.return.reopen` | 2 | No |
| `returnCreate`, `returnApproveRequest`, `returnDeclineRequest` | `cm.return.create`, `cm.return.approve`, `cm.return.decline` | 1 | No |
| `fulfillmentOrderMove`, `fulfillmentOrderReschedule` | `cm.fulfillment_order.move`, `cm.fulfillment_order.reschedule` | 2 | No |
| `fulfillmentTrackingInfoUpdate`, `fulfillmentCancel`, `fulfillmentEventCreate` | `cm.fulfillment.update`, `cm.fulfillment.cancel`, `cm.fulfillment_event.create` | 2 | No |
| `discountAutomaticBasicUpdate`, `discountAutomaticActivate`, `discountAutomaticDeactivate`, `discountAutomaticDelete`, `discountCodeBasicUpdate`, `discountCodeActivate`, `discountCodeDeactivate`, `discountCodeDelete` | `cm.discount.update`, `cm.discount.delete` | 1 | No |
| `refundCreate` | `cm.payment.refund` | 2 (level 1 at 50.00 or more) | Yes |
| `fulfillmentCreate` | `cm.fulfillment.create` | 2 | No |
| `customerCreate` | `cm.customer.create` | 2 | No |
| `customerUpdate` | `cm.customer.update` | 2 | No |
| `collectionCreate` | `cm.collection.create` | 2 | No |
| `collectionUpdate` | `cm.collection.update` | 2 | No |
| Free shipping and buy X get Y updates, automatic or code | `cm.discount.update` | 1 | No |
| Basic, free shipping and buy X get Y creation, automatic or code | `cm.discount.create` | 1 | No |
| `metafieldsSet` | `cm.metafield.set` | 2 | No |
| `fulfillmentOrderHold` | `cm.fulfillment_order.hold` | 2 | No |
| `fulfillmentOrderReleaseHold` | `cm.fulfillment_order.release_hold` | 2 | No |

### Receiving returned items and recording their disposition

Read [Return.reverseFulfillmentOrders](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ReverseFulfillmentOrder) on an approved return or look up a reverse order by ID. Commerce groups return lines by shipment. It can only identify a group when the original shipment is known. Apps need `read_returns`. Reading an order, its fulfillment lines or the restocking location also requires the corresponding grants.

Use [returnProcess](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/returnProcess) with the return ID and the quantities received for each return line. To put items back into inventory in the same operation, include the matching reverse line ID, quantity, `RESTOCKED` and an active location. A warehouse can also use [reverseFulfillmentOrderDispose](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/reverseFulfillmentOrderDispose) separately. A disposition alone leaves processed quantities unchanged. Supply a new `Idempotency-Key` header for each batch and reuse it on retry. Both writes require `write_returns`. Commerce rejects a disposition spanning multiple returns. A fully disposed shipment displays as closed. This status rule awaits verification against a live store.

Standalone governance can issue an original-payment refund in `financialTransfer.issueRefund.orderTransactions`. Each entry needs the original payment transaction ID and amount in the order currency. Apps also need `write_orders`. Approval reserves credit. Only execution commits the receipt, stock movements, events and refund plan, then submits the payment. Retry an uncertain provider result with the original key. A declined payment can leave goods already received. Set `notifyCustomer` to request one receipt email or, for a refund, one refund email. The default is silent.

Exchange processing, duty and shipping credits, tips, over-refunding, alternative refund methods and composite refunds through Base are unavailable. Reverse delivery tracking and third-party confirmations remain open. A direct refund can consume the available stock without identifying the shipment. Its reverse order can therefore remain open.

### Following a return's refunds

Use [Return.refunds and Return.transactions](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Return) to page through the refunds and tender transactions linked to one return. Follow [Refund.return](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Refund) in the other direction. An order refund issued independently has a null return. Apps need access to both returns and orders to traverse these links. For settlement, check the transaction status.

Closing, reopening or canceling a return records its place in the order's payment history. A retry of that transition shows the tender statuses and amounts booked then, even if a later payment event has an earlier provider timestamp. A provider reservation with no booked transaction stays out of the receipt. A fresh query shows the current settlement. Older receipts without a recorded sequence use the original execution time as a fallback.

### Canceling an unprocessed return

Use [returnCancel](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/returnCancel) with a return ID and `write_returns`. Only an open return can be canceled. Receipt, restock, a refund, an outstanding label purchase, a purchased label or a canceled fulfillment can prevent cancellation. A successful cancellation restores the original shipment's returnable quantity. It preserves the approval time and publishes `returns/cancel` once. It does not move inventory or issue a refund.

Retry the same request with its original key. To accept the goods after cancellation, create a new return. A canceled return cannot be reopened. The deprecated notification argument and marketplace-only grants are unsupported.

### Reopening a return

Use [returnReopen](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/returnReopen) with the closed return's ID. Apps need `write_returns`. Marketplace grants remain unsupported. Reopening clears `closedAt` and keeps the original approval, receipts, restocks and refunds. It emits `returns/reopen` once.

Use a new idempotency key for each close or reopen. A retry shows the original status, closure time and processed quantities even after another transition. An approval fails if the return has changed or the requesting app lost access. Pending close requests made before version tracking require resubmission.

### Previewing order edits

Use the `Order` ID for `orderEditBegin`. The result contains both a `CalculatedOrder` and an `OrderEditSession`. Subsequent operations accept either ID. Use the calculated line ID for quantity changes. Read new items from `addedLineItems` and changes to pre-existing items from `lineItems`. Read discount IDs from `addedDiscountApplications` for `orderEditUpdateDiscount` or `orderEditRemoveDiscount`.

A positive `totalOutstandingSet` means the customer owes money. A negative amount means the order has a credit. Commit leaves settlement for a separate action. The commit request binds the signed balance and versions of both the order and the session. Resolve pending taxes before requesting approval. If the terms change while the request is under review, refresh the preview and request a new approval.

Use a different idempotency key for each logical change and keep that key unchanged when retrying. An edit with a return or an item refund can be restricted by the existing order rules. A manual payment records money already received outside checkout. It does not contact a card provider to charge the customer.

### Stocking an inventory item

Use `write_inventory` for [inventoryActivate](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/inventoryActivate). Include `@idempotent(key: $key)` and specify the initial available or on-hand quantity. Both quantities must agree if supplied together. Only a tracked item at a new, active location can be stocked this way. Use quantity adjustments for an existing level.

Use `inventoryItemUpdate` for SKU, tracking, shipping, weight, cost, country of origin and harmonized system code. Weight is stored in whole grams and cost in the shop currency. Read `unitCost` with inventory access. Use `variants(first: 1) { nodes { id sku } }` for the linked variant.

### Receiving inventory

Use `write_inventory_transfers` for transfer changes, `write_inventory_shipments` to create, edit, delete and dispatch shipments, and `write_inventory_shipments_received_items` to receive stock. Select shipment fields only with shipment read access. Include `@idempotent(key: $key)` on `inventoryTransferCreate`, `inventoryTransferDuplicate`, `inventoryTransferSetItems`, `inventoryShipmentCreate`, `inventoryShipmentCreateInTransit`, `inventoryShipmentAddItems` and [`inventoryShipmentReceive`](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/inventoryShipmentReceive).

A draft consumes capacity on its transfer. Remove or change items by shipment line ID. Delete the draft to remove the last line. Repacking changes the version, so an earlier dispatch approval cannot ship different quantities. Immediate dispatch checks creation and shipping policies and moves stock in the same transaction. Barcodes are unique per shop and searchable with `barcode:BOX-1`.

Retries return the recorded item quantities. Related locations, catalog items and shipment links are live reads. A later route change invalidates a pending shipment creation. An app cannot reuse another caller’s idempotency key to retrieve a stored result.

### Upgrading inventory clients

**Breaking change for earlier Archway clients.** [Set](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/inventorySetQuantities), [adjust](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/inventoryAdjustQuantities) and [move](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/inventoryMoveQuantities) each require `@idempotent(key: $key)`. Generate a unique key for each logical mutation and reuse it with the same input on retry. If you also send an HTTP idempotency key it must agree with the directive.

```graphql
mutation CorrectStock($key: String!, $input: InventoryAdjustQuantitiesInput!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
    inventoryAdjustmentGroup { id changes { name delta quantityAfterChange } }
    userErrors { field code message }
  }
}
```

Send one to 250 changes. Each quantity and both ends of each move must include `changeFromQuantity`. Supply the balance last read to detect a concurrent write. A stale balance returns `CHANGE_FROM_QUANTITY_STALE`. Use explicit `null` only when intentionally skipping the comparison. Moves reclassify inventory at one location. Use a transfer for a different location.

### Tier-1 mutation inputs

A supported input type can include fields that Archway refuses. The payload's `userErrors` identifies each refusal by input path.

Replaying a governed write with its original key does not repeat the write or its events. Customer, collection, and fulfillment-order objects in the payload use the current shop-scoped node data.

| Mutation | App scope | Supported inputs and restrictions |
| --- | --- | --- |
| `customerCreate`, `customerUpdate` | `write_customers` | Email, first and last name, phone, locale, note, tags, `taxExempt`, and `taxExemptions`. Create requires email and update requires `id`. Create rejects `id`. Both reject `metafields`, `emailMarketingConsent`, `smsMarketingConsent`, `whatsAppMarketingConsent`, and `multipassIdentifier`. An Archway agent key needs `customer_pii` to create a customer or supply an email on update. |
| `collectionCreate`, `collectionUpdate` | `write_products` | Title, handle, HTML description, SEO, and image with an HTTPS `src` and optional `altText`. The sort orders are `MANUAL`, `BEST_SELLING`, `ALPHA_ASC`, `PRICE_ASC`, and `CREATED_DESC`. Create requires title and derives a missing handle from it. Update requires `id`. These mutations reject `image.id`, `templateSuffix`, `metafields`, and collection source fields. Update also rejects automatic redirects and returns `job: null`. |
| `discountCodeBasicCreate` | `write_discounts` | Code, title, dates, usage limit, once per customer, simple combination flags, and minimum quantity or subtotal. Supports a percentage from 0.0001 to 1 with up to four decimal places, or a fixed amount in the shop currency. The discount can apply to all items, selected products, or selected collections. Omit `context` or use `context.all: ALL`. Unsupported inputs include discount tags, recurring cycles, purchase-type flags, quantity-based benefits, fixed amounts per item, product variants, removal selectors, and combination tags. |
| `metafieldsSet` | `write_products` for products, variants, and collections; `write_orders` for orders; a batch needs the scope of every owner type in it | Sets one to 25 metafields across products, variants, collections, and orders in one transaction. A batch missing any owner's scope is refused with `ACCESS_DENIED` before anything is written. Supply an explicit namespace, key, value, and a type when a definition does not supply it; a definition's validations apply to every owner type. Pass the previous `compareDigest` for a conditional update or explicit `null` for create-only. Omit it for an unconditional write. A stale condition rejects the full batch. See [conditional writes](shopify-compatibility.md#conditional-metafield-writes). Read through `metafield(namespace:, key:)` on the owning resource (an order's value also needs `read_customers`). An order's value is never stored in governance history: the request keeps the owner, namespace, key, type, value length, and a keyed digest, so an order metafield write that waits for approval fails when approved and must be sent again. Order metafield writes send no webhook. Erasing a customer redacts the metafields of their orders. |
| `fulfillmentOrderHold` | Any of `write_assigned_fulfillment_orders`, `write_merchant_managed_fulfillment_orders`, or `write_third_party_fulfillment_orders` | Takes a stored fulfillment order ID, reason, optional notes, handle, and external ID. Omit line items or supply all remaining lines and quantities. Partial holds and `notifyMerchant: true` are refused. The payload returns `remainingFulfillmentOrder: null`. |
| `fulfillmentOrderReleaseHold` | Same fulfillment-order scopes as hold | Takes a stored fulfillment order ID and optional `holdIds` or `externalId`. When several holds are active, supply a selector. Holds do not record an owning app. Read active holds through `order.fulfillmentOrders`. |

### Governance approval and denial `userErrors`

When governance pauses or denies a mutation, the HTTP status stays `200` and the mutation payload returns `userErrors` in Shopify's shape (`{ field, message, code }`):

- `PENDING_APPROVAL`: The action requires human approval (for example, a refund of 50.00 or more, a price change above 10% by staff or an agent, or a call with `X-Archway-Approval: required`). The `message` includes the governance request ID, the `x-governance-request` header carries the same ID, and `extensions.governance` returns `[{ action, requestId, status, code, level, reason, approvals }]`. Approving the request at `POST /admin/v1/orgs/:orgId/approvals/:requestId/approve` executes the original write.
- `GOVERNANCE_DENIED`: The action was denied by policy (level 0 `observe_only`), refused because the caller used a read-only shared admin token, or has no configured executor (for example `refundCreate` when Stripe is not configured).
- `refundCreate` returns `OUTCOME_UNKNOWN` when Stripe could have issued the refund. Commerce keeps the reservation open. To recover the result, repeat the original input with the same `@idempotent(key: $key)` value. For a request made with an older client, use its original `Idempotency-Key` header value as the field key. Earlier receipts may lack the original shipping choice, so check the refunded amount before taking further action.

## Rate limiting and `extensions.cost`

Every executed Admin GraphQL response includes Shopify's `extensions.cost` object:

```json
{
  "extensions": {
    "cost": {
      "requestedQueryCost": 12,
      "actualQueryCost": 4,
      "throttleStatus": {
        "maximumAvailable": 2000,
        "currentlyAvailable": 1996,
        "restoreRate": 100
      }
    }
  }
}
```

- Cost rules: scalar or enum `0`, object or interface `1`, connection `2 + pageSize * childCost` (default `50`, max `250`), mutation root field `10 + childCost`, minimum `1`.
- Before execution, `requestedQueryCost` is checked against the single-query limit (`1000`, returns `MAX_COST_EXCEEDED`) and the caller's leaky bucket (`2000` max, `100` points/sec restore, returns `THROTTLED`).
- After execution, `actualQueryCost` is computed from the returned data and unused points (`requestedQueryCost - actualQueryCost`) are refunded to the bucket.

## Intentional departures from Shopify's full Admin GraphQL API

1. **Governance error codes in schema**: `UserError` adds an optional `code: String` field. The variant bulk update, inventory set, discount, metafield, and fulfillment hold error enums add `PENDING_APPROVAL` and `GOVERNANCE_DENIED`. The fulfillment hold enums also add `INVALID`. Existing Shopify queries selecting `userErrors { field message }` work unchanged.
2. **`productCreate` default variant**: `productCreate` runs `cm.product.create` only and does not create an implicit default variant unless variants are created separately.
3. **UUID-backed GIDs**: Entities with Postgres `legacy_id` columns (`Product`, `ProductVariant`, `Collection`, `Order`, `Customer`, `InventoryItem`, `Fulfillment`, `FulfillmentOrder`, `MediaImage`) use numeric Shopify GIDs. Entities stored with UUID keys only (`Location`, `LineItem`, `OrderTransaction`, `Refund`, `FulfillmentOrderLineItem`) use `gid://shopify/<Type>/<uuid>` and emit a deterministic `legacyResourceId` where `UnsignedInt64!` is required.
4. **Untouched orders and `FulfillmentOrder`**: Before the first fulfillment is created on an order, `order.fulfillmentOrders` exposes an open `FulfillmentOrder` with `gid://shopify/FulfillmentOrder/<orderLegacyId>`. Passing it to `fulfillmentCreate` resolves to that order and creates the persisted fulfillment order inside `cm.fulfillment.create`.
5. **`orderUpdate` fields**: Supports `note`, `tags` and `shippingAddress`. An unsupported field rejects the entire update, including any supported fields sent alongside it.
6. **`productVariantsBulkUpdate` per-variant governance**: Input validation runs across all variants first, then each variant executes through its own governed action (`cm.price.set` or `cm.variant.update`). If one variant pauses for approval (`PENDING_APPROVAL`), earlier variants in the same list stay committed and the paused variant is reported in `userErrors` and `extensions.governance`.
7. **In-memory leaky bucket**: The cost throttle bucket is tracked per `(orgId, actorId)` in process memory, matching `src/orders/rate-limit.ts`'s local fallback behavior.
8. **Access tokens and scopes**: the endpoint accepts an app's access token as well as an Archway key. A token's scopes decide each field with Shopify's `ACCESS_DENIED` error. The departures and the scope list are in [apps.md](apps.md).
9. **`refundCreate` that would make a replacement gift card**: a refund that cannot go back to a gift card that paid for the order (the card is disabled or expired) puts the rest on a new card, whose code is shown once in the answer of `POST /admin/v1/orgs/{orgId}/orders/{id}/refunds`. Shopify's `RefundCreatePayload` (`order`, `refund`, `userErrors`) has no field for a code, and adding one would depart from the schema, so `refundCreate` refuses such a refund for every caller, before any money moves, with a `userErrors` entry (`CONFLICT` for a person, `ACCESS_DENIED` for an agent key without `customer_pii`) that names the admin route. The executor checks it again from the request's `surface` parameter. A refund Stripe or the cards can take on their own is made on GraphQL as before.
