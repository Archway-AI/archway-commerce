# Merchant-side parity gaps (refreshed 21 Dec 2026)

Question: what would a Shopify merchant miss on day one running a store on Archway, in the back of house? Storefront API parity is tracked separately under `conformance/COVERAGE.md`.

**Baseline and refresh:** Originally audited 6 Dec 2026 at `08c40b0`, refreshed 21 Dec 2026 at schema `db/0864`. Every `done` and `partial` status below cites live source files in `src/**` and `apps/admin/**`.

**Status:** done = available through the API and merchant admin where applicable. partial = core capability shipped with documented remaining gaps. missing = not built yet. out = intentionally out of scope (B2B companies, POS, Shopify Flow).
**Size:** S under a day with no new table, M a few days or a migration, L a sprint or more.

## Sources

Initial baseline checked Shopify Help Center (`help.shopify.com`) for order processing, order status, deferred/manual capture, customer and staff notifications, and store permissions.

## Table

| Area | Shopify feature | Archway status | Evidence | Size | Target |
| --- | --- | --- | --- | --- | --- |
| Orders | Tags and note | done | `src/orders/update.ts`, `src/orders/admin.ts` | | |
| Orders | Archive / unarchive (orderClose, orderOpen) | done | `src/orders/archive.ts` | | |
| Orders | List filters: status, fulfilment, tag, email | done | `src/orders/queries.ts`, `src/admin/list-filters.ts` | | |
| Orders | Free-text order search (name, customer name, SKU) | done | `src/orders/queries.ts`, `src/orders/search.test.ts` | | |
| Orders | Saved views / sort / pagination by other keys | done | `src/admin/orders-sort.test.ts`, `apps/admin/src/app/api/views/route.ts` | | |
| Orders | Packing slip (data and printable page) | done | `src/fulfillment/packing-slip.ts`, `src/fulfillment/slip-html.ts`, `apps/admin/src/app/(admin)/orders/packing-slips/page.tsx` | | |
| Orders | Invoice / receipt PDF or printable page | missing | Draft orders have payment links and emails. Standalone print HTML remains open. | M | Wave 5C |
| Orders | Timeline with staff comments and event history | done | `src/orders/comments.ts`, `src/orders/timeline.ts` | | |
| Orders | Risk analysis / fraud flag | done | `src/orders/risk.ts`, `src/fraud/signifyd-adapter.ts`, `src/fraud/nofraud-adapter.ts`, `apps/admin/src/app/(admin)/orders/[id]/risk-card.tsx` | | |
| Orders | Manual payment capture (authorize then capture) | done | `src/orders/capture.ts`, `src/orders/authorization-expiry.ts`, `db/0863_manual_payment_capture.sql`, `apps/admin/src/app/(admin)/orders/[id]/authorization-panel.tsx` | | |
| Orders | Mark as paid (manual / bank transfer) | done | `src/orders/manual-payment.ts`, `src/orders/manual-payment-executors.ts` | | |
| Orders | Refund (amount, lines, restock, notify) | done | `src/orders/api.ts`, `src/orders/refund.ts`, `src/orders/refund-calc.ts`, `db/0710_refund_lines.sql` | | |
| Orders | Cancel with reason, restock, refund choice | done | `src/orders/admin.ts`, `src/orders/cancel.ts` | | |
| Orders | Order edit (add, remove, change quantity) | done | `src/orders/edit.ts`, `apps/admin/src/app/(admin)/orders/[id]/edit/page.tsx` | | |
| Orders | Collect the difference after an edit | done | `src/orders/edit-balance.ts`, `src/orders/edit-collection.test.ts`, `apps/admin/src/app/(admin)/orders/[id]/edit-balance.tsx` | | |
| Orders | Returns and exchanges | done | `src/returns/admin.ts`, `src/returns/exchange.ts`, `src/returns/exchanges.test.ts`, `src/customer/returns-portal.ts` | | |
| Orders | Draft orders | done | `src/orders/drafts.ts`, `apps/admin/src/app/(admin)/drafts/` | | |
| Orders | Send invoice for a draft order by email | done | `src/orders/drafts.ts`, `src/notifications/catalogue.ts` (`draft_order_invoice`) | | |
| Orders | Fulfilment orders and multi-location moves | done | `src/fulfillment/orders.ts`, `src/fulfillment/move.ts`, `src/fulfillment/holds.ts`, `src/fulfillment/services.ts` | | |
| Orders | Local pickup / local delivery | done | `src/fulfillment/local-delivery.ts`, `apps/admin/src/app/(admin)/settings/local-delivery/page.tsx`, `apps/admin/src/app/(admin)/settings/shipping/pickup/page.tsx` | | |
| Orders | Order export (CSV) | done | `src/importer/export-routes.ts` (`GET /orders/export.csv`) | | |
| Products | Bulk edit / CSV import and export | partial: 6-resource CSV export and Shopify CSV/API import done; no spreadsheet-style in-admin bulk editor | `src/importer/**`, `src/admin/bulk.ts` | M | admin |
| Products | Variants (up to 2048, 3 options) | done | `src/admin/variants.ts`, `src/admin/options.ts` | | |
| Products | Media (images, order, alt text) | partial: images, ordering, alt text, and variant media done; video and 3D media missing | `src/admin/media.ts`, `src/admin/variant-media.test.ts` | M | media |
| Products | SEO title and description | done | `src/admin/input.ts` | | |
| Products | Status draft / active / archived | done | `src/admin/input.ts` | | |
| Products | Scheduled publish date | done | `src/admin/catalog.ts`, `src/ops/publish-job.ts` | | |
| Online store | XML sitemap | done | `src/catalog/sitemap.ts` | | |
| Products | Publishing to sales channels / markets | done | `src/markets/**`, `apps/admin/src/app/(admin)/settings/sales-channels/` | | |
| Products | Gift cards as products | done | `src/giftcards/**`, `apps/admin/src/app/(admin)/gift-cards/` | | |
| Products | Bundles | done | `src/bundles/**` | | |
| Products | Product categories, metafields, metaobjects | done | `src/content/**` | | |
| Products | Collections, smart collections | done | `src/catalog/smart-collections.ts`, `apps/admin/src/app/(admin)/collections/` | | |
| Products | Duplicate a product | done | `src/admin/duplicate.ts`, `src/admin/duplicate-routes.ts` | | |
| Inventory | Locations (create, edit, deactivate) | done | `src/locations/manage.ts`, `src/locations/routes.ts`, `apps/admin/src/app/(admin)/settings/locations/` | | |
| Inventory | Adjust, history, incoming, thresholds | done | `src/inventory/routes.ts`, `src/inventory/ledger.ts` | | |
| Inventory | Transfers | done | `src/inventory/transfers.ts`, `apps/admin/src/app/(admin)/inventory/transfers/` | | |
| Inventory | Purchase orders from suppliers | done | `src/inventory/purchase-orders.ts`, `apps/admin/src/app/(admin)/inventory/purchase-orders/` | | |
| Customers | Create, edit, export, consent, privacy | done | `src/customer/**`, `src/customer/privacy.ts` | | |
| Customers | Tags | done | `src/customer/profile-input.ts`, `src/customer/admin-profile.test.ts` | | |
| Customers | Notes | done | `src/customer/profile-input.ts`, `src/customer/admin-profile.test.ts` | | |
| Customers | Tax exempt and exemption certificates | done | `src/tax/order-tax.ts`, `src/customer/admin-tax.test.ts`, `apps/admin/src/app/(admin)/customers/[id]/consent-tax-card.tsx` | | |
| Customers | Segments | missing | No saved dynamic segment query builder | L | later |
| Customers | Merge two customers | done | `src/customer/admin-merge.test.ts`, `apps/admin/src/app/(admin)/customers/merge/page.tsx` | | |
| Customers | B2B companies | out | Out of scope | | |
| Discounts | Code and automatic, percentage, fixed, buy X get Y, free shipping | done | `db/0007_pricing.sql`, `src/pricing/**`, `src/functions/**` | | |
| Discounts | Combination rules, usage limits, customer eligibility | done | `docs/pricing.md`, `src/pricing/**`, `docs/edge-cases.md` PRICE-21 | | |
| Shipping | Zones, flat, weight, price rates | done | `db/0007_pricing.sql`, `apps/admin/src/app/(admin)/settings/shipping/` | | |
| Shipping | Shipping profiles (per product rates) | done | `src/fulfillment/profiles.ts`, `src/fulfillment/multi-profile.ts` | | |
| Shipping | Carrier-calculated rates | done | `src/fulfillment/live-rates.ts`, `src/fulfillment/adapters/shipengine-rates-labels.ts`, `src/fulfillment/adapters/easypost-rates-labels.ts` | | |
| Shipping | Shipping labels and 3PL fulfillment | done | `src/fulfillment/labels.ts`, `src/fulfillment/adapters/shipbob.ts`, `src/fulfillment/adapters/shipstation.ts` | | |
| Taxes | Automatic tax providers (Stripe Tax, Avalara, Anrok) | done | `src/tax/status.ts`, `src/tax/avalara-adapter.ts`, `src/tax/anrok-adapter.ts` | | |
| Taxes | Manual tax rates per region and tax-inclusive prices | done | `src/tax/routes.ts`, `src/tax/quote.ts`, `db/0858` (TAX-02 proven) | | |
| Notifications | Order confirmation, refund, shipping confirmation and update, login code, abandoned checkout | done | `src/email/deliver.ts`, `src/notifications/catalogue.ts`, `src/abandoned/compose.ts` | | |
| Notifications | Order cancelled, return received, gift card issued, draft order invoice, local pickup ready | done | `src/notifications/catalogue.ts` (auto-sent topics wired in `src/email/deliver.ts`) | | |
| Notifications | Staff alerts: new order, return request, low stock | partial: `staff_new_order` auto-sent; `staff_new_return_request` and `staff_low_stock` editable/testable templates (`topic: null`, not auto-sent yet) | `src/notifications/catalogue.ts`, `apps/admin/src/app/(admin)/settings/notifications/staff/page.tsx` | S | notifications |
| Notifications | Edit Liquid templates, brand theming, per-event on/off | done | `src/notifications/liquid.ts`, `src/notifications/copy.ts`, `apps/admin/src/app/(admin)/settings/notifications/` | | |
| Checkout | Customer accounts (optional, required, off) | done | `src/shop/preferences.ts`, `src/customer/oauth.ts` | | |
| Checkout | Shipping address phone, order processing (auto-fulfil, auto-archive) | done | `src/shop/preferences.ts`, `src/orders/processing.ts` | | |
| Checkout | Tipping, order status page, terms notice | partial: order status page done; tipping missing; checkout policy links beside pay button queued | `src/checkout/thanks-page.ts`, `docs/launch/live-money-checklist.md` §15 | M | Wave 5D |
| Checkout | Abandoned checkout recovery | done | `src/abandoned/**`, `apps/admin/src/app/(admin)/abandoned-checkouts/` | | |
| Staff | Staff accounts, owner / staff roles, keys, approvals | partial: owner/staff roles plus `customer_pii` and `finance` key scopes done; granular per-resource staff permission sets missing | `src/governance/keys.ts`, `apps/admin/src/app/(admin)/users/` | L | governance |
| Staff | Activity log of staff actions | done | `src/governance/ledger.ts`, `apps/admin/src/app/(admin)/approvals/` | | |
| Reports | Sales, by product, by variant, orders, AOV, returning customers, inventory, low stock | done | `src/reports/routes.ts` | | |
| Reports | Sales by channel, discount, sessions, finance payouts and disputes, cohorts | partial: sales by channel, sales by discount, sessions, overview, and Finance payouts/transactions/disputes with CSV export done; customer cohort and tax-liability filing reports missing | `src/reports/routes.ts`, `src/finance/routes.ts` | M | reports |
| Settings | Store name, currency, country | partial: store name editable (`PATCH /shop`); base currency and country locked after setup by design | `src/shop/details.ts` | | |
| Settings | Store email, address, phone, timezone, units, order-id format | done | `src/shop/details.ts`, `db/0490` | | |
| Settings | Policies (refund, shipping, privacy, terms) | done | `src/content/blog.ts`, `apps/admin/src/app/(admin)/settings/policies/` | | |
| Settings | Domains | done | `src/shop/domain.ts`, `src/shop/domains-admin.ts`, `apps/admin/src/app/(admin)/settings/domains/page.tsx` | | |
| Settings | Metafield and metaobject definitions | done | `src/governance/actions.ts`, `src/content/**` | | |
| Apps | Webhook subscriptions, delivery log | done | `src/webhooks/**`, `apps/admin/src/app/(admin)/settings/notifications/webhooks/` | | |
| Apps | Admin GraphQL API (2026-10, 566 types) | done | `src/admin-graphql/schema.graphql`, `src/admin-graphql/schema.ts` | | |
| Apps | Custom app tokens with scopes | done | `src/apps/scopes.ts`, `src/apps/guard.ts`, `src/apps/oauth-routes.ts` | | |
| Markets | Multi-currency Markets, rounding rules, fixed-price overrides | done | `src/markets/**`, `apps/admin/src/app/(admin)/markets/` | | |
| Out | B2B, POS, Shopify Flow | out | Intentionally out of scope | | |

