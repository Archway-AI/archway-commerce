# Rehearse a Shopify import

Use a disposable CAD shop. This example imports draft products with inventory quantities, runs a silent `archway.migration.v1` canonical NDJSON import of historical customers, paid orders, partially refunded orders, and fully refunded orders, triggers real customer account invitations, and reconciles every count and cent against the source fixtures.

Start the demo engine and export its [owner key](../README.md#keys). From the repository root, run with Node 26.

```sh
node examples/shopify-import-rehearsal/index.ts
```

The defaults target the quickstart shop on `http://127.0.0.1:4318`. Set `ARCHWAY_API_URL` and `ARCHWAY_ORG_ID` together for another test shop.

## What this rehearsal executes

1. Parses [sample-catalog.csv](sample-catalog.csv) by handle, creates missing draft products with tracked variants through `POST /admin/v1/orgs/:orgId/products`, and sets each variant's on-hand stock from `Variant Inventory Qty` through `PUT /admin/v1/orgs/:orgId/variants/:variantId/stock`.
2. Serializes [sample-orders.json](sample-orders.json) (two customers plus three CAD orders covering `PAID`, `PARTIALLY_REFUNDED` with a `RETURN` refund line, and `REFUNDED` with a `CANCEL` refund line) into `archway.migration.v1` NDJSON and posts the batch to `POST /admin/v1/orgs/:orgId/import/canonical-ndjson?defaultCurrency=CAD`. Historical order and customer imports stay silent (`liveEvents: false`).
3. Looks up each imported customer through `GET /admin/v1/orgs/:orgId/customers?email=...` and calls `POST /admin/v1/orgs/:orgId/customers/:customerId/send-invite` with an idempotency key so the account transitions from `DISABLED` to `INVITED` for passwordless one-time-code sign-in.
4. Reconciles every product count, variant count, price in integer cents, taxable flag, on-hand inventory level, customer invitation state, per-order total, per-order refund total, aggregate order total (`6595` cents), and aggregate refunded total (`3750` cents). Any mismatch exits with an error. Reruns stay idempotent.

For a full production store export, use the [Shopify importer](../../docs/shopify-import.md). Passwords never transfer from Shopify, and subscription payment tokens require a separate PCI-compliant migration with your payment providers.

## Test without a shop

Run the in-process HTTP and canonical NDJSON parser tests without a key or engine.

```sh
node --test examples/shopify-import-rehearsal/index.test.ts
```
