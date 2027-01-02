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

## 10,000-SKU migration benchmark

Rehearse a larger Shopify export and measure generation, RFC 4180 CSV and NDJSON parsing, batched HTTP throughput, p50 and p95 batch latency, SHA-256 integrity, and a full field compatibility diff without installing dependencies or running PostgreSQL.

```sh
node examples/shopify-import-rehearsal/benchmark.ts --skus 10000 --format markdown
```

The default `dry-run` mode generates a deterministic seeded export (`3,326` products, `10,000` SKUs, `40` collections, `500` customers, and `1,000` historical orders with `167` refunds) including UTF-8 titles, multi-option variants, zero-inventory and non-taxable SKUs, and unsupported Shopify Liquid, POS, Flow, B2B, Shop Pay, and App Bridge fields. It sends every batch through an in-process loopback HTTP server, verifies source and destination SHA-256 checksums (`0` silent drops), and prints a Markdown or `--format json` report.

Measured on `linux/x64` (Node `v24.22.3`, `--skus 10000 --orders 1000 --batch-size 250`, `n=5`, dry-run loopback HTTP without PostgreSQL writes): median total time `1.32 s` (`1.00` to `1.88 s`), median import throughput `21,174 SKUs/sec` (`19,270` to `30,918 SKUs/sec`), median batch latency `8.94 ms` p50 and `13.08 ms` p95 (`47` batches), bound by single-core CSV parsing, SHA-256 digesting, and JSON serialization.

To benchmark against a running Archway Commerce engine (writes real draft products and canonical NDJSON history to PostgreSQL), pass `--mode live` with `ARCHWAY_OWNER_KEY`:

```sh
export ARCHWAY_OWNER_KEY='cmk_...'
node examples/shopify-import-rehearsal/benchmark.ts \
  --skus 1000 --orders 200 --mode live --api-url http://127.0.0.1:4318
```

Run `node examples/shopify-import-rehearsal/benchmark.ts --help` to see all flags (`--skus`, `--orders`, `--customers`, `--collections`, `--batch-size`, `--concurrency`, `--seed`, `--currency`, `--mode`, `--api-url`, `--org-id`, `--format`).

## Test without a shop

Run the in-process HTTP, canonical NDJSON parser, and 10,000-SKU benchmark suites without a key or engine.

```sh
node --test examples/shopify-import-rehearsal/index.test.ts examples/shopify-import-rehearsal/benchmark.test.ts
```
