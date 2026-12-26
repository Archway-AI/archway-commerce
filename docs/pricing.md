# Pricing

All price arithmetic lives in one Rust crate, `crates/pricing`. The TypeScript code only loads data, calls the engine and shows the answer.

## What the engine does

One call takes a request (cart lines, discounts, the customer, the destination, the shop's shipping zones, the tax mode) and returns the whole price: line prices, discounts, shipping options, tax and the total.

- Money is an integer in minor units (`i64`, carried as decimal strings in JSON). There are no floats anywhere. Percentages are basis points. Rounding is half up and happens once per discount, on the eligible subtotal.
- Sale prices: `cm__scheduled_prices` rows whose window is open at the request's `now` replace the variant's price. The list price is the "compare at" price.
- Discounts: codes and automatic discounts; percentage, fixed amount, buy X get Y and free shipping; minimum subtotal or quantity; product, collection and customer eligibility; usage limits; once per customer. Two discounts combine only when each allows the other's class (product, order, shipping).
- Shipping: the most specific zone wins (a region, then a country, then `*`). Rates are flat, by weight or by subtotal, free over a threshold, or local pickup (a pickup rate has no zone and is always offered). A shop with no zones charges `cm__shops.flat_shipping_minor`.
- Tax: zero by default. With `shops.tax_mode = 'stripe_tax'` the checkout session turns on Stripe's automatic tax and the order takes the amount Stripe computed.

## The Wasm module

`src/pricing/engine.wasm` is the crate built for `wasm32-unknown-unknown`, committed next to its wrapper `src/pricing/engine.ts`. The module has no imports. Its exported functions use the same length-prefixed response format.

| Export | Meaning |
|---|---|
| `alloc(len) -> ptr` | Reserve `len` bytes in the module's memory. |
| `price(ptr, len) -> ptr` | Read a JSON request at `ptr`. Returns a pointer to a 4-byte little-endian length followed by that many bytes of JSON. |
| `price_cart(ptr, len) -> ptr` | Price a cart with the same rules. The paired TypeScript caller uses ordered fields for complete lines and decodes compact totals, allocations and discounts. |
| `allocate_refund(ptr, len) -> ptr` | Allocate a refund across the available funding sources. |
| `dealloc(ptr, len)` | Free a block. Free the answer with `len + 4`. |

External callers can keep using the named JSON `price` interface. The TypeScript client sends partial or extended cart lines as named objects to preserve defaults and validation. On `INVALID_REQUEST`, it resubmits named JSON so the diagnostic points to the original byte offset. The engine is pure and this retry performs no writes. Release or roll back the wrapper and the Wasm binary together.

Rebuild with `scripts/build-pricing-wasm.sh` after any change under `crates/pricing/src`. The build is reproducible (pinned toolchain, `Cargo.lock`, `--locked`, path remapping), and `src/pricing/engine.test.ts` fails when the committed file differs from a fresh build.

## Admin API (all under `/admin/v1/orgs/:orgId`, bearer token)

| Route | Action name | Default autonomy |
|---|---|---|
| `POST /discounts`, `PATCH/DELETE /discounts/:id` | `cm.discount.create`, `.update`, `.delete` | L1 |
| `POST /shipping/zones`, `PATCH/DELETE /shipping/zones/:id` | `cm.shipping_zone.create`, `.update`, `.delete` | L1 |
| `POST /shipping/zones/:id/rates`, `POST /shipping/pickup-rates`, `PATCH/DELETE /shipping/rates/:id` | `cm.shipping_rate.create`, `.update`, `.delete` | L1 |
| `POST /variants/:id/scheduled-prices`, `PATCH/DELETE /scheduled-prices/:id` | `cm.scheduled_price.create`, `.update`, `.delete` | L2 (L1 when the price drops more than 10 percent) |
| `PUT /tax` | `cm.tax.set_mode` | L1 |

None of these moves money. Reads are `GET /discounts`, `/discounts/:id`, `/shipping`, `/scheduled-prices`, `/tax` and `/tax/stripe-status`. The last one reads Stripe Tax's settings and registrations when `STRIPE_SECRET_KEY` is set (read-only) and answers `{"configured": false}` otherwise. Tax registrations are not edited here.

Every write queues an outbox row: `discounts/*`, `shipping_zones/*`, `shipping_rates/*`, `scheduled_prices/*`, and `shop/update` for the tax mode. They are stored but not delivered to the storefront.

A scheduled price is an overlay the cart and checkout read at the request's `now`. It never writes the variant's `price_minor` or `compare_at_minor`, so smart collections (which read those columns) are not resynced when one is created, changed or removed. A write that does change a variant's price (`cm.price.set`) resyncs them in its own transaction. The level of a scheduled-price action is the depth of the sale it touches: the planner passes the variant's price and the sale price as `fromMinor` and `toMinor`, as `cm.price.set` does.
