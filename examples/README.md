# Examples

Runnable starters for building on Archway Commerce. Each one is a single Node 26 TypeScript file run with `node` from the repository root. Nothing needs a build step, and no example adds a dependency.

## Start an engine

Run `./scripts/quickstart.sh` from the repository root. It boots the engine on `http://127.0.0.1:4318`, seeds the demo shop and prints a demo owner key. The examples default to that engine and shop. Set `ARCHWAY_API_URL` to use another engine. To run the engine without Docker, follow [docs/RUNBOOK.md](../docs/RUNBOOK.md).

The Shopify SDK and MCP examples import workspace packages (`@shopify/admin-api-client` and `@modelcontextprotocol/sdk`). Run `pnpm install --frozen-lockfile` once before you use them.

| Example | What it shows | Run |
| --- | --- | --- |
| [tour.ts](tour.ts) | Recommended 5-second end-to-end tour (no `pnpm install` or Stripe keys): Discovery, `/ready`, Storefront catalog and cart with `WELCOME10` and `DEMO-GIFT-CARD-2026`, `$0` hosted checkout confirmation, and optional Admin GraphQL verification | `node examples/tour.ts` |
| [storefront-graphql](storefront-graphql) | Catalog query, then `cartCreate`, `cartLinesAdd` and `checkoutUrl` (pass `--demo-gift-card` for a `$0` cart) | `node examples/storefront-graphql/cart-checkout.ts` |
| [admin-graphql](admin-graphql) | `X-Shopify-Access-Token`, `Idempotency-Key` and `extensions.cost` | `ARCHWAY_OWNER_KEY=<cmk_...> node examples/admin-graphql/products-orders.ts` |
| [shopify-sdk-drop-in](shopify-sdk-drop-in) | Shopify's unmodified `@shopify/admin-api-client` against a local engine | `ARCHWAY_OWNER_KEY=<cmk_...> node examples/shopify-sdk-drop-in/index.ts` |
| [webhook-receiver](webhook-receiver) | `X-Shopify-Hmac-Sha256` verification, deduplication by `X-Shopify-Webhook-Id`, bounded body reads | `ARCHWAY_WEBHOOK_SECRET=<secret> node examples/webhook-receiver/server.ts` |
| [mcp](mcp) | Claude Code, Claude Desktop, Cursor and VS Code configs for the operator MCP server with `--toolsets core` | `./scripts/quickstart.sh --mcp` or copy a config file |
| [loyalty](loyalty) | A commerce module with actions, reads, events, subscriptions and migrations | See [loyalty/README.md](loyalty/README.md) |

## Keys

The Storefront examples use the seeded demo token `prototype-not-a-secret` unless `ARCHWAY_STOREFRONT_TOKEN` is set.

The Admin examples need a person's `cmk_` key. They read `ARCHWAY_OWNER_KEY`, then `ARCHWAY_ADMIN_KEY`, then `ARCHWAY_ADMIN_TOKEN`. The `ARCHWAY_ADMIN_TOKEN` in `.env` is the shared read-only token, so it cannot run the `productCreate` mutation. Use the owner key that `./scripts/quickstart.sh` printed:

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
