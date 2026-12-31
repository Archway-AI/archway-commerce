# @archway/commerce-cli

`@archway/commerce-cli` is the `archway` command in the core open-source Archway Commerce release. It stays workspace-private in this monorepo and runs from the repository root with Node 26.

## What it does

The `archway` entrypoint (`packages/cli/src/cli.ts`) provides two offline Shopify migration commands and two commands that talk to a running install. The Shopify commands never execute untrusted project code or make network requests.

- `archway shopify adapt` scans a Shopify app directory, checks webhooks, OAuth scopes, and Admin GraphQL operations against Archway Commerce, prints a coverage report, and writes `archway.shopify.json`. See [docs/shopify-adapt.md](../../docs/shopify-adapt.md).
- `archway shopify migrate-theme` scans a Shopify Liquid theme, writes `theme-migration-plan.json` and `THEME_MIGRATION.md`, and optionally generates a Next.js, Hydrogen, or Astro starter storefront with `--scaffold`. See [docs/shopify-theme-migration.md](../../docs/shopify-theme-migration.md).
- `archway doctor [--api-url <url>] [--admin-url <url>] [--json]` checks that Node is version 26 or later and that `.env` sets `DATABASE_URL`. It warns when recommended names are unset. It probes the engine's `/health` and `/ready` and the admin app's `/api/health`. With `ARCHWAY_STOREFRONT_TOKEN` set, it also queries the Storefront API for `{ shop { name } }`. It prints variable names only, never their values. The URLs default to `ARCHWAY_API_URL` (or `http://127.0.0.1:4318`) and `ADMIN_BASE_URL` (or `http://127.0.0.1:3713`). It exits `1` when a check fails.
- `archway app inspect <source> --api-url <url> --org-id <uuid> [--token <key>] [--json]` asks the engine what installing an app from a GitHub repository (`owner/repo[@ref]`) or an `https://` manifest URL would do. It prints the pinned commit, whether the app is installable, its outbound hosts, resources, blockers and warnings. Nothing is installed. The owner key comes from `--token`, `ARCHWAY_ADMIN_KEY` or `ARCHWAY_OWNER_KEY`.

`archway --help` lists every command, `archway shopify --help` lists the Shopify commands, `archway <command> --help` prints one command's usage, and `archway --version` prints the version. An unknown command exits `1` and prints the usage for the group it was given.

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

pnpm archway doctor

ARCHWAY_OWNER_KEY=<cmk_...> pnpm archway app inspect northwind/vip-app@v1.0.0 \
  --api-url http://127.0.0.1:4318 \
  --org-id 00000000-0000-4000-8000-000000000001
```

## Run tests

Run the CLI unit and fixture suites from the repository root.

```sh
node --test packages/cli/src/cli.test.ts \
  packages/cli/src/coverage.test.ts \
  packages/cli/src/theme/mapper.test.ts \
  scripts/shopify-adapt.test.ts \
  scripts/shopify-adapt-scan.test.ts \
  scripts/shopify-migrate-theme.test.ts
```
