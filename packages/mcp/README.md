# @archway-ai/mcp

`@archway-ai/mcp` is optional companion tooling in this workspace, licensed under Apache-2.0 and kept workspace-private until published to npm. You do not need it to run the core Archway Commerce engine or merchant admin.

The server lets an AI agent operate a single Archway Commerce shop under that shop's governance policy over **stdio** or **Streamable HTTP**. At startup it reads the engine's operator manifest (`GET /admin/v1/orgs/{orgId}/manifest/operator`) and generates one MCP tool for every governed action.

The server calls the engine's Admin API with an agent key (`cmk_...`). It never connects to PostgreSQL directly and never holds a staff key or shared admin token.

## Quick start

1. Create the person the agent acts for, then the agent key. Run both from the repository root with database access. Each `create` prints the key's `id` and its one-time `key`. Export the person's `id` as `ARCHWAY_PERSON_KEY_ID` before running the second command, then export the returned agent key as `ARCHWAY_AGENT_KEY`. Give only the agent key to the MCP process.

   ```sh
   export ARCHWAY_ORG_ID="00000000-0000-4000-8000-000000000001"
   node --env-file=.env scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind person --role owner --display "Store Owner"
   export ARCHWAY_PERSON_KEY_ID="00000000-0000-4000-8000-000000000010"
   node --env-file=.env scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind agent --on-behalf-of "$ARCHWAY_PERSON_KEY_ID" --display "Shop agent" --expires-in-days 30
   export ARCHWAY_AGENT_KEY="cmk_replace_with_your_agent_key"
   ```

2. Check the configuration. `--check` reads the operator manifest with the agent key, prints the tool count and the active toolsets, and exits `0`.

   ```sh
   ARCHWAY_API_URL="http://127.0.0.1:4318" ARCHWAY_ORG_ID="$ARCHWAY_ORG_ID" ARCHWAY_AGENT_KEY="$ARCHWAY_AGENT_KEY" \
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
archway-commerce-mcp [--toolsets CSV] [--read-only] [--http] [--port 1-65535] [--host ADDRESS] [--check] [-v|--version] [-h|--help]
```

The server uses **stdio** by default. Pass `--http` to serve **Streamable HTTP** at `POST /mcp` (default `http://127.0.0.1:4715/mcp`) and `GET /health`. An unknown option, a port outside `1..65535`, or an unknown toolset exits with status `2`.

## Transports: stdio vs Streamable HTTP

- **stdio (default).** The MCP client spawns `node /path/to/archway-commerce/packages/mcp/src/cli.ts` (or compiled `dist/cli.js` / `archway-commerce-mcp`) and communicates over stdin/stdout while diagnostics go to stderr. Best for local single-user sessions inside a checkout.
- **Streamable HTTP (`--http`).** Exposes stateless `POST /mcp` and `GET /health` on `http://127.0.0.1:4715/mcp` by default (customizable with `--host` and `--port`, or `ARCHWAY_MCP_HOST` and `ARCHWAY_MCP_PORT`). Ideal for connecting MCP clients without cloning the repository on the client machine, or for running MCP Inspector. When listening beyond loopback (`127.0.0.1`, `localhost`, `[::1]`), `ARCHWAY_MCP_TOKEN` is required as a `Bearer` token and TLS must be terminated in front of the listener.

You can generate ready-to-paste configs for either transport with the CLI:

```sh
archway mcp config --transport stdio --client all
archway mcp config --transport http --client all
```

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

> **Note:** Claude Code expands `$ARCHWAY_AGENT_KEY` from your shell, but Cursor and Claude Desktop JSON configs do **not** expand shell variables — replace `"cmk_replace_with_your_agent_key"` in JSON files with your literal `cmk_...` key.

### Claude Desktop (stdio)

Add the server to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`).

```json
{
  "mcpServers": {
    "archway-commerce": {
      "command": "node",
      "args": ["/path/to/archway-commerce/packages/mcp/src/cli.ts", "--toolsets", "core"],
      "env": {
        "ARCHWAY_API_URL": "http://127.0.0.1:4318",
        "ARCHWAY_ORG_ID": "00000000-0000-4000-8000-000000000001",
        "ARCHWAY_AGENT_KEY": "cmk_replace_with_your_agent_key"
      }
    }
  }
}
```

### Cursor (stdio or Streamable HTTP)

Add the server to `~/.cursor/mcp.json` or the project's `.cursor/mcp.json`. Keep `--toolsets core`: Cursor slows down and drops tools above about 80.

Stdio config:

```json
{
  "mcpServers": {
    "archway-commerce": {
      "command": "node",
      "args": ["/path/to/archway-commerce/packages/mcp/src/cli.ts", "--toolsets", "core"],
      "env": {
        "ARCHWAY_API_URL": "http://127.0.0.1:4318",
        "ARCHWAY_ORG_ID": "00000000-0000-4000-8000-000000000001",
        "ARCHWAY_AGENT_KEY": "cmk_replace_with_your_agent_key"
      }
    }
  }
}
```

Streamable HTTP config (no local repo clone required on the client):

```json
{
  "mcpServers": {
    "archway-commerce": {
      "type": "http",
      "url": "http://127.0.0.1:4715/mcp"
    }
  }
}
```

### Claude Code

Stdio mode:

```sh
claude mcp add archway-commerce \
  --env ARCHWAY_API_URL=http://127.0.0.1:4318 \
  --env ARCHWAY_ORG_ID="00000000-0000-4000-8000-000000000001" \
  --env "ARCHWAY_AGENT_KEY=$ARCHWAY_AGENT_KEY" \
  -- node /path/to/archway-commerce/packages/mcp/src/cli.ts --toolsets core
