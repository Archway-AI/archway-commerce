# Archway Commerce

Archway Commerce is an open-source (Apache-2.0) commerce engine, hosted checkout, and merchant admin app with Shopify `2026-10` API compatibility, deterministic Rust/WASM functions, zero-marketplace GitHub-repo apps, and 0% revenue share.

Bring your own storefront (Hydrogen, Astro, Next.js — or start from Archway's free Astro 7 starter themes at [archwayai.com/themes](https://www.archwayai.com/themes)). Commerce does not run a Shopify Liquid theme runtime.

Looking for managed hosting? **Archway Cloud** (managed Commerce + Console + Growth Kit) is in invite-only Early Access at [archwayai.com/cloud](https://www.archwayai.com/cloud).

> **Shopify compatibility at a glance:**
> **Supported:** Storefront GraphQL + Admin GraphQL (`2026-01`–`2026-10` rolling window, canonical `2026-10`) + Customer Account OIDC + `GET /admin/api/:version/shop.json` + Webhooks.
> **Not supported:** No Liquid theme runtime, no legacy REST Admin resources, and no embedded App Bridge iframes.

## Release status

- **Open-source engine & admin (`v0.1.0-beta.x`, `db/0944`):** Public beta under Apache-2.0. Self-hosted Docker Compose and production deployments run on PostgreSQL 18 with forced tenant row-level security (`NOSUPERUSER NOBYPASSRLS` runtime role, `ARCHWAY_REQUIRE_TENANT_RLS=1`; see [database architecture](docs/database.md), [self-hosting](docs/self-hosting.md#deployment-settings), and [migrations](docs/migrations.md)).
- **Order money ledger:** `db/0723` (`cm__order_money_entries`) currently provides the schema and append primitive (`src/money/append.ts`) ahead of Step 2 dual-writer cutover; live orders read and write the established money tables (`cm__orders`, `cm__payment_transactions`, `cm__refunds`, `cm__order_edits`).
- **Payment, tax, fraud & shipping adapters (Phase 1 scope):** Phase 1 focuses on **Stripe, Stripe Tax, PayPal Complete Payments, and Braintree** (verified flows, including governed refunds and persistent PayPal operations). All other BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud) passed contract/fake-server tests and are **gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`** until live vendor sandbox traces are completed. Shipping BYOK preview adapters (ShipEngine, EasyPost, ShipBob, ShipStation) likewise remain BYOK preview until verified with merchant sandbox credentials. See [Adapter verification status](docs/payments-release-runbook.md#adapter-verification-status).

## Key capabilities

- **[Shopify `2026-10` compatibility](docs/shopify-compatibility.md):** Documented subsets of the [Storefront GraphQL API](conformance/COVERAGE.md), [Admin GraphQL API](docs/admin-graphql.md), [webhooks](docs/webhooks.md), OAuth apps, Bulk Operations (`db/0894`), [Shopify data importer](docs/shopify-import.md), and offline CLI tools for [adapting Shopify apps](docs/shopify-adapt.md) and [migrating Liquid themes](docs/shopify-theme-migration.md) (`archway shopify migrate-theme --target nextjs|hydrogen|astro`).
- **Zero-marketplace GitHub-repo apps (`archway.app.v1`):** Install, upgrade (SHA-pinned with capability diffs), and cleanly uninstall apps straight from any GitHub repo or manifest URL — bundling Wasm functions, checkout blocks, custom pixels, webhooks, and metafields ([docs/apps.md](docs/apps.md#github-repo-apps-archwayappv1)).
- **Sandboxed Rust/WASM Functions:** Deterministic WASI preview1 host (`wasmi` with fuel, memory, and wall-clock limits) supporting **all 8 targets across 5 APIs**: line/order discounts (`cart.lines.discounts.generate.run`), shipping discounts (`cart.delivery-options.discounts.generate.run`), cart transforms (`cart.transform.run`), cart & checkout validations (`cart.validations.generate.run`), delivery customizations (`purchase.delivery-customization.run`, `cart.delivery-options.transform.run`), and payment customizations (`purchase.payment-customization.run`, `cart.payment-methods.transform.run`). See [docs/functions.md](docs/functions.md).
- **Back-of-house merchant admin:** Orders, drafts, staged order edits, returns, split shipping, pre-orders & deposits, digital downloads, post-purchase upsells, spreadsheet bulk product editor, multi-currency Markets & translations, sales channels, custom reports, customer segments & privacy erasure, scheduled store backups, and [Archway Shipping](docs/archway-shipping.md). See [merchant parity tracker](docs/parity/merchant-gaps.md).
- **Multi-provider checkout & payments:** Hosted checkout focused in Phase 1 on Stripe, Stripe Connect, Stripe Tax, PayPal Complete Payments, and Braintree, with TAX-02 tax-inclusive pricing and smart multi-MID routing & failover; experimental BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos DDP, Signifyd, NoFraud) are available behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`.
- **Governance & multi-tenant security:** Forced PostgreSQL 18 row-level security, per-shop envelope encryption (`ARCHWAY_SECRETS_KEY`), standalone human-in-the-loop governance (with optional [Base Layer](docs/base-layer-port.md) and Console OIDC SSO).

## Architecture

- **Engine (`app`):** Node.js HTTP server serving Storefront GraphQL, Admin GraphQL, Admin REST, hosted checkout, webhooks, and sandboxed Wasm functions.
- **Merchant Admin (`admin`):** Next.js app talking to the engine's Admin REST API.
- **Database (`db` & `db-init`):** PostgreSQL 18 storing catalog, carts, orders, inventory, governance audit logs, outbox/webhook queues, and encrypted shop settings. `db-init` runs as the owner role to apply migrations, force tenant RLS (`base.archway_org_id()`), provision the least-privilege `commerce_app` (`NOSUPERUSER NOBYPASSRLS`) role, and revoke `PUBLIC` access before `app` boots with `ARCHWAY_REQUIRE_TENANT_RLS=1`.
- **Scheduler (`cron`):** Runs the engine's background jobs (checkout sweep, webhooks, email delivery, bulk operations, scheduled publishing, backups, reconciliation).

## Workspace packages

This repository is a pnpm workspace (`pnpm-workspace.yaml`). Core packages ship with the open-source engine and merchant admin, while companion packages are optional tools you can run locally when needed.

| Path | Package | Scope | Purpose |
| --- | --- | --- | --- |
| [apps/admin](CONTRIBUTING.md#run-the-admin-app) | `@archway-ai/commerce-admin` | Core OSS | Next.js merchant admin app ([Console SSO guide](apps/admin/CONSOLE.md)) |
| [apps/operator](apps/operator/README.md) | `@archway-ai/operator` | Optional companion | Single-shop Eve AI store operator that calls `@archway-ai/mcp` |
| [packages/cli](packages/cli/README.md) | `@archway/commerce-cli` | Core OSS | Offline `archway` CLI for `shopify adapt` and `shopify migrate-theme` (`--target nextjs\|hydrogen\|astro`) |
| [packages/pixel](packages/pixel/README.md) | `@archway-ai/pixel` | Core OSS | Consent-aware storefront customer-events pixel client (`POST /api/collect`) |
| [packages/sdk](packages/sdk/README.md) | `@archway/commerce-sdk` | Core OSS | TypeScript SDK for authoring in-process Commerce modules (`defineModule`, `defineAction`) |
| [packages/mcp](packages/mcp/README.md) | `@archway-ai/mcp` | Optional companion | MCP server exposing governed shop actions and reads over stdio or Streamable HTTP |
| [packages/content-studio](packages/content-studio/README.md) | `@archway-ai/content-studio-publisher` | Optional companion | Server-side HTTP publisher client for pages, articles, and landing-page sections |
| [scripts/verify-hydrogen](scripts/verify-hydrogen/README.md) | `@archway-ai/commerce-verify-hydrogen` | Verification | Playwright suite verifying an unmodified Hydrogen storefront against the engine |

## Quickstart (estimated 5 minutes)

This estimate has not yet been validated with full-stack cold and warm timings. See [database timing and privilege checks](docs/database.md#privilege-catalog-and-startup-timing).

Use a fresh checkout, Docker Engine with BuildKit, Docker Compose v2, OpenSSL, and `curl`. Run these commands from the repository root. The seed script loads the public demo catalog from `mock.shop`. The runtime proof commits a product in each of two temporary shops, checks tenant isolation and removes those shops.

> **Tip (faster start with prebuilt GHCR images):** Once pulling from `ghcr.io/archway-ai/archway-commerce`, you can replace `docker compose` below with `docker compose -f docker-compose.prebuilt.yml` and skip the `build` step. See [self-hosting with prebuilt images](docs/self-hosting.md#run-with-prebuilt-images-ghcr).

1. Generate local demo credentials in a private `.env` file (including separate owner `POSTGRES_PASSWORD` and least-privilege runtime `POSTGRES_APP_PASSWORD`, plus `ARCHWAY_SECRETS_KEY`, `ARCHWAY_WEBHOOK_KEY`, and `ARCHWAY_CUSTOMER_SECRET` so OAuth/GitHub apps, webhooks, Customer Accounts, digital downloads, and store backups work out of the box).

   ```sh
   (
     umask 077
     set -C
     printf 'POSTGRES_PASSWORD=%s\nPOSTGRES_APP_PASSWORD=%s\nARCHWAY_ADMIN_TOKEN=%s\nCRON_SECRET=%s\nADMIN_SESSION_SECRET=%s\nARCHWAY_SECRETS_KEY=%s\nARCHWAY_WEBHOOK_KEY=%s\nARCHWAY_CUSTOMER_SECRET=%s\nARCHWAY_ADMIN_TOKEN_ORG=00000000-0000-4000-8000-000000000001\n' \
       "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -base64 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
   )
   ```

2. Build the images, run the least-privilege database bootstrap (`db-init`), seed the demo shop as the `commerce_app` runtime role, and start all services.

   ```sh
   docker compose build
   docker compose up -d --wait db
   docker compose run --rm --no-deps db-init
   docker compose run --rm --no-deps app node scripts/seed-mockshop.ts
   docker compose up -d --wait
   docker compose exec -T app node scripts/runtime-proof.ts
   ```

3. Mint an interactive owner key for the demo shop (the key is printed once — copy the `cmk_...` line):

   ```sh
   docker compose run --rm --no-deps app node scripts/gov-keys.ts create \
     --org 00000000-0000-4000-8000-000000000001 \
     --kind person --role owner --display "Demo Owner"
   ```

4. Check that the engine is healthy and serves the seeded catalog:

   ```sh
   . ./.env
   api_url="http://127.0.0.1:${COMMERCE_PORT:-4318}"
   curl -fsS "$api_url/health"
   printf '\n'
   printf 'Authorization: Bearer %s\n' "$ARCHWAY_ADMIN_TOKEN" | \
     curl -fsS -H @- "$api_url/admin/v1/orgs/$ARCHWAY_ADMIN_TOKEN_ORG/products?limit=1"
   ```

5. Open the merchant admin at `http://127.0.0.1:3713/sign-in` and sign in with the `cmk_...` owner key from Step 3. (You can also sign in with the read-only `ARCHWAY_ADMIN_TOKEN` from `.env` by choosing **Using a shared admin token? Specify Org ID**, which is useful for read-only inspection.)

Stop the stack with `docker compose down`. The `postgres-data` volume retains your demo data.

## Install your first GitHub-repo app in 60 seconds

With your owner key (`OWNER_KEY=cmk_...`) from Step 3, inspect and install the official public Wasm discount function starter directly from GitHub — no app store required:

```sh
api_url="http://127.0.0.1:${COMMERCE_PORT:-4318}"
org_id="00000000-0000-4000-8000-000000000001"
source_url="https://github.com/Archway-AI/archway-growth-kit/tree/main/examples/app-starters/function"

# 1. Dry-run inspect (resolves commit SHA, validates archway-app.json and artifact SHA-256)
curl -fsS -X POST "$api_url/admin/v1/orgs/$org_id/apps/inspect-source" \
  -H "Authorization: Bearer $OWNER_KEY" \
  -H "Content-Type: application/json" \
  --data "{\"source\":\"$source_url\"}"

# 2. Install pinned to the resolved commit (functions start disabled by default)
curl -fsS -X POST "$api_url/admin/v1/orgs/$org_id/apps/install-source" \
  -H "Authorization: Bearer $OWNER_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: install-starter-function-1" \
  --data "{\"source\":\"$source_url\"}"
```

To scaffold your own `archway.app.v1` app repo (Wasm function, checkout block, pixel, or full Console + Commerce app), use [`@archwayai/app-cli`](https://github.com/Archway-AI/archway-growth-kit/tree/main/packages/app-cli) from [`Archway-AI/archway-growth-kit`](https://github.com/Archway-AI/archway-growth-kit):

```sh
# From a fresh clone of Archway-AI/archway-growth-kit (or `npx @archwayai/app-cli` once published on npm)
pnpm install && pnpm --filter @archwayai/app-cli build
pnpm --filter @archwayai/app-cli exec archway-app init my-archway-app --template function
```

See [docs/apps.md](docs/apps.md#github-repo-apps-archwayappv1) for the full manifest schema, SHA-pinned upgrades, and atomic uninstall behavior.

## Documentation

- [Self-host with Docker Compose](docs/self-hosting.md)
- [Database architecture, RLS & canonical schema snapshot](docs/database.md)
- [Database migrations](docs/migrations.md)
- [Apps, OAuth & GitHub-repo apps (`archway.app.v1`)](docs/apps.md)
- [Custom pixels & storefront event bridge](docs/custom-pixels.md)
- [Sandboxed Wasm Functions](docs/functions.md)
- [Merchant parity tracker](docs/parity/merchant-gaps.md)
- [Connect a Hydrogen storefront](docs/hydrogen.md)
- [Adapt a Shopify app (`archway shopify adapt`)](docs/shopify-adapt.md)
- [Migrate a Shopify Liquid theme (`archway shopify migrate-theme`)](docs/shopify-theme-migration.md)
- [Shopify data importer](docs/shopify-import.md)
- [Admin GraphQL API](docs/admin-graphql.md)
- [Storefront GraphQL coverage](conformance/COVERAGE.md)
- [Webhooks](docs/webhooks.md)
- [Payments release runbook](docs/payments-release-runbook.md)
- [Live-money launch checklist](docs/launch/live-money-checklist.md)
- [Base Layer governance port](docs/base-layer-port.md)
- [Data provenance](docs/data-provenance.md)
- [Contribute and run the admin app](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Report a security issue](SECURITY.md)

## License

Archway Commerce uses the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
