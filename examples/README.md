# Examples

Run these examples from the repository root with Node 26. They need no build step.

## Start an engine

Run `./scripts/quickstart.sh --prebuilt` (or `./scripts/quickstart.sh` to build locally) from the repository root. It boots the engine on `http://127.0.0.1:4318`, seeds the demo shop, and prints a demo owner key. The examples default to that engine and shop. Set `ARCHWAY_API_URL` to target another engine. To run the engine without Docker, follow [docs/RUNBOOK.md](../docs/RUNBOOK.md).

The Shopify SDK and MCP examples import workspace packages (`@shopify/admin-api-client` and `@modelcontextprotocol/sdk`). Run `pnpm install --frozen-lockfile` once before you use them.

Use a disposable shop. Export the [owner key](#keys) before running write workflows. For strict end-to-end tour checks without Node 26 on the host, run the tour inside the quickstart container with `docker compose -f docker-compose.prebuilt.yml exec -T -e ARCHWAY_OWNER_KEY="$ARCHWAY_OWNER_KEY" app node examples/tour.ts --strict --refund`. For release smoke verification, use [release-smoke.ts](../scripts/release-smoke.ts). Older builds can place a zero-balance order on GET. Use a build with the checkout review screen before running the refund example.

| Example | What it shows | Run |
| --- | --- | --- |
| [Tour](tour.ts) | Check discovery and `/ready`, place a demo order with `WELCOME10` and `DEMO-GIFT-CARD-2026`, confirm on POST, check `PAID`, and refund back to `REFUNDED` (Node 22.18+, 24 LTS, or 26; or run via `./scripts/quickstart.sh --prebuilt --tour`). | `node examples/tour.ts --strict --refund` |
| [Demo storefront](demo-storefront/README.md) | Zero-dependency live headless storefront on `http://127.0.0.1:4321` backed by Shopify `2026-10` Storefront GraphQL with a live GraphQL Wire Inspector and one-click `$0` demo checkout. | `./scripts/quickstart.sh --prebuilt --storefront` or `node examples/demo-storefront/server.ts` |
| [Shopify app and live webhook loop](shopify-app-webhook-loop/README.md) | Start a local HTTP webhook receiver on `127.0.0.1:0`, subscribe via `webhookSubscriptionCreate`, create one draft product, verify live `X-Shopify-Hmac-Sha256` delivery and `X-Shopify-Event-Id`, reject tampered bodies (`401`), deduplicate repeat `X-Shopify-Webhook-Id` deliveries, and verify idempotent mutation retry. Pass `--allow-http-skip` on remote HTTPS-only hosts. | `ARCHWAY_WEBHOOK_CALLBACK_HOST=host.docker.internal node examples/shopify-app-webhook-loop/index.ts` (see Docker note below) |
| [Storefront to partial fulfillment and refund](storefront-to-refund/README.md) | Buy 2 units in zero-key gift-card mode or `--stripe-test` mode, fulfill 1 of 2 units (`PARTIALLY_FULFILLED`), cancel and refund the 1 unshipped unit with `@idempotent(key: $key)` (`PARTIALLY_REFUNDED`), leave 1 shipped unit fulfilled, and verify exact integer minor-unit money conservation. | `node examples/storefront-to-refund/index.ts` |
| [Shopify import rehearsal](shopify-import-rehearsal/README.md) | Import sample catalog CSV and variant inventory levels, bulk-import historical customers plus paid, partially refunded, and fully refunded orders via `archway.migration.v1` canonical NDJSON, trigger real customer account invitations, and reconcile every count and cent against the source fixtures. | `node examples/shopify-import-rehearsal/index.ts` |
| [10,000-SKU Shopify migration benchmark](shopify-import-rehearsal/README.md#10000-sku-migration-benchmark) | Generate a deterministic 10,000-SKU synthetic Shopify export with products, variants, collections, customers, and orders, benchmark dry-run or live import throughput and p50/p95 batch latency, verify SHA-256 checksums with zero silent drops, and print a Markdown or JSON field compatibility diff. | `node examples/shopify-import-rehearsal/benchmark.ts --skus 10000 --format markdown` |
| [storefront-graphql](storefront-graphql) | Catalog query, `cartCreate`, `cartLinesAdd`, and `checkoutUrl` (pass `--demo-gift-card` for a `$0` cart). | `node examples/storefront-graphql/cart-checkout.ts` |
| [admin-graphql](admin-graphql) | `X-Shopify-Access-Token`, `Idempotency-Key`, and `extensions.cost`. | `node examples/admin-graphql/products-orders.ts` |
| [shopify-sdk-drop-in](shopify-sdk-drop-in) | Shopify's unmodified `@shopify/admin-api-client` against a local engine. | `node examples/shopify-sdk-drop-in/index.ts` |
| [webhook-receiver](webhook-receiver) | Set `ARCHWAY_WEBHOOK_SECRET` for `X-Shopify-Hmac-Sha256` verification, deduplication by `X-Shopify-Webhook-Id`, and bounded body reads. | `node examples/webhook-receiver/server.ts` |
| [mcp](mcp) | Claude Code, Claude Desktop, Cursor, and VS Code configs for the operator MCP server with `--toolsets core`. | `./scripts/quickstart.sh --prebuilt --mcp` or copy a config file |
| [loyalty](loyalty) | A commerce module with actions, reads, events, subscriptions, and migrations. | See [loyalty/README.md](loyalty/README.md) |

### Docker webhook loop setup

Against a Docker Compose quickstart stack, `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` must be set inside the engine container and the receiver hostname must be reachable from Docker.

1. Add `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` to `.env` and restart `app`.

```sh
printf '\nARCHWAY_WEBHOOKS_ALLOW_HTTP=1\n' >> .env
docker compose -f docker-compose.prebuilt.yml up -d app
```

2. Run the webhook loop with the Docker host alias (`host.docker.internal` on macOS and Windows, or `172.17.0.1` on Linux Docker).

```sh
ARCHWAY_WEBHOOK_CALLBACK_HOST=host.docker.internal node examples/shopify-app-webhook-loop/index.ts
```

Against an engine running directly on the host with `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1`, run `node examples/shopify-app-webhook-loop/index.ts` without `ARCHWAY_WEBHOOK_CALLBACK_HOST`.

### Running CLI commands

Inside this repository checkout, run `pnpm archway <command>` after `pnpm install --frozen-lockfile`, or run `node packages/cli/src/cli.ts <command>` directly with Node 26 for zero-dependency commands (`doctor`, `app inspect`, `mcp config`, and `payments reconciliation`). Outside a checkout, install `@archway/commerce-cli` once published to npm (or build and pack it locally from [packages/cli/README.md](../packages/cli/README.md)) to use the bare `archway` binary on `PATH`.

## Test without an engine

Each suite starts its own loopback HTTP servers and needs no shop credentials, payment accounts, or external services.

```sh
node --test examples/demo-storefront/index.test.ts
node --test examples/shopify-app-webhook-loop/index.test.ts
node --test examples/storefront-to-refund/index.test.ts
node --test examples/shopify-import-rehearsal/index.test.ts
node --test examples/shopify-import-rehearsal/benchmark.test.ts
```

## Keys

The Storefront examples use the seeded demo token `prototype-not-a-secret` unless `ARCHWAY_STOREFRONT_TOKEN` is set.

The Admin examples need a person's `cmk_` key. Set `ARCHWAY_OWNER_KEY` for all writes. The `ARCHWAY_ADMIN_TOKEN` in `.env` is the shared read-only token, so it cannot run write mutations such as `productCreate` or `webhookSubscriptionCreate`. Export the owner key that `./scripts/quickstart.sh` printed.

```sh
export ARCHWAY_OWNER_KEY='cmk_...'
```

To mint another owner key on the Docker Compose stack, run the command inside the `app` container. The demo shop's org ID is `00000000-0000-4000-8000-000000000001`, the same value as `ARCHWAY_ADMIN_TOKEN_ORG` in `.env`.

```sh
docker compose -f docker-compose.prebuilt.yml exec -T app node scripts/gov-keys.ts create \
  --org 00000000-0000-4000-8000-000000000001 \
  --kind person --role owner --display "Example owner"
```

For an engine that runs on the host with `DATABASE_URL` in `.env`, run the same script with Node.

```sh
node --env-file=.env scripts/gov-keys.ts create \
  --org 00000000-0000-4000-8000-000000000001 \
  --kind person --role owner --display "Example owner"
```

Both commands print the key once. The database keeps only its SHA-256 hash.
