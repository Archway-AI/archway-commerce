# @archway-ai/operator

`@archway-ai/operator` is optional companion tooling in this workspace, licensed under Apache-2.0 and kept workspace-private. You do not need it to run the core Archway Commerce engine, hosted checkout, or merchant admin.

## What it does

`apps/operator` packages a single-shop AI store operator built on `eve` and the Vercel `ai` SDK. It connects to one shop's `@archway-ai/mcp` server over Streamable HTTP (`agent/connections/archway.ts`), pauses every non-read-only tool call for explicit user approval in Eve, and ships six operational skills (`agent/skills/`).

- `daily-briefing` (also scheduled at 08:00 UTC in `agent/schedules/daily-briefing.ts`)
- `pending-approvals`
- `low-stock`
- `change-price`
- `manage-discount`
- `refund-order`

After Eve approval, the MCP server submits the write to the Commerce engine under an agent key, where the shop's own governance policy decides whether to apply, hold for human approval, or refuse the action.

## Run locally

Install workspace dependencies from the repository root with Node 26 and pnpm.

```sh
pnpm install --frozen-lockfile
```

Start a Commerce engine and an `@archway-ai/mcp` HTTP listener first. See [docs/operator.md](../../docs/operator.md) for the full key minting, MCP startup, and session walkthrough, and [packages/mcp/README.md](../../packages/mcp/README.md) for MCP configuration.

In a shell with `ARCHWAY_MCP_URL`, `ARCHWAY_MCP_TOKEN`, and a model provider key (such as `AI_GATEWAY_API_KEY`) configured, start the operator dev server.

```sh
ARCHWAY_MCP_URL=http://127.0.0.1:4740/mcp \
ARCHWAY_MCP_TOKEN=<mcp-token> \
pnpm --filter @archway-ai/operator dev --port 4839
```

Verify the server responds on `GET http://127.0.0.1:4839/eve/v1/health`.

## Build, typecheck, and evals

Run workspace commands from the repository root. The deterministic eval suite (`evals/run.ts`) uses Eve's mock model against the local `commerce_operator_eval` PostgreSQL database on `127.0.0.1:5432` and requires no live model API key. Stop manual servers on ports `4739` and `4740` before running evals.

```sh
pnpm --filter @archway-ai/operator typecheck
pnpm --filter @archway-ai/operator build
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_operator_eval pnpm --filter @archway-ai/operator eval
```
