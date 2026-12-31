# Examples

Runnable starters for building on Archway Commerce. Each one is a single Node 26 TypeScript file run with `node` from the repository root. Nothing needs a build step, and no example adds a dependency.

Start a local engine first (`docs/RUNBOOK.md`): the examples default to `http://127.0.0.1:4318` and the seeded demo shop. Set `ARCHWAY_API_URL` to use another engine.

| Example | What it shows | Run |
| --- | --- | --- |
| [storefront-graphql](storefront-graphql) | Catalog query, then `cartCreate`, `cartLinesAdd` and `checkoutUrl` | `node examples/storefront-graphql/cart-checkout.ts` |
| [admin-graphql](admin-graphql) | `X-Shopify-Access-Token`, `Idempotency-Key` and `extensions.cost` | `ARCHWAY_ADMIN_TOKEN=<cmk_...> node examples/admin-graphql/products-orders.ts` |
| [shopify-sdk-drop-in](shopify-sdk-drop-in) | Shopify's unmodified `@shopify/admin-api-client` against a local engine | `ARCHWAY_ADMIN_TOKEN=<cmk_...> node examples/shopify-sdk-drop-in/index.ts` |
| [webhook-receiver](webhook-receiver) | `X-Shopify-Hmac-Sha256` verification, deduplication by `X-Shopify-Webhook-Id`, bounded body reads | `ARCHWAY_WEBHOOK_SECRET=<secret> node examples/webhook-receiver/server.ts` |
| [mcp](mcp) | Claude Desktop, Cursor and VS Code configs for the operator MCP server with `--toolsets core` | Copy a config file |
| [loyalty](loyalty) | A commerce module: actions, reads, events and migrations | See `src/modules/installed.ts` |

## Keys

The Storefront examples use the seeded demo token `prototype-not-a-secret` unless `ARCHWAY_STOREFRONT_TOKEN` is set. The Admin examples need a person's key. Create an owner key once and keep it out of your shell history:

```sh
node --env-file=.env scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind person --role owner --display "Example owner"
```

The command prints the key once. Export it as `ARCHWAY_ADMIN_TOKEN` in the shell that runs the examples.
