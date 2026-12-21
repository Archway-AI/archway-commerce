# Shopify import: quiet history

An import brings old Shopify orders and customers in as history. By default it is silent. Importing 20,000 old orders sends no webhook, no customer email, no staff email, no server-side conversion event and no app or module event.

## Connect a source store

From Settings → Archway Commerce → Data → Import from Shopify, select Shopify Admin API, enter the store's `myshopify.com` hostname and choose either an Admin API access token or Dev Dashboard client credentials. Use client credentials for a [Shopify app installed in your own organization](https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant). The importer exchanges the pair on that store only. It keeps the grant in memory, renews it during its final minute, and retries once after an HTTP 401. The browser clears password fields after submission. Supply credentials again when continuing an approved job.

The CLI uses `SHOPIFY_ADMIN_ACCESS_TOKEN` or both `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` from the process environment. Set only one form of authentication and keep it out of arguments, source files and reports. Set `ARCHWAY_ADMIN_TOKEN` for the destination. To preview records with those variables already available, run

```sh
node scripts/import-shopify/cli.ts import --url "$ARCHWAY_API_URL" --org "$ARCHWAY_ORG_ID" --shopify-shop source.myshopify.com --dry-run
```

For the staff API, send a JSON body to `POST /admin/v1/orgs/:orgId/import-jobs` containing `mode` set to `shopify`, `shopDomain`, `dryRun` and either `accessToken` or both `clientId` and `clientSecret`. Only the domain digest and job options enter the approval request. The background source reader gets the credential directly from this request.

## Preview a store profile

In **Import from Shopify**, enter the connection and select **Preview store settings**. Review the proposed fields, skipped sections, source currency, tax treatment and handoff list. Download `store-profile.json` and keep it private. It can contain business contact details and the shop address. **Start import** handles records separately.

The read-only API is `POST /admin/v1/orgs/:orgId/import-jobs/store-profile`. Send `shopDomain` and either `accessToken` or `clientId` and `clientSecret` in JSON. A staff response has `profile`, `plan`, `review`, `skipped` and `checklist`. Agent credentials or `summaryOnly: true` return proposed fields and counts without the draft, contact information or inventory names. No job, approval or store write is created by this request.

For the CLI, set the same credentials as above. The file must be new. The CLI writes it with owner-only access and prints the review separately.

```sh
node scripts/import-shopify/cli.ts profile --url "$ARCHWAY_ENGINE_URL" --org "$ARCHWAY_ORG_ID" \
  --shopify-shop source.myshopify.com --out store-profile.json
node scripts/store-profile.ts plan store-profile.json
```

Read the plan carefully. The theme replaces all checkout appearance settings, including defaults for omitted tokens. Check exchange rates for foreign markets, overlapping regions, existing shipping rate names, and policy text. After reviewing the destination shop and file, run `node scripts/store-profile.ts apply store-profile.json` with the authorized destination key. This re-reads the shop and uses the existing governed endpoints with version checks where supported. It stops at the first refusal or pending approval. Review any intervening changes and rerun the plan before continuing. A matching shop needs no writes.

### What goes into the file

