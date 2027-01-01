# @archway/commerce-cli

`@archway/commerce-cli` is the `archway` command in the core open-source Archway Commerce release. It stays workspace-private in this monorepo and runs from the repository root with Node 26.

## What it does

The `archway` entrypoint (`packages/cli/src/cli.ts`) provides two offline Shopify migration commands, two commands that talk to a running install, and an offline MCP client setup command. The Shopify commands never execute untrusted project code or make network requests.

- `archway shopify adapt` scans a Shopify app directory, checks webhooks, OAuth scopes, and Admin GraphQL operations against Archway Commerce, prints a coverage report, and writes `archway.shopify.json`. See [docs/shopify-adapt.md](../../docs/shopify-adapt.md). An Admin GraphQL operation that validates against the SDL is `Schema compatible`: that is a schema check, not a runtime test. Operations whose inputs the engine refuses when it runs them are `Explicitly refused at runtime` (for example `returnProcess` with `exchangeLineItems` or `refundShipping`), and ones that depend on runtime values or governance are `Conditionally supported`. The table footer points to [docs/shopify-compatibility.md](../../docs/shopify-compatibility.md) for runtime behavior.
- `archway shopify migrate-theme` scans a Shopify Liquid theme, writes `theme-migration-plan.json` and `THEME_MIGRATION.md`, and optionally generates a Next.js, Hydrogen, or Astro starter storefront with `--scaffold`. See [docs/shopify-theme-migration.md](../../docs/shopify-theme-migration.md).
- `archway doctor [--api-url <url>] [--admin-url <url>] [--demo] [--json]` checks that Node is version 26 or later and that `.env` lets the engine reach its database: `POSTGRES_PASSWORD` and `POSTGRES_APP_PASSWORD` for Docker Compose (what `./scripts/quickstart.sh` writes) or `DATABASE_URL` for Node on the host. It names the mode it found and warns when recommended names are unset. It probes the engine's `/health`, `/ready` and, outside production, `/playground`, and the admin app's `/api/health`. The `engine / image version` check also reads the engine's discovery document (`/`) and `/.well-known/ucp`. It fails when the engine answers `/health` but not `/ready` or `/playground`, serves another API version, or reports (in its discovery document or an `x-archway-version` header) a release older than the repository's `package.json`. These are the signs of a stale prebuilt Docker image, and the check prints the fix: `docker compose -f docker-compose.prebuilt.yml pull && docker compose -f docker-compose.prebuilt.yml up -d`. A missing `/.well-known/ucp` alone, or a newer engine, is a warning. `--demo` queries the seeded demo shop's Storefront API for `{ shop { name } }` with the public demo token; otherwise `ARCHWAY_STOREFRONT_TOKEN` does the same. It prints variable names only, never their values. The engine URL defaults to `ARCHWAY_API_URL`, then `http://127.0.0.1:` with `COMMERCE_PORT` (default `4318`); the admin URL to `ADMIN_BASE_URL`, then `ADMIN_PORT` (default `3713`). Ports come from the shell, then `.env`. It exits `1` when a check fails.
- `archway app inspect <source> [--api-url <url>] [--org-id <uuid>] [--token <key>] [--json]` asks the engine what installing an app from a GitHub repository (`owner/repo[@ref]`) or an `https://` manifest URL would do. It prints the pinned commit, whether the app is installable, its outbound hosts, resources, blockers and warnings. Nothing is installed. `--api-url` defaults to `ARCHWAY_API_URL` or `http://127.0.0.1:4318`, and `--org-id` to `ARCHWAY_ORG_ID`, `ARCHWAY_ADMIN_TOKEN_ORG` or the demo shop. The owner key comes from `--token`, `ARCHWAY_OWNER_KEY`, `ARCHWAY_ADMIN_KEY` or `ARCHWAY_ADMIN_TOKEN`.
- `archway mcp config [--api-url <url>] [--org-id <uuid>] [--toolsets <csv>] [--client claude-code|cursor|claude-desktop|all]` prints a `claude mcp add` command and Cursor and Claude Desktop JSON that start this checkout's MCP server (`packages/mcp/src/cli.ts`, `--toolsets core` by default). The agent key stays the placeholder `$ARCHWAY_MCP_KEY`. It makes no network calls.

`archway --help` lists every command, `archway shopify --help` lists the Shopify commands, `archway <command> --help` prints one command's usage, and `archway --version` prints the version. An unknown command exits `1` and prints the usage for the group it was given.

## Standalone use

Start-up loads only Node built-ins and the CLI's own files. `--help`, `--version`, `mcp config`, `doctor`, `app inspect` and every `<command> --help` run without any npm package installed. The two Shopify commands load their parsers when they run:

| Command | Packages it loads |
| --- | --- |
| `archway shopify adapt` | `graphql`, `@babel/parser`, `smol-toml` |
| `archway shopify migrate-theme` | `liquidjs` |

If one is missing, the command exits `1` with the package name, for example `archway shopify adapt requires the graphql package. Run pnpm install or install graphql.` The repository's root `package.json` pins these packages, so `pnpm install --frozen-lockfile` provides them. The CLI still reads a few shared modules from the checkout (`src/http/api-version.ts`, `packages/mcp/src/config.ts`, and, for `shopify adapt`, the scope registry and event catalogue), so run it from a clone of the repository. `packages/cli/src/standalone.test.ts` copies exactly the files loaded at start-up into an empty temporary directory and runs the commands there.

## Run locally

Install workspace dependencies from the repository root with Node 26 and pnpm.

```sh
pnpm install --frozen-lockfile
```

Run either command through the root `archway` script or directly with `node`.

```sh
pnpm archway --help

pnpm archway shopify adapt /path/to/shopify-app \
  --api-base-url http://127.0.0.1:4318 \
  --org-id 00000000-0000-4000-8000-000000000001

pnpm archway shopify migrate-theme /path/to/theme \
  --target astro \
  --out ./theme-plan \
  --scaffold ./storefront \
  --api-base-url http://127.0.0.1:4318 \
  --org-id 00000000-0000-4000-8000-000000000001

pnpm archway doctor --demo

ARCHWAY_OWNER_KEY=<cmk_...> pnpm archway app inspect northwind/vip-app@v1.0.0

pnpm archway mcp config --client claude-code
```

## Run tests

Run the CLI unit and fixture suites from the repository root.

```sh
node --test "packages/cli/src/**/*.test.ts" \
  scripts/shopify-adapt.test.ts \
  scripts/shopify-adapt-scan.test.ts \
  scripts/shopify-migrate-theme.test.ts
```
