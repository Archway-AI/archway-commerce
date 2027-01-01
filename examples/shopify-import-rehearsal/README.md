# Rehearse a Shopify import

Use a disposable CAD shop. This example writes draft products and historical orders with refunds. Catalog writes can send events. Order imports set `liveEvents` to `false`, so the historical sales and refunds stay quiet. Governance still records the writes.

Start the demo and export its [owner key](../README.md#keys). From the repository root, run with Node 26.

```sh
node examples/shopify-import-rehearsal/index.ts
```

The defaults target the quickstart shop on `http://127.0.0.1:4318`. Set `ARCHWAY_API_URL` and `ARCHWAY_ORG_ID` together for another test shop.

1. Read [Shopify product CSV](sample-catalog.csv) rows by handle. Create missing products with nested variants via `POST /admin/v1/orgs/:orgId/products`.
2. Convert [Shopify order fields](sample-orders.json) to integer cents and send each missing order with its refunds to `POST /admin/v1/orgs/:orgId/orders/import`.
3. Read products by handle and orders by Shopify source ID, then fetch order details by destination ID. The table checks distinct sample handles, variant counts, prices, taxable flags, currencies, order totals and refunds. A mismatch exits with an error. The rehearsal leaves existing records in place on reruns.

The fixtures cover one option per product, two-decimal CAD amounts and an amount-only refund. For a full export, use the [Shopify importer](../../docs/shopify-import.md). Its merchant checklist covers customer sign-in invitations, subscription payment token transfers, tax, carriers, apps and webhooks.

Run the in-process HTTP tests without a key or engine.

```sh
node --test examples/shopify-import-rehearsal/index.test.ts
```
