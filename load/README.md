# load/: how fast and how big the engine can go

Prework for C1. Everything here runs against databases named `commerce_l*` on the droplet's Postgres 18, behind the real app with an in-process FakeStripe. Nothing calls out.

| File | What it does |
| --- | --- |
| `server.ts` | The app on `LOAD_PORT` (default 4715) with FakeStripe and an admin token. Every response carries `x-db-statements`, the statements that reached Postgres while it ran (exact one request at a time, mixed under concurrency). |
| `seed.ts` | `single`: 1 shop, 5,000 products x 3 variants, 200 collections (50 smart), metafields, a 50-item menu, 10 locations. `multi`: 50 shops x 500 products x 3 variants (20 collections each) in one database. Shops, tokens and locations go in with SQL (no admin route makes them); everything else is an admin API write. |
| `requests.ts` | The Storefront requests: the recorded queries in `conformance/fixtures`, pointed at the seeded handles. |
| `run.ts` | Closed-loop load at fixed concurrency, per scenario, then one mixed run. Writes `results/<name>.json`. `--check` applies the budgets. |
| `budgets.json`, `budgets.ts`, `check.ts` | The budgets and the check (`node load/check.ts <name>`). `scripts/load-budgets.test.ts` pins the check's behaviour. |
| `statements.ts` | One request per scenario in-process: every SQL statement with its time, `--explain` for plans, `--audit` for statements without `org_id`, index conditions without `org_id` and seq scans. |

## Run it

```sh
source /etc/profile.d/archway-commerce.sh
export DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_l_big LOAD_PORT=4815
sh scripts/db-reset.sh && (node load/server.ts &) && sleep 5
node load/seed.ts single                       # about 7 minutes, 41,752 admin calls
node load/run.ts --name mine --concurrency 4 --check
node load/statements.ts --audit                # where the SQL goes
```

Multi-shop: seed a second database with `node load/seed.ts multi` (about 37 minutes, 206,300 calls) and run `node load/run.ts --shops 50`. Shop n uses token `load-token-n`. No autocannon or k6 is installed and nothing may be fetched, so `run.ts` is a small Node client: fixed workers, each with one request in flight. Latency is the time to the full body.

## Budgets and why

Measured at concurrency 4 on the 5,000-product shop, on a shared 8-core droplet that other lanes were also using. At 4 in flight the number is close to service time. At 16 in flight one Node process queues, and latency is mostly waiting (home p95 52 ms at 4, 237 ms at 16, same code). Each budget is about 2 to 3 times the measured p95, so a noisy neighbour does not fail it and a missing index does.

A theme page makes several Storefront calls, so each one has to stay far under the 300 to 500 ms a page can spend in total. The figures below are our choice, not a published Shopify limit.

| Scenario | p95 | p99 | Statements | Measured p95 / statements |
| --- | --- | --- | --- | --- |
| home | 200 | 400 | 14 | 52 / 10 (12 with the default filters merged) |
| collection_filtered | 200 | 400 | 13 | 92 / 11 (12 with the default filters merged) |
| product_page | 120 | 250 | 10 | 34 / 8 |
| search | 400 | 700 | 13 | 180 / 10 (11 with the default filters merged) |
| predictive_search | 400 | 700 | 12 | 160 / 9 |
| cart_create, cart_add, cart_update | 150 | 300 | 22 | 51, 71, 89 / 19 |
| checkout_start | 300 | 600 | 32 | 55 / 29 |
| mix | 400 | 700 | 22 | 137 / 20 |

The statement budgets of home, collection_filtered and search were raised after the merge of lane P (Shopify parity), when a shop that never set filters
began showing Availability and Price, as Shopify does (captured in conformance/events), and the load seed sets no filters. Computing the price ceiling
and the availability counts in one statement in `src/catalog/facets.ts` saved one statement on every listing (home 13 to 12, collection_filtered 13 to 12,
search 12 to 11), so the budgets moved down by one (home 14, collection_filtered 13, search 13) with the same headroom over lane L's measurement. Each
variant check still reaches `cm__variants` through `cm__variants_product_ix`, once per product.

Error rate must be 0, except `checkout_start` (2%): each start reserves stock, the run draws from about 300 in-stock variants, and repeated runs on one database sell some out. A scenario with a budget that a run did not measure fails the check. A probe that does not return data aborts the scenario instead of timing an error page.

Statements per request are high for carts (19) because every cart write is a transaction that reloads the shop, shipping zones, rates and discounts. That is a design cost, not a defect, and is the first thing to look at for C1.

## Before and after (single shop, 16 concurrent, p50 / p95 ms)

