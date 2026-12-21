# @archway-ai/mcp: Archway Commerce for agents

An MCP server that lets an AI agent run a shop on Archway Commerce under the shop's own governance. It speaks stdio and Streamable HTTP.
Its tools are generated at start-up from the engine's operator manifest (`GET /admin/v1/orgs/{orgId}/manifest/operator`), so a governed action
added to the engine is a new tool at the next start. Nothing here is written per action.

The server reaches the engine through its admin API with an **agent key**. It never opens the database or holds a staff key or the shared admin token. The optional Shopify settings preview also uses a source connection.

## What you need

| Variable | |
|---|---|
| `ARCHWAY_API_URL` | The engine's origin, e.g. `https://commerce.example.com` |
| `ARCHWAY_ORG_ID` | The shop's org id (uuid) |
| `ARCHWAY_AGENT_KEY` | An agent key (`cmk_…`). Make one with `node scripts/gov-keys.ts` in the engine repo: an agent acts for one named person |
| `ARCHWAY_MCP_TOKEN` | HTTP only. The bearer callers must send; required when listening beyond loopback |
| `ARCHWAY_MCP_PORT`, `ARCHWAY_MCP_HOST` | HTTP only. Default `4715` on `127.0.0.1` |
| `ARCHWAY_MCP_ALLOWED_HOSTS` | HTTP only. Comma list of extra names callers use to reach the server (a name behind a proxy). The server answers 403 to any request whose `Host` or `Origin` is not `localhost`, `127.0.0.1`, `[::1]`, `ARCHWAY_MCP_HOST` or one of these |
| `ARCHWAY_TIMEOUT_MS` | Default 20000 |

Node 26. Run `pnpm install --frozen-lockfile` from the repository root (or `pnpm install --frozen-lockfile --filter @archway-ai/mcp`).

## Optional Shopify settings preview

Run a separate MCP process for each shop. To enable `commerce_shopify_profile_preview`, set `SHOPIFY_IMPORT_SHOP` to the source shop's `myshopify.com` hostname and supply either `SHOPIFY_ADMIN_ACCESS_TOKEN` or both `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` through the process environment. Use a trusted Commerce engine origin. The server sends the configured connection only in the body of the profile preview request for `ARCHWAY_ORG_ID`.

The tool takes no arguments. It returns a read-only list of proposed fields, review counts, skipped sections and a handoff checklist. Staff can download the private draft in Admin or run the [profile command](../../docs/shopify-import.md#preview-a-store-profile). Keep credentials out of tool calls, prompts and checked-in configurations.

## Claude Code (stdio)

```sh
claude mcp add archway-commerce \
  --env ARCHWAY_API_URL=https://commerce.example.com \
  --env ARCHWAY_ORG_ID=<org uuid> \
  --env ARCHWAY_AGENT_KEY=<cmk_…> \
  -- node /path/to/commerce/packages/mcp/src/cli.ts
```

Any stdio client takes the same command and environment (`.mcp.json`, Claude Desktop, Cursor, MCP Inspector:
`npx @modelcontextprotocol/inspector node src/cli.ts`).

## HTTP

```sh
ARCHWAY_API_URL=… ARCHWAY_ORG_ID=… ARCHWAY_AGENT_KEY=… node src/cli.ts --http --port 4715
```

Endpoint `POST /mcp` (stateless: each request is its own session), health at `GET /health`. It listens on loopback; to listen elsewhere set
`ARCHWAY_MCP_HOST` and `ARCHWAY_MCP_TOKEN`, and put TLS in front.

## What an agent can do

* **Writes**: one tool per governed action, named after it (`cm_price_set` for `cm.price.set`), with the manifest's summary and JSON Schema as
  input. Input is checked against the schema before anything is sent. Optional `idempotencyKey` makes a retry one request.
* **Reads**, read-only and paged where they list (`limit` 1 to 100, then `cursor` = the last page's `pageInfo.nextCursor`):
  `commerce_products_list/get`, `commerce_inventory_list`, `commerce_customers_list`, `commerce_orders_list/get`, `commerce_discounts_list`,
  `commerce_shipping_list`, `commerce_tax_get`, `commerce_menus_list`, `commerce_redirects_list`, `commerce_metaobjects_list`,
  `commerce_metrics_get` (optional ISO 8601 `from` and `to`), `commerce_low_stock_list` (variant and location pairs at or below their configured threshold),
  `commerce_content_list`, `commerce_webhooks_list`, `commerce_policies_list`, `commerce_events_catalogue`,
  `commerce_approvals_list`.
* **Resources**: `archway://events/catalogue` and one `archway://events/{topic}` per topic (`products.update`), `archway://shop/policies[/{kind}]`,
  `archway://governance/actions`.

## What happens to a write

Every answer names the receipt (the governance request id), and is one of:

* `applied`: the action ran (level 2 or 3). `result` is the engine's own answer.
* `pending_approval`: a person has to decide. `approval` has the id, level, reason, who can approve and a link. **Nothing has happened yet.**
  Poll `commerce_approval_status {id}`: it becomes `applied` (status `executed`), or `rejected`, `failed` or `expired`.
* `refused`: the engine said no; its `error` is its body unchanged (`error`, `code`, `userErrors: [{field, message, code}]`).
* `invalid_input`: the call did not match the schema; nothing was sent.

## What an agent cannot do

* **Move money without a person.** Every tool whose action moves money (refunds) is marked destructive and is sent with
  `X-Archway-Approval: required`, which makes the engine hold it for approval whatever the action's level or the org's policy says
  (standalone mode). Base takes no such hold, so in Base mode a held request that Base would run without a person is refused (409
  `approval_hold_unavailable`) instead of run: make Base's policy require approval for refunds. Deletes and redactions are also marked destructive and default to level 1.
* **Approve anything**, its own requests included. Approvals are made by an owner or staff member with their own key.
* **Create, list or reveal keys.** There is no such tool, and the agent key is never echoed into a result, a log or stderr.
* **Do more than its policy allows.** Levels come from the org's governance policy (default levels are in the action manifest): level 0 is
  refused, level 1 waits for a person, levels 2 and 3 run.
* Change the shop outside the governed actions: the engine's admin API has no other writes.

## Develop

```sh
pnpm typecheck && pnpm lint
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_q pnpm test
```

The tests start the real engine on its own Postgres database (`commerce_q_mcp_<pid>`, made from the migrations), seed an owner, staff member and agent key
with the governance test support, and drive the server with the SDK's own client over HTTP and over stdio.
