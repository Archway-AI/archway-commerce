# Examples

Run these examples from the repository root with Node 26. They need no build step.

## Start an engine

Run `./scripts/quickstart.sh` from the repository root. It boots the engine on `http://127.0.0.1:4318`, seeds the demo shop and prints a demo owner key. The examples default to that engine and shop. Set `ARCHWAY_API_URL` to use another engine. To run the engine without Docker, follow [docs/RUNBOOK.md](../docs/RUNBOOK.md).

The Shopify SDK and MCP examples import workspace packages (`@shopify/admin-api-client` and `@modelcontextprotocol/sdk`). Run `pnpm install --frozen-lockfile` once before you use them.

Use a disposable shop. Export the [owner key](#keys) for the three workflows after the tour. The tour can skip its Admin read. For strict release verification, use [release-smoke.ts](../scripts/release-smoke.ts). Older builds can place a zero-balance order on GET. Use a build with the review screen before running the refund example.

| Example | What it shows | Run |
| --- | --- | --- |
| [Tour](tour.ts) | Check readiness and place a demo order with `WELCOME10` and `DEMO-GIFT-CARD-2026`. The release flow reviews the zero balance on GET and confirms on POST. | `node examples/tour.ts` |
| [Shopify app and webhook](shopify-app-webhook-loop/README.md) | Create one draft, verify and deduplicate a signed local fixture, then repeat the write with the same key. | `node examples/shopify-app-webhook-loop/index.ts` |
| [Storefront to refund](storefront-to-refund/README.md) | Confirm checkout, match the paid order to the receipt, fulfill it and verify the full refund. | `node examples/storefront-to-refund/index.ts` |
| [Shopify import rehearsal](shopify-import-rehearsal/README.md) | Import sample products and history. Compare variant prices, tax flags, sales and refunds with the export. | `node examples/shopify-import-rehearsal/index.ts` |
| [storefront-graphql](storefront-graphql) | Catalog query, then `cartCreate`, `cartLinesAdd` and `checkoutUrl` (pass `--demo-gift-card` for a `$0` cart) | `node examples/storefront-graphql/cart-checkout.ts` |
| [admin-graphql](admin-graphql) | `X-Shopify-Access-Token`, `Idempotency-Key` and `extensions.cost` | `node examples/admin-graphql/products-orders.ts` |
| [shopify-sdk-drop-in](shopify-sdk-drop-in) | Shopify's unmodified `@shopify/admin-api-client` against a local engine | `node examples/shopify-sdk-drop-in/index.ts` |
| [webhook-receiver](webhook-receiver) | Set `ARCHWAY_WEBHOOK_SECRET` for `X-Shopify-Hmac-Sha256` verification, deduplication by `X-Shopify-Webhook-Id`, bounded body reads | `node examples/webhook-receiver/server.ts` |
| [mcp](mcp) | Claude Code, Claude Desktop, Cursor and VS Code configs for the operator MCP server with `--toolsets core` | `./scripts/quickstart.sh --mcp` or copy a config file |
| [loyalty](loyalty) | A commerce module with actions, reads, events, subscriptions and migrations | See [loyalty/README.md](loyalty/README.md) |

## Test without an engine

Each suite runs its own HTTP server on loopback. These tests need no shop credentials, payment accounts or external services.

```sh
node --test examples/shopify-app-webhook-loop/index.test.ts
node --test examples/storefront-to-refund/index.test.ts
node --test examples/shopify-import-rehearsal/index.test.ts
```

## Keys

The Storefront examples use the seeded demo token `prototype-not-a-secret` unless `ARCHWAY_STOREFRONT_TOKEN` is set.

The Admin examples need a person's `cmk_` key. Set `ARCHWAY_OWNER_KEY` for all writes. The `ARCHWAY_ADMIN_TOKEN` in `.env` is the shared read-only token, so it cannot run the `productCreate` mutation. Use the owner key that `./scripts/quickstart.sh` printed:

```sh
export ARCHWAY_OWNER_KEY=cmk_...
```

To mint another owner key on the Docker Compose stack, run the command inside the `app` container. The demo shop's org ID is `00000000-0000-4000-8000-000000000001`, the same value as `ARCHWAY_ADMIN_TOKEN_ORG` in `.env`:

```sh
docker compose exec -T app node scripts/gov-keys.ts create \
  --org 00000000-0000-4000-8000-000000000001 \
  --kind person --role owner --display "Example owner"
```

For an engine that runs on the host with `DATABASE_URL` in `.env`, run the same script with Node:

```sh
node --env-file=.env scripts/gov-keys.ts create \
  --org 00000000-0000-4000-8000-000000000001 \
  --kind person --role owner --display "Example owner"
```

Both commands print the key once. The database keeps only its SHA-256 hash.
