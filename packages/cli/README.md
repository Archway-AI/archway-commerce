# @archway/commerce-cli

`@archway/commerce-cli` is the offline migration CLI in the core open-source Archway Commerce release. It stays workspace-private in this monorepo and runs from the repository root with Node 26.

## What it does

The `archway` entrypoint (`packages/cli/src/cli.ts`) provides two offline Shopify migration commands. Neither command executes untrusted project code or makes network requests.

- `archway shopify adapt` scans a Shopify app directory, checks webhooks, OAuth scopes, and Admin GraphQL operations against Archway Commerce, prints a coverage report, and writes `archway.shopify.json`. See [docs/shopify-adapt.md](../../docs/shopify-adapt.md).
- `archway shopify migrate-theme` scans a Shopify Liquid theme, writes `theme-migration-plan.json` and `THEME_MIGRATION.md`, and optionally generates a Next.js, Hydrogen, or Astro starter storefront with `--scaffold`. See [docs/shopify-theme-migration.md](../../docs/shopify-theme-migration.md).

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
```

## Run tests

Run the CLI unit and fixture suites from the repository root.

```sh
node --test packages/cli/src/coverage.test.ts \
  packages/cli/src/theme/mapper.test.ts \
  scripts/shopify-adapt.test.ts \
  scripts/shopify-adapt-scan.test.ts \
  scripts/shopify-migrate-theme.test.ts
```