```

Streamable HTTP mode:

```sh
claude mcp add --transport http archway-commerce http://127.0.0.1:4715/mcp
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
        "ARCHWAY_ORG_ID": "00000000-0000-4000-8000-000000000001",
        "ARCHWAY_AGENT_KEY": "${input:archway-agent-key}"
      }
    }
  }
}
```

### Streamable HTTP and MCP Inspector

Pass `--http` to expose `POST /mcp` (stateless per request) and `GET /health`. The server answers `OPTIONS /mcp` preflights and sends CORS headers to browser origins on its allowed host names, so MCP Inspector can connect directly.

```sh
ARCHWAY_API_URL="http://127.0.0.1:4318" ARCHWAY_ORG_ID="$ARCHWAY_ORG_ID" ARCHWAY_AGENT_KEY="$ARCHWAY_AGENT_KEY" \
  node packages/mcp/src/cli.ts --http --port 4715 --toolsets core
npx @modelcontextprotocol/inspector
```

In Inspector, choose the **Streamable HTTP** transport and the URL `http://127.0.0.1:4715/mcp`. When binding beyond loopback, set `ARCHWAY_MCP_HOST` and `ARCHWAY_MCP_TOKEN`, and terminate TLS in front of the listener.

## Tools and resources

- **Writes.** The server generates one tool per governed action (`cm_price_set` for `cm.price.set`) using the manifest's summary and JSON Schema. Input is validated locally before any request leaves the process. Every write tool requires `idempotencyKey`; see [Retry-safe writes](#retry-safe-writes).
- **Reads.** Each read tool's input schema is the manifest's `query` schema for that route, so the documented filters (for example `status`, `fulfillment_status`, `tag` and `email` on `commerce_orders_list`, or `from`, `to`, `interval` and `format` on the reports) are accepted and anything else is refused locally. Paged reads return `pageInfo.nextCursor`, and each tool's description names the argument that takes it back (`after` on most lists, `cursor` on orders). Built-in reads include `commerce_products_list`, `commerce_products_get`, `commerce_inventory_list`, `commerce_customers_list`, `commerce_orders_list`, `commerce_orders_get`, `commerce_discounts_list`, `commerce_shipping_list`, `commerce_tax_get`, `commerce_menus_list`, `commerce_redirects_list`, `commerce_metaobjects_list`, `commerce_metrics_get`, `commerce_low_stock_list`, `commerce_content_list`, `commerce_webhooks_list`, `commerce_policies_list`, `commerce_events_catalogue`, `commerce_approvals_list`, and `commerce_approval_status`.
- **Resources.** `archway://events/catalogue`, `archway://events/{topic}`, `archway://shop/policies`, `archway://shop/policies/{kind}`, and `archway://governance/actions`.

## Write outcomes and limits

Every write tool returns a JSON envelope with an explicit `outcome` field (see `classifyWriteAnswer` in `packages/mcp/src/tools.ts`). Engine responses also include `receipt` (`requestId` and `link`) whenever a governance request was recorded.

| Outcome | `isError` | Meaning and next action |
| --- | --- | --- |
| `applied` | `false` | The action executed and returned positive completion proof / a verified success payload (`result` contains the engine response). |
| `pending_approval` | `false` | A person must approve the request before anything changes (`status: "pending_approval"`). Poll `commerce_approval_status` with `approval.id` until it settles. |
| `needs_approval` | `false` | The engine returned `status: "needs_approval"` or an explicit `approvalId` requiring approval before execution. Poll `commerce_approval_status` and retain the same `idempotencyKey`. |
| `pending` | `false` | The engine accepted the write (`HTTP 202` or an in-flight/non-terminal payload such as `processing`, `reconciling`, `ownership_bound_pending`, `provider_pending`, `local_settlement_pending`, `checkout_release_pending`, or `resolved: false`), so settlement is not yet complete. Poll status (or `commerce_approval_status` if a receipt ID is present) and reuse the same `idempotencyKey` on any retry. |
| `uncertain` | `true` | The outcome could not be verified safely: `HTTP 5xx`/`408`, an interrupted response stream, empty/malformed JSON, `HTTP 409` conflict codes (`in_progress`, `executed_by_base`, `idempotency_conflict`), contradictory reconciliation wire responses, inconsistent refund legs, or a `2xx` body missing positive completion proof. Repeats `idempotencyKey` (and `receipt` when present): inspect status or retry with the **same** `idempotencyKey` and never mint a new key for the same intent. |
| `refused` | `true` | The engine rejected the call (non-`2xx` client error other than uncertain `408`/`409` conflicts, or an application-level failure such as `ok: false`, `error`/`errors`/`userErrors`, `failed`, `declined`, `denied`, `rejected`, or `provider_failed`). The engine's response body is returned in `error`. |
| `invalid_input` | `true` | Local JSON Schema, UUID, path-parameter, or `idempotencyKey` validation failed (`sent: false`), so no HTTP request left the process. |
| `engine_unreachable` | `true` | The engine did not answer within `ARCHWAY_TIMEOUT_MS`, or the transport connection failed before receiving a response. Repeats `idempotencyKey` so callers can retry safely with the same key. |