**Count (75 rows, counted by the first word of the status; refreshed 21 Dec 2026):** done 64, partial 7, missing 2, out 2.

## Remaining concrete gaps (21 Dec 2026)

1. **[Payments Wave 5](../payments-wave5-express-paypal-polish-adr.md)** covers Direct PayPal PPCP (5A), Express Checkout Cart/PDP API and Adyen express buttons (5B), Braintree/Adyen dispute evidence and printable invoice/receipt (5C), and checkout tipping (5D).
2. **Live vendor sandbox verification:** Stripe (+ Stripe Tax) and Braintree are live-sandbox verified; the remaining 12 adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Signifyd, NoFraud, Zonos, ShipEngine, EasyPost, ShipBob, ShipStation) are verified against unit/contract/fake servers pending sandbox credentials.
3. **[Wave 4 activation](../payments-wave4-connect-capture-3ds-adr.md)** still requires human sign-off on the `V-W4-*` live sandbox checks for Connect, wallet domains, capture, Braintree 3DS2 and disputes.
4. **Granular staff permission sets:** Owner/staff roles plus `customer_pii` and `finance` key scopes exist, along with full Shopify-style OAuth app scopes, but per-resource staff roles (for example orders-only packer) are not yet modeled.
5. **Missing and partial features.** The two missing features are dynamic customer segments and printable invoices or receipts (Wave 5C). Partially implemented features still need a spreadsheet-style bulk product editor in Admin, video and 3D product media, customer cohort and tax-liability reports, and automatic delivery for the 10 `topic: null` notification templates (`order_edited`, `customer_account_invite`, `customer_account_welcome`, `customer_password_reset`, `return_request_confirmation`, `return_approved`, `return_declined`, `exchange_created`, `staff_new_return_request`, `staff_low_stock`).
