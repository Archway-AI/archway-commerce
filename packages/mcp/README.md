# @archway-ai/mcp

`@archway-ai/mcp` is optional companion tooling in this workspace, licensed under Apache-2.0 and kept workspace-private. You do not need it to run the core Archway Commerce engine or merchant admin.

The server lets an AI agent operate a single Archway Commerce shop under that shop's governance policy over stdio or Streamable HTTP. At startup it reads the engine's operator manifest (`GET /admin/v1/orgs/{orgId}/manifest/operator`) and generates one MCP tool for every governed action.

The server calls the engine's Admin API with an agent key (`cmk_...`). It never connects to PostgreSQL directly and never holds a staff key or shared admin token.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `ARCHWAY_API_URL` | Engine origin, such as `https://commerce.example.com`. Plain HTTP is allowed only on loopback (`127.0.0.1`, `localhost`, `[::1]`). |
| `ARCHWAY_ORG_ID` | Target shop UUID. |
| `ARCHWAY_AGENT_KEY` | Shop-scoped agent key (`cmk_...`) acting on behalf of a named person. Create one with `node scripts/gov-keys.ts` from the repository root. |
| `ARCHWAY_MCP_TOKEN` | HTTP mode only. Bearer token required from callers when listening beyond loopback. |
| `ARCHWAY_MCP_PORT`, `ARCHWAY_MCP_HOST` | HTTP mode only. Default `4715` on `127.0.0.1`. |
| `ARCHWAY_MCP_ALLOWED_HOSTS` | HTTP mode only. Comma-separated extra hostnames allowed behind a proxy. Requests with any `Host` or `Origin` outside `localhost`, `127.0.0.1`, `[::1]`, `ARCHWAY_MCP_HOST`, and this list receive HTTP 403. |
| `ARCHWAY_TIMEOUT_MS` | Engine request timeout in milliseconds. Default `20000`. |

## Optional Shopify settings preview

Run one MCP process per shop. To enable `commerce_shopify_profile_preview`, set `SHOPIFY_IMPORT_SHOP` to the source shop's `myshopify.com` hostname and provide either `SHOPIFY_ADMIN_ACCESS_TOKEN` or both `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` in the process environment. Use a trusted Commerce engine origin without a path or query.

The tool takes no arguments and returns proposed settings, review counts, skipped sections, and a handoff checklist. Staff can download the full draft in Admin or run the [store profile command](../../docs/shopify-import.md#preview-a-store-profile). Keep Shopify credentials out of prompts, tool calls, and committed files.

## Run locally

Install workspace dependencies from the repository root with Node 26 and pnpm.

```sh
pnpm install --frozen-lockfile
```

### Stdio transport

Start over stdio from the repository root or register the entrypoint with an MCP client such as Claude Code or MCP Inspector.

```sh
ARCHWAY_API_URL=http://127.0.0.1:4318 \
ARCHWAY_ORG_ID=<org-uuid> \
ARCHWAY_AGENT_KEY=<cmk_...> \
pnpm --filter @archway-ai/mcp start
```

```sh
claude mcp add archway-commerce \
  --env ARCHWAY_API_URL=https://commerce.example.com \
  --env ARCHWAY_ORG_ID=<org-uuid> \
  --env ARCHWAY_AGENT_KEY=<cmk_...> \
  -- node /path/to/archway-commerce/packages/mcp/src/cli.ts
```

### Streamable HTTP transport

Pass `--http` to expose `POST /mcp` (stateless per request) and `GET /health`.

```sh
ARCHWAY_API_URL=http://127.0.0.1:4318 \
ARCHWAY_ORG_ID=<org-uuid> \
ARCHWAY_AGENT_KEY=<cmk_...> \
node packages/mcp/src/cli.ts --http --port 4715
```

When binding beyond loopback, set `ARCHWAY_MCP_HOST` and `ARCHWAY_MCP_TOKEN`, and terminate TLS in front of the listener.

## Tools and resources

- **Writes.** The server generates one tool per governed action (`cm_price_set` for `cm.price.set`) using the manifest's summary and JSON Schema. Input is validated locally before any request leaves the process. Pass `idempotencyKey` to make retries safe.
- **Reads.** Paged read-only tools accept `limit` (1 to 100) and `cursor` (`pageInfo.nextCursor`). Built-in reads include `commerce_products_list`, `commerce_products_get`, `commerce_inventory_list`, `commerce_customers_list`, `commerce_orders_list`, `commerce_orders_get`, `commerce_discounts_list`, `commerce_shipping_list`, `commerce_tax_get`, `commerce_menus_list`, `commerce_redirects_list`, `commerce_metaobjects_list`, `commerce_metrics_get`, `commerce_low_stock_list`, `commerce_content_list`, `commerce_webhooks_list`, `commerce_policies_list`, `commerce_events_catalogue`, `commerce_approvals_list`, and `commerce_approval_status`.
- **Resources.** `archway://events/catalogue`, `archway://events/{topic}`, `archway://shop/policies`, `archway://shop/policies/{kind}`, and `archway://governance/actions`.

## Write outcomes and limits

Every write returns the engine receipt ID and one of four statuses.

- `applied`. The action ran under level 2 or 3 policy, and `result` contains the engine response.
- `pending_approval`. A person must approve the request before anything changes. Poll `commerce_approval_status` with the returned ID until it reaches `executed`, `rejected`, `failed`, or `expired`.
- `refused`. The engine rejected the call, and `error` returns its response body unchanged.
- `invalid_input`. Local schema validation failed, so no request reached the engine.

Agent keys obey the shop's governance boundaries.

- Money-moving tools send `X-Archway-Approval: required`. In standalone mode the engine holds the request for human approval regardless of policy level. In Base mode, configure Base policy to require human approval for refunds, or the engine refuses the request with HTTP 409 `approval_hold_unavailable`.
- An agent cannot approve requests, create or read keys, or bypass governed actions.
- The server never prints `ARCHWAY_AGENT_KEY` to results, logs, or stderr.

## Test and lint

Run checks from the repository root. The test suite starts a real engine against a temporary PostgreSQL database and tests both stdio and HTTP transports.

```sh
pnpm --filter @archway-ai/mcp typecheck
pnpm --filter @archway-ai/mcp lint
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_dev pnpm --filter @archway-ai/mcp test
```
