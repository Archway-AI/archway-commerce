# Merchant-side parity gaps (updated 31 Dec 2026)

Question: what would a Shopify merchant miss on day one running a store on Archway, in the back of house? Storefront API parity is tracked separately under `conformance/COVERAGE.md`.

Originally audited 6 Dec 2026 at `08c40b0`. This review covers schema `db/0946` (including notifications parity, `db/0871` through `db/0900` parity additions, `archway.app.v1` GitHub-repo apps in `0900`, `db/0901` through `db/0946` Shopify `2026-10` parity, PostgreSQL 18 forced RLS, `0945_harden_shipping_definer_search_path_and_temp.sql`, `0946_paypal_pending_refund_reconciliation.sql`, and the merchant admin UIs). Implementation status and live activation are tracked separately.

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
| Orders | Invoice / receipt PDF or printable page | done | `src/orders/invoice.ts`, `src/orders/admin.ts` (HTML, PDF, and JSON order invoices), `src/orders/invoice.test.ts` | | |
| Payments | Direct PayPal Complete Payments and seller onboarding | done | `db/0865_paypal_complete_payments.sql`, `src/payments/paypal-connect.ts`, `src/checkout/paypal.ts`, `apps/admin/src/app/(admin)/settings/payments/paypal-connect.tsx` | | |
| Payments | Cart and product page express checkout and Adyen wallets | done | `src/checkout/express.ts`, `src/checkout/assets/express-embed.js`, `src/checkout/assets/providers/adyen.js` | | |
| Payments | Braintree and Adyen dispute evidence | done | `src/finance/dispute-evidence.ts`, `src/payments/evidence.ts`, `apps/admin/src/app/(admin)/finance/disputes/[disputeId]/evidence-form.tsx` | | |
| Orders | Conversion attribution summary and mobile table scrolling | done | `apps/admin/src/lib/conversion-summary.ts`, `apps/admin/tests/unit/conversion-summary.test.ts`, `apps/admin/tests/unit/table-overflow.test.ts` | | |
| Orders | Timeline with staff comments and event history | done | `src/orders/comments.ts`, `src/orders/timeline.ts` | | |
| Orders | Risk analysis / fraud flag | done | `src/orders/risk.ts`, `src/fraud/signifyd-adapter.ts`, `src/fraud/nofraud-adapter.ts`, `apps/admin/src/app/(admin)/orders/[id]/risk-card.tsx` | | |
| Orders | Manual payment capture (authorize then capture) | done | `src/orders/capture.ts`, `src/orders/authorization-expiry.ts`, `db/0863_manual_payment_capture.sql`, `apps/admin/src/app/(admin)/orders/[id]/authorization-panel.tsx` | | |
| Orders | Mark as paid (manual / bank transfer) | done | `src/orders/manual-payment.ts`, `src/orders/manual-payment-executors.ts` | | |
| Orders | Refund (amount, lines, restock, notify) | partial | `src/orders/fence.ts` restricts item refunds after edits, exchanges or multiple Stripe sales. `src/orders/api.ts`, `src/orders/refund.ts`, `src/orders/refund-calc.ts`, `db/0710_refund_lines.sql` | | |
| Orders | Cancel with reason, restock, refund choice | done | `src/orders/admin.ts`, `src/orders/cancel.ts` | | |
| Orders | Order edit (add, remove, change quantity) | done | `src/orders/edit.ts`, `apps/admin/src/app/(admin)/orders/[id]/edit/page.tsx` | | |
| Orders | Collect the difference after an edit | done | `src/orders/edit-balance.ts`, `src/orders/edit-collection.test.ts`, `apps/admin/src/app/(admin)/orders/[id]/edit-balance.tsx` | | |
| Orders | Returns and exchanges | partial | `src/orders/fence.ts` blocks exchanges and restricts returns to eligible orders. `src/returns/admin.ts`, `src/returns/exchange.ts`, `src/returns/exchanges.test.ts`, `src/customer/returns-portal.ts` | | |
| Orders | Draft orders | done | `src/orders/drafts.ts`, `apps/admin/src/app/(admin)/drafts/` (create, edit, invoice, and payment completion UI) | | |
| Orders | Send invoice for a draft order by email | done | `src/orders/drafts.ts`, `src/notifications/catalogue.ts` (`draft_order_invoice`) | | |
| Orders | Fulfilment orders and multi-location moves | done | `src/fulfillment/orders.ts`, `src/fulfillment/move.ts`, `src/fulfillment/holds.ts`, `src/fulfillment/services.ts` | | |
| Orders | Local pickup / local delivery | done | `src/fulfillment/local-delivery.ts`, `apps/admin/src/app/(admin)/settings/local-delivery/page.tsx`, `apps/admin/src/app/(admin)/settings/shipping/pickup/page.tsx` | | |
| Orders | Order export (CSV) | done | `src/importer/export-routes.ts` (`GET /orders/export.csv`) | | |
| Products | Spreadsheet bulk editor, CSV import and export | done | `src/admin/bulk-edit.ts`, `apps/admin/src/app/(admin)/products/bulk/bulk-editor.tsx`, `src/importer/routes.ts`, `src/importer/export-routes.ts` | | |
| Products | Variants (up to 2048, 3 options) | done | `src/admin/variants.ts`, `src/admin/options.ts` | | |
| Products | Images, video, external video, 3D models, ordering and alt text | done | `src/admin/media.ts`, `src/admin/product-media-kinds.test.ts`, `src/catalog/media-view.ts`, `apps/admin/src/app/(admin)/products/product-media.tsx` | | |
| Products | SEO title and description | done | `src/admin/input.ts` | | |
| Products | Status draft / active / archived | done | `src/admin/input.ts` | | |
| Products | Scheduled publish date | done | `src/admin/catalog.ts`, `src/ops/publish-job.ts` | | |
| Online store | XML sitemap | done | `src/catalog/sitemap.ts` | | |
| Products | Publishing to sales channels / markets | done | `src/markets/**`, `apps/admin/src/app/(admin)/settings/sales-channels/` | | |
| Products | Gift cards as products | done | `src/giftcards/**`, `apps/admin/src/app/(admin)/gift-cards/` | | |
| Products | Bundles | done | `src/bundles/**`, `apps/admin/src/app/(admin)/bundles/` (create, edit, component selection, and delete UI) | | |
| Subscriptions | Selling plan groups and recurring contracts | done | `src/subscriptions/**`, `apps/admin/src/app/(admin)/subscriptions/` (contracts and selling plan group management UI) | | |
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
| Customers | Shared dynamic segments, rule builder, preview and membership | done | `db/0869_customer_segments.sql`, `src/customer/segments.ts`, `src/customer/segments-routes.ts`, `apps/admin/src/app/(admin)/segments/segments-workspace.tsx` | | |
| Customers | Merge two customers | done | `src/customer/admin-merge.test.ts`, `apps/admin/src/app/(admin)/customers/merge/page.tsx` | | |
| Customers | B2B companies | out | Out of scope | | |
| Discounts | Code and automatic, percentage, fixed, buy X get Y, free shipping | done | `db/0007_pricing.sql`, `src/pricing/**`, `src/functions/**` | | |
| Discounts | Combination rules, usage limits, customer eligibility | done | `docs/pricing.md`, `src/pricing/**`, `docs/edge-cases.md` PRICE-21 | | |
| Shipping | Zones, flat, weight, price rates | done | `db/0007_pricing.sql`, `apps/admin/src/app/(admin)/settings/shipping/` | | |
| Shipping | Shipping profiles (per product rates) | done | `src/fulfillment/profiles.ts`, `src/fulfillment/multi-profile.ts` | | |
| Shipping | Carrier-calculated rates | done | `src/fulfillment/live-rates.ts`, `src/fulfillment/adapters/shipengine-rates-labels.ts`, `src/fulfillment/adapters/easypost-rates-labels.ts` | | |
| Shipping | Shipping labels and 3PL fulfillment | done | `src/fulfillment/labels.ts`, `src/fulfillment/managed-shipping.ts`, `src/fulfillment/adapters/shipbob.ts`, `src/fulfillment/adapters/shipstation.ts` | | |
| Shipping | ShipBob sandbox selection, connection probes and deep vendor verification | done | `src/fulfillment/adapters/shipbob.ts`, `src/shop/payment-probes.ts`, `scripts/verify-vendor-sandboxes.ts` | | |
| Shipping | EasyPost ReferralCustomer accounts, merchant wallet by default, optional consolidated metering and fee ledger | done | `db/0870_archway_shipping_managed.sql`, `src/fulfillment/easypost-referral.ts`, `src/fulfillment/label-ledger.ts`, `apps/admin/src/app/(admin)/settings/shipping/managed-shipping-card.tsx`, `docs/archway-shipping.md` | | |
| Taxes | Automatic tax providers (Stripe Tax, Avalara, Anrok) | done | `src/tax/status.ts`, `src/tax/avalara-adapter.ts`, `src/tax/anrok-adapter.ts` | | |
| Taxes | Manual tax rates per region and tax-inclusive prices | done | `src/tax/routes.ts`, `src/tax/quote.ts`, `db/0858_tax_inclusive_pricing.sql` (TAX-02 proven) | | |
| Taxes | Canadian provincial registration guard | done | `apps/admin/src/app/(admin)/settings/taxes/regions-data.ts`, `apps/admin/tests/unit/taxes.test.ts` | | |
| Notifications | Order confirmation, refund, shipping confirmation and update, login code, abandoned checkout | done | `src/email/deliver.ts`, `src/notifications/catalogue.ts`, `src/abandoned/compose.ts` | | |
| Notifications | Order cancelled, return received, gift card issued, draft order invoice, local pickup ready | done | `src/notifications/catalogue.ts` (auto-sent topics wired in `src/email/deliver.ts`) | | |
| Notifications | Order edited, customer account invite, checkout payment error, payment dispute (staff) through the editable template engine | done | `src/notifications/deliver-hook.ts`, `src/email/deliver.ts` (`orders/edited`, `customer_invites/create`, `checkouts/payment_failed`, `disputes/create`) | | |
| Notifications | Local pickup picked up; local delivery out for delivery, delivered and missed | done | `src/email/deliver.ts` `composeShipping` (pickup and local delivery orders' `fulfillments/update` status changes), `src/notifications/parity-delivery.test.ts` | | |
| Notifications | Automatic welcome, return request confirmation, approval, decline, exchange, balance invoice, payment receipt, pending payment success and failure, store credit and return label | done | `src/notifications/catalogue.ts`, `src/email/deliver.ts`, `src/email/merchant-notifications.test.ts` | | |
| Notifications | Editable templates for future events, including password reset and payment reminders | partial, preview and test send only | `src/notifications/catalogue.ts`, `src/notifications/samples.ts`, `src/notifications/routes.ts` | | |
| Notifications | New order and staff alerts for return requests, low stock and new drafts. Concurrent claim indexes cover the expanded worker. | done | `src/email/topics.ts`, `src/email/merchant-notifications.test.ts`, `db/0867_outbox_email_claim_indexes_v2.sql`, `src/webhooks/outbox-claim-perf.test.ts` | | |
| Notifications | Edit Liquid templates, brand theming, per-event on/off | done | `src/notifications/liquid.ts`, `src/notifications/copy.ts`, `apps/admin/src/app/(admin)/settings/notifications/` | | |
| Notifications | Migrating large customised templates; common filters and aliases | done: 512 KiB source and output budget (time, step and memory limits unchanged), `money_without_trailing_zeros`, `shop_name`, `order_name`, `has_high_risks?` | `src/notifications/liquid.ts`, `src/notifications/deliver-hook.ts`, `src/notifications/liquid.test.ts` | | |
| Checkout | Customer accounts (optional, required, off) | done | `src/shop/preferences.ts`, `src/customer/oauth.ts` | | |
| Checkout | Shipping address phone, order processing (auto-fulfil, auto-archive) | done | `src/shop/preferences.ts`, `src/orders/processing.ts` | | |
| Checkout | Optional tipping, order status page and policy notice | done | `db/0866_checkout_tipping.sql`, `src/checkout/checkout-page.ts`, `src/checkout/thanks-page.ts` | | |
| Checkout | Abandoned checkout recovery | done | `src/abandoned/**`, `apps/admin/src/app/(admin)/abandoned-checkouts/` | | |
| Staff | Owner and staff keys, approvals, permission mode, resource scopes, role presets and access editor | done | `db/0868_staff_resource_scopes.sql`, `src/governance/staff-roles.ts`, `src/governance/staff-scopes.ts`, `apps/admin/src/app/(admin)/users/staff-manager.tsx`, `apps/admin/src/app/(admin)/users/access-editor.tsx` | | |
| Staff | Activity log of staff actions | done | `src/governance/ledger.ts`, `apps/admin/src/app/(admin)/approvals/` | | |
| Reports | Sales, by product, by variant, orders, AOV, returning customers, inventory, low stock | done | `src/reports/routes.ts` | | |
| Reports | Sales by channel and discount, sessions, payouts and disputes | done | `src/reports/routes.ts`, `src/finance/routes.ts` | | |
| Reports | Customer cohorts and tax liability with CSV export. Agent tax reads require `customer_pii`. | done | `src/reports/reports.ts`, `src/reports/routes.ts`, `src/reports/cohorts-tax.test.ts`, `apps/admin/src/app/(admin)/reports/[slug]/page.tsx` | | |
| Settings | Store name, currency, country | partial: store name editable (`PATCH /shop`); base currency and country locked after setup by design | `src/shop/details.ts` | | |
| Settings | Store email, address, phone, timezone, units, order-id format | done | `src/shop/details.ts`, `db/0490_settings_set1.sql` | | |
| Settings | Policies (refund, shipping, privacy, terms) | done | `src/content/blog.ts`, `apps/admin/src/app/(admin)/settings/policies/` | | |
| Settings | Domains | done | `src/shop/domain.ts`, `src/shop/domains-admin.ts`, `apps/admin/src/app/(admin)/settings/domains/page.tsx` | | |
| Settings | Metafield and metaobject definitions | done | `src/governance/actions.ts`, `src/content/**` | | |
| Apps | Webhook subscriptions, delivery log | done | `src/webhooks/**`, `apps/admin/src/app/(admin)/settings/notifications/webhooks/` | | |
| Apps | Admin GraphQL API (`2026-10`, 455 root fields with 179 queries and 276 guarded mutations across 1,649 SDL types) | done | `src/admin-graphql/schema.graphql`, `src/admin-graphql/schema.ts`, [docs/compatibility-matrix.md](../compatibility-matrix.md) | | |
| Apps | Custom app tokens with scopes | done | `src/apps/scopes.ts`, `src/apps/guard.ts`, `src/apps/oauth-routes.ts` | | |
| Markets | Multi-currency Markets, rounding rules, fixed-price overrides | done | `src/markets/**`, `apps/admin/src/app/(admin)/markets/` | | |
| Out | B2B, POS, Shopify Flow | out | Intentionally out of scope | | |

**89 baseline rows** · 83 done, 4 partial, 0 missing, 2 out of scope.

## Post-0870 parity and extensibility additions (`db/0871` to `db/0946`)

| Area | Capability | Status | Evidence |
| --- | --- | --- | --- |
| Privacy & Ops | Customer privacy erasure & abandoned checkout operations | done | `db/0871_customer_privacy_and_abandoned_ops.sql` |
| Markets & Tax | Market catalog pricing, per-product tax codes, customer metafields | done | `db/0872_markets_catalog_taxes_customer_metafields.sql`, `db/0883_product_tax_codes.sql` |
| Orders & Checkout | Order edit shipping & store credit redemption at checkout | done | `db/0873_order_edit_shipping_and_store_credit_checkout.sql` |
| Checkout | Post-purchase one-click upsells | done | `db/0882_post_purchase_upsells.sql`, `src/checkout/post-purchase.ts`, `apps/admin/src/app/(admin)/settings/checkout/theme/` (checkout block and post-purchase upsell offer UI) |
| Email | Resend/SES bounce & complaint suppressions and triggered notifications | done | `db/0884_email_suppressions_and_triggers.sql`, `src/email/triggers.ts` |
| Domains & Shipping | Self-serve custom domains & Archway Shipping wallet | done | `db/0885_self_serve_domains_and_wallet.sql` |
| Functions | Expanded 8-target Wasm Functions (discounts, cart transforms, validations, delivery & payment customizations, app UI metadata) | done | `db/0886_functions_expanded_targets.sql`, `db/0933`–`db/0939`, `docs/functions.md` |
| International | Multi-language translations (including metafield translations) | done | `db/0887_translations.sql`, `db/0916_metafield_translations.sql` |
| Channels | Sales channels & catalog publications | done | `db/0888_sales_channels_publications.sql` |
| Analytics | Custom reports builder | done | `db/0889_custom_reports.sql` |
| Products | Digital downloads | done | `db/0890_digital_downloads.sql`, `docs/digital-downloads.md` |
| Discovery | Search merchandising & back-in-stock waitlists | done | `db/0891_search_merchandising.sql`, `db/0892_back_in_stock_waitlist.sql` |
| Fulfillment | Split shipping, inbound shipments & carrier inbound webhooks | done | `db/0893_split_shipping.sql`, `db/0896_fulfillment_carrier_inbound.sql`, `db/0907`–`db/0908` |
| API & Bulk | Shopify `2026-10` Bulk Operations & saved searches | done | `db/0894_bulk_operations.sql`, `db/0914_saved_searches.sql` |
| Orders | Pre-orders, deposits, manual payment terms & deferred balance collection | done | `db/0895_preorder_deposits.sql`, `db/0925`–`db/0926`, `src/orders/deferred-balance.ts` |
| Returns | Reverse deliveries, return dispositions, cancellations & inspection resolution | done | `db/0906`, `db/0927`–`db/0932` |
| Taxonomy & Metafields | Standard product taxonomy hierarchy, attributes, category constraints & standard metafield templates | done | `db/0940`–`db/0943` |
| Operations & Security | Scheduled store backups, high-scale indexes, config receipts, PostgreSQL 18 `base.archway_org_id()` forced RLS with table comments, hardened shipping definer search paths, and PayPal pending-refund reconciliation | done | `db/0876` to `db/0881`, `db/0897` to `db/0899`, `db/0901`, `db/0944_rls_org_helper_and_table_comments.sql`, `db/0945_harden_shipping_definer_search_path_and_temp.sql`, `db/0946_paypal_pending_refund_reconciliation.sql` |
| Apps | Zero-marketplace GitHub-repo apps (`archway.app.v1`) with SHA-pinned upgrades & atomic cascade uninstall | done | `db/0900_github_source_apps.sql`, `src/apps/manifest.ts`, `src/apps/source-install.ts`, `docs/apps.md` |

## Remaining concrete gaps (31 Dec 2026)

1. **Live vendor checks & Phase 1 adapter gating.** Phase 1 enables **Stripe, Stripe Tax, PayPal Complete Payments, and Braintree** by default. All other BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Signifyd, NoFraud, Zonos) are gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1` until verified via `scripts/verify-vendor-sandboxes.ts` with approved sandbox credentials; shipping BYOK preview adapters (ShipEngine, EasyPost, ShipBob, ShipStation) likewise require live merchant sandbox verification. For [Archway Shipping](../archway-shipping.md), confirm the referral account response and signed webhook routing.
2. **Payment activation.** Obtain staging sign-off for [Connect, manual capture, and 3DS verification](../payments-wave4-connect-capture-3ds-adr.md) and verify the applicable live seller, wallet, and dispute flows in the [express checkout and PayPal verification checklist](../payments-wave5-express-paypal-polish-adr.md) before rollout.
3. **Future notification triggers.** Order links, payment reminders, gift card receipts, email change and marketing confirmations, customer contact and the saved payment method update request are sent now (`TRIGGERED_TOPICS` in `src/email/topics.ts`, `src/email/triggers.ts`). The entries still `topic: null` in `src/notifications/catalogue.ts` are password reset (sign-in is a passwordless code), saved payment method add and restore requests, and fulfillment requests (no email route to a 3PL). Pickup and local delivery already use `fulfillments/update` in `src/email/deliver.ts`, covered by `src/notifications/parity-delivery.test.ts`.
4. **Store setup.** Base currency and country remain locked after setup by design. Merchants can edit the store name in `src/shop/details.ts`.
5. **Item refunds and returns.** Item-level actions require funded quantities per sale after an edit or exchange. Amount refunds remain available. Exchanges are currently blocked for all orders.
