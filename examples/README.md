# Examples

Run these examples from the repository root with Node 26. They need no build step.

## Start an engine

Run `./scripts/quickstart.sh` from the repository root. It boots the engine on `http://127.0.0.1:4318`, seeds the demo shop, and prints a demo owner key. The examples default to that engine and shop. Set `ARCHWAY_API_URL` to target another engine. To run the engine without Docker, follow [docs/RUNBOOK.md](../docs/RUNBOOK.md).

The Shopify SDK and MCP examples import workspace packages (`@shopify/admin-api-client` and `@modelcontextprotocol/sdk`). Run `pnpm install --frozen-lockfile` once before you use them.

Use a disposable shop. Export the [owner key](#keys) for the three workflows after the tour. The tour can skip its Admin read unless you pass `--strict`. For strict release verification, use [release-smoke.ts](../scripts/release-smoke.ts). Older builds can place a zero-balance order on GET. Use a build with the checkout review screen before running the refund example.

| Example | What it shows | Run |
| --- | --- | --- |
| [Tour](tour.ts) | Check readiness and place a demo order with `WELCOME10` and `DEMO-GIFT-CARD-2026` (Node 22.18+, 24 LTS, or 26; or run via `./scripts/quickstart.sh --prebuilt --tour`). The release flow reviews the zero balance on GET and confirms on POST. | `node examples/tour.ts` |
| [Shopify app and live webhook loop](shopify-app-webhook-loop/README.md) | Start a local HTTP webhook receiver on `127.0.0.1:0`, subscribe via `webhookSubscriptionCreate`, create one draft product, verify live `X-Shopify-Hmac-Sha256` delivery and `X-Shopify-Event-Id`, reject tampered bodies (`401`), deduplicate repeat `X-Shopify-Webhook-Id` deliveries, and verify idempotent mutation retry. Pass `--allow-http-skip` on remote HTTPS-only hosts. | `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1 node examples/shopify-app-webhook-loop/index.ts` |
| [Storefront to partial fulfillment and refund](storefront-to-refund/README.md) | Buy 2 units in zero-key gift-card mode or `--stripe-test` mode, fulfill 1 of 2 units (`PARTIALLY_FULFILLED`), cancel and refund the 1 unshipped unit with `@idempotent(key: $key)` (`PARTIALLY_REFUNDED`), leave 1 shipped unit fulfilled, and verify exact integer minor-unit money conservation. | `node examples/storefront-to-refund/index.ts` |
| [Shopify import rehearsal](shopify-import-rehearsal/README.md) | Import sample catalog CSV and variant inventory levels, bulk-import historical customers plus paid, partially refunded, and fully refunded orders via `archway.migration.v1` canonical NDJSON, trigger real customer account invitations, and reconcile every count and cent against the source fixtures. | `node examples/shopify-import-rehearsal/index.ts` |
| [storefront-graphql](storefront-graphql) | Catalog query, `cartCreate`, `cartLinesAdd`, and `checkoutUrl` (pass `--demo-gift-card` for a `$0` cart). | `node examples/storefront-graphql/cart-checkout.ts` |
| [admin-graphql](admin-graphql) | `X-Shopify-Access-Token`, `Idempotency-Key`, and `extensions.cost`. | `node examples/admin-graphql/products-orders.ts` |
| [shopify-sdk-drop-in](shopify-sdk-drop-in) | Shopify's unmodified `@shopify/admin-api-client` against a local engine. | `node examples/shopify-sdk-drop-in/index.ts` |
| [webhook-receiver](webhook-receiver) | Set `ARCHWAY_WEBHOOK_SECRET` for `X-Shopify-Hmac-Sha256` verification, deduplication by `X-Shopify-Webhook-Id`, and bounded body reads. | `node examples/webhook-receiver/server.ts` |
| [mcp](mcp) | Claude Code, Claude Desktop, Cursor, and VS Code configs for the operator MCP server with `--toolsets core`. | `./scripts/quickstart.sh --mcp` or copy a config file |
| [loyalty](loyalty) | A commerce module with actions, reads, events, subscriptions, and migrations. | See [loyalty/README.md](loyalty/README.md) |

## Test without an engine

Each suite starts its own loopback HTTP servers and needs no shop credentials, payment accounts, or external services.

```sh
node --test examples/shopify-app-webhook-loop/index.test.ts
node --test examples/storefront-to-refund/index.test.ts
node --test examples/shopify-import-rehearsal/index.test.ts
```

## Keys

The Storefront examples use the seeded demo token `prototype-not-a-secret` unless `ARCHWAY_STOREFRONT_TOKEN` is set.

The Admin examples need a person's `cmk_` key. Set `ARCHWAY_OWNER_KEY` for all writes. The `ARCHWAY_ADMIN_TOKEN` in `.env` is the shared read-only token, so it cannot run write mutations such as `productCreate` or `webhookSubscriptionCreate`. Export the owner key that `./scripts/quickstart.sh` printed.

```sh
export ARCHWAY_OWNER_KEY=cmk_...
```

To mint another owner key on the Docker Compose stack, run the command inside the `app` container. The demo shop's org ID is `00000000-0000-4000-8000-000000000001`, the same value as `ARCHWAY_ADMIN_TOKEN_ORG` in `.env`.

```sh
docker compose exec -T app node scripts/gov-keys.ts create \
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