### Approval polling outcomes (`commerce_approval_status`)

When polling a pending request with `commerce_approval_status`, `status` reflects the raw governance record (`pending`, `approved`, `rejected`, `executed`, `failed`, `expired`, `outcome_unknown`), while `outcome` normalizes what the agent should act on:

- `pending_approval` when `status` is `pending`
- `applied`, `pending`, `refused`, or `uncertain` when `status` is `executed` (re-classified against positive completion proof and reconciliation wire invariants so partial or pending settlement never falsely reports `applied`)
- `uncertain` when `status` is `outcome_unknown`
- `approved`, `rejected`, `failed`, or `expired` for the remaining approval states

## Standalone vs Archway Estate (Base) governance

`@archway-ai/mcp` connects to the Commerce engine's Admin API the same way regardless of how the engine evaluates governance, while surfacing mode-specific responses clearly:

- **Standalone mode (default, `ARCHWAY_GOVERNANCE=standalone` on the engine).** The Commerce engine evaluates shop policy locally in PostgreSQL. Money-moving tools send `X-Archway-Approval: required` and hold the request for human approval (`outcome: "pending_approval"`) regardless of policy level.
- **Archway Estate / Base governance mode (`ARCHWAY_GOVERNANCE=base` on the engine).** Commerce delegates governance decisions over HTTP to an Archway Base service (see [`docs/RUNBOOK.md`](../../docs/RUNBOOK.md) for engine Base endpoint and key configuration). Non-money writes execute after Base approval and report back to Base; money-moving actions such as refunds are delegated to Base and answer HTTP 409 `executed_by_base` (which `@archway-ai/mcp` reports as `outcome: "uncertain"` with `error.error = "executed_by_base"`, preserving `idempotencyKey` and `receipt` so the agent inspects Base/approval state instead of retrying blindly). If Base is unreachable, the engine returns HTTP 503 `decider_unavailable` with no silent fallback to standalone rules. Configure Base policy to require human approval for money-moving actions, or the engine refuses with HTTP 409 `approval_hold_unavailable`.

## Retry-safe writes

Every write tool is a governed action that moves money or changes shop state: refunds, captures and payments, cancellations, order edits, fulfillments, gift cards, store credit, discounts, products, prices and inventory. Each one requires a caller-supplied `idempotencyKey`, a string of 1 to 200 printable ASCII characters without spaces (the engine's `Idempotency-Key` rule; the `module-event:` prefix is reserved). A call that omits the key, or passes an empty or blank one, is refused as `invalid_input` with `sent: false` before any HTTP request. Read tools take no key.

- Make one key per intent, before the first attempt, for example `refund-order-1042-damaged`. Keep it with the task, not the attempt.
- The server forwards the key verbatim as the `idempotency-key` header and never generates or changes one.
- A timeout or `uncertain` response is ambiguous. The engine may have recorded the action or proposal before the answer was lost. Retry the same call with the same `idempotencyKey`. The engine answers with the first result, the same receipt or pending approval, instead of acting twice.
- A new key is a new intent. Use one only when you mean a second, separate action.

Agent keys obey the shop's governance boundaries:

- An agent cannot approve requests, create or read keys, or bypass governed actions.
- The server never prints `ARCHWAY_AGENT_KEY` to results, logs, or stderr.

## Build, test, and lint

Run checks from the repository root. `build` emits standalone ESM JavaScript and `.d.ts` declarations into `packages/mcp/dist/` (with zero outside-package runtime imports) and marks `dist/cli.js` executable. The full test suite also starts a real engine against a temporary PostgreSQL database and tests both stdio and Streamable HTTP transports.

```sh
pnpm --filter @archway-ai/mcp build
pnpm --filter @archway-ai/mcp typecheck
pnpm --filter @archway-ai/mcp lint
DATABASE_URL="postgres://postgres:dev@127.0.0.1:5432/commerce_dev" pnpm --filter @archway-ai/mcp test
```
