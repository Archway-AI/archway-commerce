# @archway-ai/mcp

`@archway-ai/mcp` is optional companion tooling in this workspace, licensed under Apache-2.0 and kept workspace-private. You do not need it to run the core Archway Commerce engine or merchant admin.

The server lets an AI agent operate a single Archway Commerce shop under that shop's governance policy over stdio or Streamable HTTP. At startup it reads the engine's operator manifest (`GET /admin/v1/orgs/{orgId}/manifest/operator`) and generates one MCP tool for every governed action.

The server calls the engine's Admin API with an agent key (`cmk_...`). It never connects to PostgreSQL directly and never holds a staff key or shared admin token.

## Quick start

1. Create the person the agent acts for, then the agent key. Run both from the repository root with database access. Each `create` prints the key's `id` and its one-time `key`. Pass the person's `id` to the second command. Give only the agent key to the MCP process.

   ```sh
   node --env-file=.env scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind person --role owner --display "Store Owner"
   node --env-file=.env scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind agent --on-behalf-of <person key id> --display "Shop agent" --expires-in-days 30
   ```

2. Check the configuration. `--check` reads the operator manifest with the agent key, prints the tool count and the active toolsets, and exits `0`.

   ```sh
   ARCHWAY_API_URL=http://127.0.0.1:4318 ARCHWAY_ORG_ID=<org-uuid> ARCHWAY_AGENT_KEY=<cmk_...> \
     node packages/mcp/src/cli.ts --check --toolsets core
   ```

## Toolsets

The full server lists about 360 tools. OpenAI's agents accept at most 128 tools, and Cursor works best with 40 to 80. **Use `--toolsets core` for Cursor, OpenAI clients and Claude Desktop.** `core` lists fewer than 45 tools for catalog, inventory, orders, refunds, returns, customers, discounts, metrics and approvals.

| Toolset | What it lists |
| --- | --- |
| `core` | The curated everyday set above |
| `catalog` | Products, variants, prices, collections, inventory, locations, metafields, metaobjects, files and search |
| `orders` | Orders, order edits, draft orders, fulfillment, shipping labels, returns, refunds and subscriptions |
| `customers` | Customers, segments, customer accounts and loyalty |
| `discounts` | Discounts and gift cards |
| `content` | Pages, blogs, articles, menus, redirects, translations and policies |
| `analytics` | Reports, metrics and pixels |
| `settings` | Shop, checkout, shipping, tax, markets, webhooks, functions and everything else |
| `all` | Every tool (the default) |

Combine toolsets with commas (`--toolsets catalog,orders`). Add `--read-only` to list only read-only tools. `commerce_approval_status` is always listed, because a write can answer `pending_approval`.

## Command line

```text
archway-commerce-mcp [--toolsets <csv>] [--read-only] [--http] [--port <1-65535>] [--host <address>] [--check] [-v|--version] [-h|--help]
```

