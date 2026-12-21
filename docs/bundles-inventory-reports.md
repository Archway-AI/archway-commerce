# Bundles, inventory operations and reports (sprint A9, lane B)

Migration `db/0016_bundles_inventory_reports.sql`. All routes are under `/admin/v1/orgs/:orgId`; every write is a governed action (`cm.bundle.*`, `cm.inventory.*`) and 4xx bodies carry Shopify's `userErrors` (`{field, message, code}`) beside `error`.

## Bundles
`POST /bundles` (ProductBundleCreateInput: `title`, `components: [{productId, quantity, optionSelections: [{componentOptionId, name, values}]}]`, plus product fields and Archway's `priceMinor`), `PATCH /bundles/:productId` (`expectedVersion`), `DELETE /bundles/:productId`, `GET /bundles[/:productId]`.
A bundle is a product whose variants each have rows in `cm__bundle_components`. It has no inventory level. `base.cm__variant_sellable(org, variant, cart)` answers availability: for a bundle the minimum over its components of floor(sellable / quantity); components that are untracked or oversell never limit it. Checkout expands a bundle line into its components when it reserves (`src/checkout/start.ts`); commit, release and cancel follow the reservations and the ledger, so they move component stock only. The Storefront API shows `requiresComponents`, `components`, `groupedBy` and a `ComponentizableCartLine` whose `lineComponents` are `CartLine`s pointing back at it (the parent's price is shared out among them by list price).

### Bundles on orders (`db/0023_order_line_components.sql`)
An order line stays one line, priced as the bundle. `cm__order_lines.components` records the parts one unit was sold with (`variantId`, titles, `sku`, `quantity` per unit, `tracked`), taken from `cm__bundle_components` when the checkout starts (or a draft order is placed, or an order edit adds the line). Everything that moves stock for the line follows that record, never the bundle's current definition: cancel (`order_cancelled`), fulfilment and its cancellation, order edits, and a return's restock (`restock`, `return_line`) all move the parts, never the bundle, and untracked parts move nothing. The admin order shows each line's `components` (with `totalQuantity`); the Customer Account API shows `LineItem.group` and `groupTitle` (Shopify's `LineItemGroup`, the bundle as the parent). Lines placed before 0023 have no record and keep moving stock as before.

## Inventory operations
`inventoryItemId` is the variant's id. Adjustments, transfers and incoming stock are rows in the append-only ledger (`cm__inventory_adjustments`, now with `incoming_delta` and `note`); a level is its projection.
- `POST /inventory/adjustments` (InventoryAdjustQuantitiesInput; `name` is `available`, `on_hand` or `incoming`; Shopify's reasons)
- `POST /inventory/incoming/receive`, `PUT /variants/:variantId/low-stock-threshold` (`{locationId?, lowStockThreshold}`)
- Transfers: `POST/GET /inventory/transfers`, `GET/PATCH/DELETE /inventory/transfers/:id`, `POST …/ship`, `…/receive` (`lineItems: [{transferLineItemId, quantity, reason: ACCEPTED|REJECTED}]`), `…/cancel`. Statuses DRAFT, IN_TRANSIT, IN_PROGRESS, TRANSFERRED, CANCELED. Shipping takes the quantity off the origin's on hand and adds it to the destination's `incoming`; receiving moves it to on hand; rejected units are written off; cancelling returns what has not arrived to the origin.
- Low stock: a trigger on `cm__inventory_levels` queues `inventory_levels/low_stock` once each time the sellable quantity crosses to or under the threshold.

## Reports (read-only, `GET /reports/…`, `?from&to&interval=day|week|month|total&timezone`)
`sales`, `sales-by-product`, `sales-by-variant`, `orders`, `average-order-value`, `returning-customer-rate`, `inventory`, `low-stock`. The rules and metric names are at the top of `src/reports/reports.ts`; each report carries a `reconciliation` block against the order ledger.