- The [Shopify Admin Shop](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Shop) supplies name, contact details, time zone, units, `shopAddress` and supported nonempty policies. Currency and tax-inclusive pricing appear in review. They do not change the shop's base currency or enable tax services.
- Regional markets carry country codes, base currency, rounding and active status. A foreign-currency market needs a stored destination exchange rate before it can appear in the previewed draft. Only default, single-location-group shipping profiles with complete zones and supported flat, price or weight rates map automatically. Rates are bound to the source currency and omitted when the target differs. Review carrier, product-specific, ambiguous and incomplete rates manually.
- [Brand](https://shopify.dev/docs/api/storefront/2026-10/objects/Brand) uses a separate unauthenticated Storefront query on the same shop, without Admin credentials. Brand images are limited to the Shopify CDN with query strings removed. Copy the logo to a verified checkout host before using it on checkout. Colors start from the light checkout defaults and use contrasting text and link colors.
- Review includes metafield definitions for shops, products, variants, collections, customers and orders, segment names and webhook topics. The reader never requests segment queries, metafield values or webhook destinations. Verify every webhook endpoint separately. Only subscriptions visible to the connection can appear.
- Missing optional access omits that section. Top-level connections are bounded at 25 pages per section. Partial nested connections need manual review.

### Before switching stores

The records import report also includes these four steps.

1. Coordinate a PCI-compliant card transfer with the providers or run existing subscriptions on Shopify until they end.
2. Invite customers to sign in with one-time codes. Passwords cannot transfer.
3. Connect Stripe Tax and carrier credentials separately and test the destination settings.
4. Reconnect Archway apps on both hosts and review every webhook destination.

## What is silent

An imported order, its customer, its refunds, its fulfilments and its cancellation queue no row in `cm__outbox`. Every live side effect starts from such a row: subscriber webhooks, module deliveries, the mailer, the staff new-order mail, server-side events and the storefront webhooks. So none of them run for the import.

The same holds for a customer that the importer sends to `POST /customers` or `PATCH /customers/:id` with `source: "import"`. A customer that staff create, with no `source` or with `source: "admin"`, still queues `customers/create` as before.

The suppression lives in one place: `src/importer/quiet.ts`. The import writes through a transaction in which an insert into `cm__outbox` writes nothing. An emitter added later to the import's path is silent too.

Still recorded:

- the import's own run and job events (`imports/create`, `imports/queue`, `imports/start`, `imports/progress`, `imports/complete`, `imports/fail`), one per run or job step, not one per order;
- the governed request of each write, as for every admin write, and its governance outcome report;
- catalogue records the run imports (products, collections, discounts, gift cards, content). Those are the shop's setup, not historical sales, and keep their events.

An imported order also has no `checkouts/abandoned` reminder: its cart is stored as completed.

Each governed request gets one governance outcome report (owner's decision, 13 December 2026). The importer makes one governed request per order and one per customer write. So a 20,000-order import sends about 20,000 order reports, plus one per customer write. A report is the audit reply to the merchant's import request. It is not a live `orders/create` event and does not reach subscribers as one. One report per job instead of per request is planned for v1.1.

## Asking for live events: `liveEvents`

Set `liveEvents: true` to ask for live events on one import. It applies to that request, run or job only. There is no shop-wide setting.

| Entry point | Where to set it |
| --- | --- |
| `POST /admin/v1/orgs/:orgId/orders/import` | `"liveEvents": true` in the body |
| `POST /admin/v1/orgs/:orgId/customers`, `PATCH .../customers/:id` with `source: "import"` | `"liveEvents": true` in the body |
| `POST /admin/v1/orgs/:orgId/import-jobs` | `"liveEvents": true` in the body |
| `scripts/import-shopify/cli.ts import` | `--live-events` |
| `runImport(drafts, options)` | `options.liveEvents: true` |

Absent or `false` means silent. Any other value (`"true"`, `1`, `null`) is refused with 400, so a typo never turns events on.

With `liveEvents: true` the import queues what it queued before this change: `orders/create`, `refunds/create`, `fulfillments/create` and `orders/cancelled` marked `imported: true`, and the customer events. Subscribers and modules receive them. The mailer, the staff new-order mail and the server-side events skip any row marked `imported: true` in every case, so an imported order never mails the buyer and never reports a conversion.

## The source marker

An imported order has `source = 'shopify'` on `cm__orders`. The admin order read shows it as `order.source`. A web order's `source` stays null.

The webhook body's `source_name` (REST) for an imported order is Shopify's own `source_name` when the source states it, and `import` when it does not. A bulk export states it as `sourceName`; Shopify's order CSV states it in the `Source` column. Archway's own order export carries it in its `Archway History` column. A native order keeps `web`, `shopify_draft_order` or `subscription_contract` as before.

No column was added: `cm__orders.source` already marks an imported order, and the stated name is kept in `cm__orders.shopify_history.sourceName`.

## Retained return fees

A Shopify return can keep a restocking fee or a return shipping fee. The refund then pays less than the goods it takes back, and Shopify adds the kept fee to the order's `totalPriceSet` and `currentTotalPriceSet` (live order #1026). The importer does not read that fee as tax.

The fee of one refund is what it named less what it paid: its RETURN lines' subtotals (with their tax when tax is added on top), its shipping (with its tax when tax is added on top), less `totalRefundedSet`. Only a refund with a RETURN line that paid more than zero counts. A RETURN refund that paid nothing is an even exchange and keeps no fee (#1027). The fees are taken out of the total only when the total holds them. A total does not hold them when it adds up without them: what is left over the lines, discount and shipping is then the tax added on top of the prices, which is none when the order's prices include the tax. So a fee that happens to equal a tax-included order's tax is still a fee.

The order is stored as placed: `total_minor` without the fees, so the stored figures still add up (`total = subtotal - discount + shipping + tax`). The fees are kept in `shopify_history.retainedReturnFeesMinor`. The order read's `totals.totalMinor` and `currentTotalMinor`, Admin GraphQL `totalPriceSet` and `currentTotalPriceSet`, the webhook body's `total_price` and `current_total_price`, and the raw event payloads of an import run with `liveEvents: true` (`totalMinor` and `total_price`, which module subscribers receive as is) add them back, so each shows Shopify's figure. Sorting by total (`sort=total_asc` and `total_desc` on the order list, its cursor and `orders/export.csv`, and Admin GraphQL `TOTAL_PRICE`) orders by that same figure. A shop with no kept fee sorts by `total_minor` as before. What the buyer owes is not changed by a fee.

The sales report (`GET /reports/sales`, `/reports/sales-over-time` and their CSV) shows the fee as Shopify's sales report does. A refund that kept a fee returns its items, shipping and tax as it named them: those are its sales reversal (`returns`), shipping and taxes. What it named beyond what it paid is `return_fees`, on the refund's day. Net sales leaves the fee out, and total sales is net sales + shipping + taxes + return fees, as before the change. A report has the `return_fees` field and column only when its range holds a fee, so the report of a shop without imported fees keeps its shape.

The analytics overview (`GET /reports/overview`) shows the fee as Shopify's Total sales breakdown card does. When the range or its comparison range holds a fee, the card has a Return fees row between Taxes and Total sales, and `metrics`, `comparison_metrics` and `deltas` have `return_fees`. The card's rows then add up: net sales + shipping + taxes + return fees = total sales. With no fee in either range, the overview keeps its shape.

Sales by product, discount and channel still count the fee inside net sales: a product row's returns are what its lines paid. Sales by product names the fee's part of the sales reversals in its reconciliation, as `return_fees_in_returns` (the returned lines' value beyond what they paid). So `unattributed_returns` holds only refunds that name no lines. The field is there only when the range holds a fee. A fee charged on returned shipping or tax is not in the sales reversals, so it is not in this field.

## Tax-included shipping

On a `taxesIncluded` order Shopify's shipping prices hold their tax. The engine stores the shipping net of its tax (`shipping_minor`) and the tax apart (`shipping_tax_minor`). Admin GraphQL `totalShippingPriceSet` and the webhook body's `total_shipping_price_set` show the shipping with its tax, as Shopify does. The oracle's money part (`scripts/verify/oracle/part.ts`) compares Shopify's `totalShippingPriceSet` with the engine's Admin GraphQL `totalShippingPriceSet`.