The server uses stdio by default. `--http` serves Streamable HTTP at `POST /mcp`. An unknown option, a port outside `1..65535` or an unknown toolset exits with status `2`.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `ARCHWAY_API_URL` | Engine origin, such as `https://commerce.example.com`. Plain HTTP is allowed only on loopback (`127.0.0.1`, `localhost`, `[::1]`). |
| `ARCHWAY_ORG_ID` | Target shop UUID. |
| `ARCHWAY_AGENT_KEY` | Shop-scoped agent key (`cmk_...`) acting on behalf of a named person. See [Quick start](#quick-start). |
| `ARCHWAY_MCP_TOOLSETS` | Same as `--toolsets`. The flag wins when both are set. |
| `ARCHWAY_MCP_READ_ONLY` | `1` is the same as `--read-only`. |
| `ARCHWAY_MCP_TOKEN` | HTTP mode only. Bearer token required from callers when listening beyond loopback. |
| `ARCHWAY_MCP_PORT`, `ARCHWAY_MCP_HOST` | HTTP mode only. Default `4715` on `127.0.0.1`. |
| `ARCHWAY_MCP_ALLOWED_HOSTS` | HTTP mode only. Comma-separated extra hostnames allowed behind a proxy. Requests with any `Host` or `Origin` outside `localhost`, `127.0.0.1`, `[::1]`, `ARCHWAY_MCP_HOST`, and this list receive HTTP 403. |
| `ARCHWAY_TIMEOUT_MS` | Engine request timeout in milliseconds. Default `20000`. |

## Optional Shopify settings preview

Run one MCP process per shop. To enable `commerce_shopify_profile_preview`, set `SHOPIFY_IMPORT_SHOP` to the source shop's `myshopify.com` hostname and provide either `SHOPIFY_ADMIN_ACCESS_TOKEN` or both `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` in the process environment. Use a trusted Commerce engine origin without a path or query.

The tool takes no arguments and returns proposed settings, review counts, skipped sections, and a handoff checklist. Staff can download the full draft in Admin or run the [store profile command](../../docs/shopify-import.md#preview-a-store-profile). Keep Shopify credentials out of prompts, tool calls, and committed files.

## Client configuration

Install workspace dependencies from the repository root with Node 26 and pnpm (`pnpm install --frozen-lockfile`). Replace `/path/to/archway-commerce` with your checkout's absolute path. Ready-to-copy files are in [`examples/mcp`](../../examples/mcp).

### Claude Desktop

Add the server to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`).

```json
{
  "mcpServers": {
    "archway-commerce": {
      "command": "node",
      "args": ["/path/to/archway-commerce/packages/mcp/src/cli.ts", "--toolsets", "core"],
      "env": {
        "ARCHWAY_API_URL": "http://127.0.0.1:4318",
        "ARCHWAY_ORG_ID": "<org-uuid>",
        "ARCHWAY_AGENT_KEY": "<cmk_...>"
      }
    }
  }
}
```

### Cursor

Add the server to `~/.cursor/mcp.json` or the project's `.cursor/mcp.json`. Keep `--toolsets core`: Cursor slows down and drops tools above about 80.

```json
{
  "mcpServers": {
    "archway-commerce": {
      "command": "node",
      "args": ["/path/to/archway-commerce/packages/mcp/src/cli.ts", "--toolsets", "core"],
      "env": {
        "ARCHWAY_API_URL": "http://127.0.0.1:4318",
        "ARCHWAY_ORG_ID": "<org-uuid>",
        "ARCHWAY_AGENT_KEY": "<cmk_...>"
      }
    }
  }
}
```

### Claude Code

```sh
claude mcp add archway-commerce \
  --env ARCHWAY_API_URL=http://127.0.0.1:4318 \
  --env ARCHWAY_ORG_ID=<org-uuid> \
  --env ARCHWAY_AGENT_KEY=<cmk_...> \
  -- node /path/to/archway-commerce/packages/mcp/src/cli.ts --toolsets core
```

### VS Code

Add the server to `.vscode/mcp.json`. VS Code prompts for the agent key once and stores it securely.

```json
{
  "inputs": [{ "type": "promptString", "id": "archway-agent-key", "description": "Archway agent key (cmk_...)", "password": true }],
  "servers": {
    "archway-commerce": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/archway-commerce/packages/mcp/src/cli.ts", "--toolsets", "core"],
      "env": {
        "ARCHWAY_API_URL": "http://127.0.0.1:4318",
        "ARCHWAY_ORG_ID": "<org-uuid>",
        "ARCHWAY_AGENT_KEY": "${input:archway-agent-key}"
      }
    }
  }
}
```

### Streamable HTTP and MCP Inspector

Pass `--http` to expose `POST /mcp` (stateless per request) and `GET /health`. The server answers `OPTIONS /mcp` preflights and sends CORS headers to browser origins on its allowed host names, so MCP Inspector can connect directly.

```sh
ARCHWAY_API_URL=http://127.0.0.1:4318 ARCHWAY_ORG_ID=<org-uuid> ARCHWAY_AGENT_KEY=<cmk_...> \
  node packages/mcp/src/cli.ts --http --port 4715 --toolsets core
npx @modelcontextprotocol/inspector
```

In Inspector, choose the **Streamable HTTP** transport and the URL `http://127.0.0.1:4715/mcp`. When binding beyond loopback, set `ARCHWAY_MCP_HOST` and `ARCHWAY_MCP_TOKEN`, and terminate TLS in front of the listener.

## Tools and resources

- **Writes.** The server generates one tool per governed action (`cm_price_set` for `cm.price.set`) using the manifest's summary and JSON Schema. Input is validated locally before any request leaves the process. Every write tool requires `idempotencyKey`; see [Retry-safe writes](#retry-safe-writes).
- **Reads.** Each read tool's input schema is the manifest's `query` schema for that route, so the documented filters (for example `status`, `fulfillment_status`, `tag` and `email` on `commerce_orders_list`, or `from`, `to`, `interval` and `format` on the reports) are accepted and anything else is refused locally. Paged reads return `pageInfo.nextCursor`, and each tool's description names the argument that takes it back (`after` on most lists, `cursor` on orders). Built-in reads include `commerce_products_list`, `commerce_products_get`, `commerce_inventory_list`, `commerce_customers_list`, `commerce_orders_list`, `commerce_orders_get`, `commerce_discounts_list`, `commerce_shipping_list`, `commerce_tax_get`, `commerce_menus_list`, `commerce_redirects_list`, `commerce_metaobjects_list`, `commerce_metrics_get`, `commerce_low_stock_list`, `commerce_content_list`, `commerce_webhooks_list`, `commerce_policies_list`, `commerce_events_catalogue`, `commerce_approvals_list`, and `commerce_approval_status`.
- **Resources.** `archway://events/catalogue`, `archway://events/{topic}`, `archway://shop/policies`, `archway://shop/policies/{kind}`, and `archway://governance/actions`.

## Write outcomes and limits

Every write returns one of five statuses. Responses from the engine include the receipt ID when a governance request was recorded.

- `applied`. The action ran under level 2 or 3 policy, and `result` contains the engine response.
- `pending_approval`. A person must approve the request before anything changes. Poll `commerce_approval_status` with the returned ID until it reaches `executed`, `rejected`, `failed`, or `expired`.
- `refused`. The engine rejected the call, and `error` returns its response body unchanged.
- `invalid_input`. Local schema validation failed, so no request reached the engine.
- `engine_unreachable`. The engine did not answer in `ARCHWAY_TIMEOUT_MS`, or the connection failed. On a write, the answer repeats `idempotencyKey` and says to retry with it.

## Retry-safe writes

Every write tool is a governed action that moves money or changes shop state: refunds, captures and payments, cancellations, order edits, fulfillments, gift cards, store credit, discounts, products, prices and inventory. Each one requires a caller-supplied `idempotencyKey`, a string of 1 to 200 printable ASCII characters without spaces (the engine's `Idempotency-Key` rule; the `module-event:` prefix is reserved). A call that omits the key, or passes an empty or blank one, is refused as `invalid_input` with `sent: false` before any HTTP request. Read tools take no key.

- Make one key per intent, before the first attempt, for example `refund-order-1042-damaged`. Keep it with the task, not the attempt.
- The server forwards the key verbatim as the `idempotency-key` header and never generates or changes one.
- A timeout is ambiguous. The engine may have recorded the action or proposal before the answer was lost. Retry the same call with the same `idempotencyKey`. The engine answers with the first result, the same receipt or pending approval, instead of acting twice.
- A new key is a new intent. Use one only when you mean a second, separate action.

Existing callers that already pass `idempotencyKey` are unchanged. Callers that relied on omitting it must now pass one.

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
