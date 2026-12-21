# Pilot store

One command builds a demo store on an empty engine database. It is made the way a merchant would make it: a Shopify products CSV through the importer, then the governed admin API, then the Storefront API to check what is already there. Nothing is written to the database by SQL, except the founding rows in `bootstrap.ts` (see "The one SQL exception").

The scripts are in `scripts/pilot-store/`. They need Node 26 and a local Postgres.

## Build it

```
export DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_ps
node scripts/pilot-store/build.ts --reset     # drops and recreates the database, then builds
node scripts/pilot-store/build.ts              # a second run changes nothing
```

Flags:

- `--reset` drops and recreates the database first. It uses `scripts/db-reset.sh`, which refuses a host that is not loopback.
- `--port 4718` is the port of the engine the build starts. The build stops it when it is done.
- `--url http://host:port` builds into an engine that is already running. Then no engine is started.
- `--skip-taxonomy` leaves out the taxonomy import (the build is faster, and categories are not set).

A build takes about 30 seconds.

The builder key is kept in `scripts/pilot-store/.state/<database>.json`, mode 600, and is git-ignored. The database keeps only its hash. The scripts never print it. If you reset the database, the next build makes a new key.

The key is an owner key, so a level 1 action (discounts, shipping, selling plans, policies) is approved at once. A staff or agent key would get a 202 and wait for a person.

## Run it twice

Every stage reads first and writes only the difference. A second build reports 0 created and 0 written, and the row counts of every `cm__*` table are the same. `scripts/pilot-store/rowcounts.ts` prints them as JSON so two runs can be compared:

```
node scripts/pilot-store/rowcounts.ts > before.json
node scripts/pilot-store/build.ts
node scripts/pilot-store/rowcounts.ts > after.json
diff before.json after.json
```

## What is in the store

Catalogue (importer, from a generated Shopify CSV):

- 60 products with variants, options, prices, compare-at prices, images, tags and three metafields (`custom.material`, `custom.care`, `custom.origin`).
- 16 of them use the pilot store's core handles (with built-in Archway defaults, or overlaid from `ARCHWAY_ORACLE_DIR` when set). The rest are generated. SKUs look like `PS-<HANDLE>-NN`.
- Stock at two locations: Warehouse (default) and Retail store.
- A taxonomy category on each product.

Merchandising (governed admin API):

- 15 collections: 13 smart (rules) and 2 manual (`staff-picks`, `gifts`).
- Storefront filters (the engine defaults).
- 5 redirects.
- One bundle: `travel-kit` (gym bag, aviators, two canvas totes, 150.00).
- One selling plan group, "Subscribe and save", on the soy candle and the ankle socks (monthly 10 percent, every 3 months 15 percent).
- One gift card: code `PILOTGIFT100`, 100.00 (a demo card, not a secret).
- 4 discounts: code `WELCOME10` (10 percent over 40.00, once per customer), code `SUMMER20` (5.00 off), automatic "Spend 150, save 15 percent", automatic "buy 2 tees, get 1 free".
- Shipping: zones US, Canada and Rest of world. Free shipping over 75.00 (US) and 150.00 (Canada). Express 15.00. A pickup rate at the Retail store.
- 6 shop policies.

Content:

- A landing page (`/pages/home`) with six sample sections.
- An About page (`/pages/about`).
- A blog, Journal (`/blogs/journal`), with 3 articles.
- Menus `main-menu` and `footer`.
- The brand slogan "Made to be worn".

## Section fields

A landing page is an ordered list of section metaobjects, set on the page metafield `archway.sections` (type `list.metaobject_reference`). Each section has its own definition. These are the field names:

| Type | Fields |
| --- | --- |
| `section_hero` | `heading`, `subheading`, `image` (file_reference), `cta_label`, `cta_url` |
| `section_product_grid` | `heading`, `products` (list.product_reference, as JSON text of gids), `columns` |
| `section_collection_list` | `heading`, `collections` (list.collection_reference) |
| `section_rich_text` | `heading`, `body` (rich_text_field, JSON) |
| `section_image_with_text` | `heading`, `body`, `image`, `image_position`, `cta_label`, `cta_url` |
| `section_faq` | `heading`, `items` (list.metaobject_reference to `faq_item`) |
| `section_featured_collection` | `heading`, `collection` (collection_reference) |
| `section_testimonials` | `heading`, `quotes` (JSON array of quotations) |
| `section_newsletter_signup` | `heading`, `body`, `button_label` |
| `faq_item` | `question`, `answer` |

A URL field must be absolute. The scripts use the constant `SITE` in `lib.ts` (`https://pilot.archway.test`); the storefront rewrites it to its own origin.

## Smoke journey

```
node scripts/pilot-store/smoke.ts [--port 4818]
```

It starts an engine of its own on port 4818, with the checkout test support's `FakeStripe` in place of Stripe, over the pilot database. It then walks one shopper and one merchant through the store over HTTP and prints a pass/fail table (exit 1 if any step fails):

1. browse a collection;
2. open a product (variants, a metafield);
3. filter by size and price;
4. search and predictive search;
5. issue a 20.00 gift card for this run, and make a cart with a variant and the bundle, with `WELCOME10`, the card and a delivery address;
6. start checkout: the card's 20.00 is held and the Stripe session charges the rest;
7. pay: the signed `checkout.session.completed` webhook; the order is paid by two tenders, the gift card and Stripe, and the card is spent;
8. a second cart with the soy candle on a selling plan checks out in subscription mode (a gift card cannot pay for a subscription), is paid by `checkout.session.completed` and `invoice.paid`, and has a contract;
9. fulfil the first order;
10. refund 25.00: 20.00 goes back on the gift card first, Stripe refunds 5.00, and the `charge.refunded` webhook;
11. open a return, approve, receive and restock it, and see stock go up by one.

Each run adds two orders, one gift card and one return. Event and refund ids are new on each run, so it can be run again and again on the same database. No real Stripe or Shopify call is made.

## The one SQL exception

`bootstrap.ts` inserts the org, the shop row (with the hash of the storefront token) and two locations, and creates the owner key through `createKey`. The engine has no route to make these on an empty database. It then runs `scripts/import-taxonomy.ts` if the taxonomy table is empty. Everything after that is HTTP.

## Engine changes the store needed

- Blogs, articles and policies had no write path. New governed actions: `cm.blog.create` (L2), `cm.article.create` (L2), `cm.policy.set` (L1). None moves money. Routes: `POST /blogs`, `POST /articles`, `PUT /policies`. Outbox topics: `blogs/create`, `articles/create`, `shop/update`. Inputs follow Shopify's `BlogCreateInput`, `ArticleCreateInput` and `ShopPolicyInput`.
- A rerunnable script must find what it made, so there are `GET /collections?handle=`, `GET /pages?handle=` and `GET /blogs?handle=`.
- The importer compared a CSV's stock with the total over all locations, but writes to one. It now compares with the location it writes to, so a rerun is `unchanged` when there is stock at a second location.
