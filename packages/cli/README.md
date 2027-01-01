# @archway/commerce-cli

`@archway/commerce-cli` is the standalone `archway` CLI package in the open-source Archway Commerce release. It packs cleanly with `npm pack` and runs on Node 26+.

## What it does

The `archway` entrypoint (`packages/cli/src/cli.ts`) provides two offline Shopify migration commands, operational commands that talk to a running engine, and an offline MCP client setup command. The Shopify commands never execute untrusted project code or make network requests.

- `archway shopify adapt` scans a Shopify app directory, checks webhooks, OAuth scopes, and Admin GraphQL operations against Archway Commerce, prints a coverage report, and writes `archway.shopify.json`. See [docs/shopify-adapt.md](../../docs/shopify-adapt.md). An Admin GraphQL operation that validates against the SDL is `Schema compatible`. That is a schema check, not a runtime test. Operations whose inputs the engine refuses when it runs them are `Explicitly refused at runtime` (for example `returnProcess` with `exchangeLineItems` or `refundShipping`), and ones that depend on runtime values or governance are `Conditionally supported`. The table footer points to [docs/compatibility-matrix.md](../../docs/compatibility-matrix.md) for runtime behavior.
- `archway shopify migrate-theme` scans a Shopify Liquid theme, writes `theme-migration-plan.json` and `THEME_MIGRATION.md`, and optionally generates a Next.js, Hydrogen, or Astro starter storefront with `--scaffold`. See [docs/shopify-theme-migration.md](../../docs/shopify-theme-migration.md).
- `archway doctor [--api-url <url>] [--admin-url <url>] [--demo] [--json]` checks Node 26+, `.env` database settings (`POSTGRES_PASSWORD` + `POSTGRES_APP_PASSWORD` for Docker Compose or `DATABASE_URL` for host Node), engine `/health`, `/ready`, `/playground` (outside production), and admin `/api/health`. The `engine / image version` check reads the engine version directly from `GET /` (`version` field or `X-Archway-Version` header) independently of shop-scoped `/.well-known/ucp`, failing on stale images, older versions, or API version mismatches and warning only when the engine is newer or omits version metadata. It exits `1` when any check fails.
- `archway app inspect <source> [--api-url <url>] [--org-id <uuid>] [--token <key>] [--json]` inspects an app from a GitHub repository (`owner/repo[@ref]`) or `https://` manifest URL without installing it.
- `archway mcp config [--api-url <url>] [--org-id <uuid>] [--toolsets <csv>] [--client claude-code|cursor|claude-desktop|all] [--mode auto|repo|binary]` prints MCP setup snippets for Claude Code, Cursor, and Claude Desktop with `$ARCHWAY_MCP_KEY` kept as a placeholder.
  - **Repo-checkout mode.** Auto-detected when run inside an `archway-commerce` checkout or selected with `--mode repo`, matching `./scripts/quickstart.sh --mcp`. Generates `node <repo>/packages/mcp/src/cli.ts --toolsets <csv>`. Install host dependencies once with `pnpm install --frozen-lockfile`.
  - **Standalone binary mode.** Used when `@archway/commerce-cli` runs outside a checkout or when `--mode binary` is passed. Generates `archway-commerce-mcp --toolsets <csv>`. `@archway-ai/mcp` is private and installed from a repository checkout (via `./scripts/quickstart.sh --mcp`, `node <repo>/packages/mcp/src/cli.ts`, or linking `archway-commerce-mcp` onto `PATH`) until published to npm. Programmatic callers of `@archway/commerce-cli/mcp-config` can also select `mode: "repo" | "binary" | "auto"` and pass `repoRoot` or `cwd` explicitly.
- `archway payments reconciliation list [--api-url <url>] [--org-id <uuid>] [--token <key>] [--provider <name>] [--state <state>] [--limit <1-200>] [--cursor <token>] [--json]` lists unresolved payment reconciliation operations, counts, worker health, and provider candidates from `GET /admin/v1/orgs/:orgId/payments/reconciliation`.
- `archway payments reconciliation resolve [--api-url <url>] [--org-id <uuid>] [--token <key>] --operation-id <id> --resolution <confirm|refund_or_void|bind_candidate|mark_failed> [--provider-reference-id <id>] --reason <text> [--idempotency-key <key>] [--json]` resolves an operation via `POST /admin/v1/orgs/:orgId/payments/reconciliation/:operationId/resolve` with an `Idempotency-Key` header, validating the response against the shared reconciliation wire contract (`ok`, `operationId`, `resolution`, `state`, `resolutionStatus`, `resolved`, `providerStatus`, `nextDueAt`) and exiting non-zero on malformed or failed payloads.

`archway --help` lists every command, `archway <group> --help` lists commands in a group, `archway <command> --help` prints one command's usage, and `archway --version` prints the version.

## Standalone packaging

`pnpm --filter @archway/commerce-cli build` (and `prepack` during `npm pack`) compiles the TypeScript sources into standalone ESM JavaScript in `dist/` (pointing `bin.archway` to `./dist/cli.js` and `exports` to `./dist/*.js`), bundles the internal scope, webhook-filter, and event-catalogue helpers, and copies the versioned Admin GraphQL SDL into `dist/schemas/admin.graphql`. Running directly from a repository checkout (`node packages/cli/src/cli.ts`) continues to work identically.

Start-up imports only Node built-ins and local chunks inside `dist/`. `--help`, `--version`, `mcp config`, `doctor`, `app inspect`, and `payments reconciliation` run without loading npm dependencies, including when installed under `node_modules/@archway/commerce-cli`.

| Command | Packages loaded lazily |
| --- | --- |
| `archway shopify adapt` | `graphql`, `@babel/parser`, `smol-toml` |
| `archway shopify migrate-theme` | `liquidjs` |

`packages/cli/src/standalone.test.ts` runs `npm pack`, verifies both zero-dependency execution and a genuine offline `npm install` of the packed `.tgz` into an empty temporary project (with zero symlinks or `file:` workspace links back into `packages/cli/src`), and executes the installed `./node_modules/.bin/archway` binary for `--help`, `--version`, `mcp config`, `doctor --json`, `payments reconciliation list|resolve`, `shopify adapt`, and `shopify migrate-theme`.

## Run tests

```sh
pnpm --filter @archway/commerce-cli test
```
