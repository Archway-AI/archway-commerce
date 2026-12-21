# Inventory states

How the engine holds a level's quantities, and how that maps to Shopify's inventory states. Migration: `db/0603_inventory_unavailable.sql`. Code: `src/inventory/`.

## The states

Shopify splits what a shop holds at a location into `available`, `committed` and four kinds of `unavailable` stock: `damaged`, `quality_control`, `safety_stock` and `other`. `on_hand` is all of them together. `incoming` is stock on its way and is not on hand.

Archway holds them like this in `cm__inventory_levels`:

| Column | What it is |
| --- | --- |
| `on_hand` | The sellable pool: units that are available, committed or reserved. |
| `committed`, `reserved` | Units in the pool that orders and open checkouts hold. |
| `damaged`, `quality_control`, `safety_stock`, `other_unavailable` | The four unavailable states. Never sold, never reserved. |
| `incoming` | Stock on its way (transfers, purchase orders). |

## The decision: the pool stays `on_hand`, the API reports the total

The database column `on_hand` is the pool, not Shopify's total. Everything that sells stock reads `on_hand - committed - reserved` (checkout reservations, `base.cm__variant_sellable()`, the low-stock trigger, the feeds), and none of it changes. The four states are new columns, so unavailable stock is never sellable by construction.

The API speaks Shopify:

- `onHand` (and `on_hand` in the `inventory_levels/update` payload, in the inventory report and in the quantity named `on_hand`) is `db.on_hand + damaged + quality_control + safety_stock + other_unavailable`.
- `available` is `db.on_hand - committed - reserved`.
- `unavailable` is `{ damaged, qualityControl, safetyStock, other, total }`. In event payloads the keys are snake case.

Where Archway differs from Shopify:

- Shopify's `on_hand` quantity name adjusts the total. Here adjusting `on_hand` or `available` changes the pool, the same as before this change, and adjusting an unavailable state changes that state only. The reported `on_hand` moves by the same delta in every case.
- `reserved` (units held by open checkouts) is its own number in the level view, so `onHand = available + committed + reserved + unavailable.total`.
- The quantity names for the unavailable states are `damaged`, `quality_control`, `safety_stock` and Archway's own `other_unavailable`; the API's `unavailable` object calls the last one `other`.

## Operations

- `POST /inventory/adjustments` (`cm.inventory.adjust`) takes the names `available`, `on_hand`, `incoming`, `damaged`, `quality_control`, `safety_stock`, `other_unavailable`.
- `POST /inventory/moves` (`cm.inventory.move`, level 2) is `inventoryMoveQuantities`. Each change moves `quantity` from one name to another at one location for one item. The names may be `available` or an unavailable state. `committed`, `reserved`, `incoming` and `on_hand` are refused with a userError (`INVALID_NAME`). Different locations, different items and the same name on both sides are refused too. A move leaves the total `on_hand` unchanged and writes one ledger row per side. All changes succeed or none does.
- A bucket cannot go below zero and the pool cannot go below what is committed and reserved. Either is a 409 with `INVALID_QUANTITY_TOO_LOW`.
- `PUT /variants/:id/stock` ("Set on-hand stock", `cm.inventory.set`) and the `onHand` of a variant in `PUT /products/:id/options` (the variant grid) set Shopify's total. The unavailable units stay as they are and the pool takes the rest: 13 entered with 3 damaged leaves 10 in the pool, never 13. A count below the unavailable units, or one that leaves the pool below what is committed and reserved, is a 409. The product read and `GET /inventory` report the same total as `onHand`, with `available` from the pool.

## The ledger

`cm__inventory_adjustments` stays append-only. It gains `actor` (the governance requester's display), `reference_uri` (Shopify's `referenceDocumentUri`), `unavailable_name` and `unavailable_delta`. A change to an unavailable state is one row naming the state; the pool columns of that row are zero. System movements (orders, fulfilments, seeds) leave `actor` empty.

Invariants (`scripts/check-invariants.sql`): `on_hand_equals_ledger` holds on the pool column as before. `bucket_equals_ledger` holds for each of the four states: the column equals the sum of the `unavailable_delta` rows that name it.

## Readers that mean "stock is here"

A level with only unavailable stock still holds stock. The trigger `cm__stock_at_active_location` fires for the four columns, so an inactive location cannot gain or keep them, and the location deactivation check counts them.

## Reads

- `GET /inventory/levels`: each level with `onHand` (total), `available`, `committed`, `reserved`, `incoming`, `unavailable`.
- `GET /inventory/items`: one row per inventory item with its levels and totals; filters `locationId`, `q` (product title, variant title, sku), `lowStock`, `tracked`, `includeUnstocked`; pages by `after` and `limit`.
- `GET /inventory/adjustments`: the ledger newest first, with `actor`, `referenceDocumentUri`, `locationName`, `unavailableName`, `unavailableDelta`; pages by `before` (older rows) or `after` (newer rows) and `limit`; `pageInfo.nextCursor` is the id to send next.