| Scenario | Before | After | After at 4 concurrent |
| --- | --- | --- | --- |
| home | 797 / 1,242 | 163 / 237 | 38 / 52 |
| collection_filtered | 6,489 / 8,983 | 210 / 294 | 58 / 92 |
| product_page | 80 / 103 | 100 / 122 | 23 / 34 |
| search | 21,814 / 23,547 (6 of 16 timed out) | 457 / 564 | 134 / 180 |
| predictive_search | 21,513 / 23,256 (6 of 16 timed out) | 322 / 460 | 123 / 160 |
| cart_create | 2,954 / 5,176 | 156 / 198 | 37 / 51 |
| cart_add | 4,531 / 6,047 | 197 / 272 | 49 / 71 |
| cart_update | 5,404 / 6,323 | 210 / 261 | 63 / 89 |
| checkout_start | 2,275 / 3,661 | 148 / 190 | 40 / 55 |

Product page did not change and the spread is noise (the "after" run came when other lanes were busier). Run-to-run spread on this machine was 20 to 40% for the fast scenarios, so read the table for orders of magnitude. The "before" run is the unmodified tree, served from a copy, against the same database.

## Fixes (no behaviour change; conformance 96/96, discovery 10/10)

1. **`LISTED_VARIANT` (src/catalog/port.ts, batch.ts).** "The product's own variants or its combined-listing children's" was written `v.product_id = p.id or v.product_id in (select ...)`. That defeats `cm__variants_product_ix`: the min-price subselect scanned all 15,000 variants for each product and the availability filter joined them 5.2 million times (EXPLAIN ANALYZE, search: 7,361 ms). It is now `= any (array(select p.id union all select ...))`, an index probe per product. Fixes home, collection, search and predictive search.
2. **`exists` filters (`listedVariantExists`, port.ts, facets.ts).** The planner cannot hash-join on `= any (array(...))`, so `exists (... variantOption Size=M ...)` built the shop's whole matching variant set and compared it with every product in the collection (816,716 filter checks, 650 to 920 ms). The filters (available, price, variant option, variant metafield and the availability facet) are now two `exists`, one per branch, each on plain `v.product_id = p.id`. The Size filter went from about 650 to 920 ms to under 45 ms.
3. **Cart variant lookup (`loadVariants`, src/cart/store.ts).** `where v.org_id = $ and (v.legacy_id = any(...) or exists (cart_lines ...))` scanned every variant of the shop on each cart read and write (100 to 155 ms for the one statement). Now `v.id in (select ... legacy_id union select ... cart_lines)`, one index per side: 7 to 22 ms. Cart and checkout requests dropped from seconds to 40 to 60 ms.

Search, predictive search and every collection page sorted in JavaScript after loading every matching product. They now sort and page in Postgres (`listWindow` in src/catalog/port.ts, keyset by the sort key, db/0748); `scripts/catalog-bench/bench.ts` times every caller on a 50,000-SKU shop (`seed.ts --non-ascii` seeds one whose titles, vendors and types start above ASCII), and `compare.ts` times a base checkout against this one, interleaved.

## Multi-shop: does every hot query filter by org_id first, on an index?

Checked with `node load/statements.ts --audit` on the 50-shop database (one request per scenario, EXPLAIN ANALYZE of every SELECT) and a 50-shop run of `run.ts` (`results/after-multi.json`, no errors, p95 100 to 219 ms at 16 concurrent).

- Every statement on the Storefront and cart paths carries `org_id`, except the three transaction `set_config` calls (no table).
- Index conditions without `org_id`: `cm__shops_storefront_token_sha256_key` (resolves token to org, by design and unique) and `cm__carts_token_ix` (the planner picks the global token index for the cart lookup, which still filters `org_id`; token is unique, so equally selective).
- Seq scans of `cm__` tables: `cm__locations` (a few rows per shop, in the cart stock lookup). On the single-shop database `cm__checkouts` shows up too (empty there).
- Not an index gap in multi-shop but worth knowing: `cm__variant_option_values` is read by `(org_id, option_id)`, and its primary key is `(org_id, variant_id, option_id)`. In the 50-shop database Postgres 18 skip-scans it (1.5 ms). In the single 5,000-product shop it seq-scans the shop's 15,000 rows (3.5 ms), which grows with one shop's variant count. A `(org_id, option_id)` index would fix it. I did not add it: it needs a migration and this lane has no assigned number.
- `cm__products_search_ix` is a GIN on `search` alone, with no `org_id`. Search matches `p.search @@ to_tsquery(token:*) or (title || ... ) ilike '%token%'`; the `ilike` branch cannot use a GIN, so the plan is a seq scan of the shop's products with the filter applied (11 ms for 5,000, scanning other shops' rows too in the 50-shop database). That is the next cost to look at when a shop passes 50,000 products.
