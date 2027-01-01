# Archway Commerce

[![CI](https://github.com/Archway-AI/archway-commerce/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-commerce/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-336791.svg)](docs/database.md)
[![Rust/WASM](https://img.shields.io/badge/Functions-Rust%2FWASM-dea584.svg)](docs/functions.md)

Archway Commerce is an open-source (Apache-2.0) headless commerce engine, hosted checkout, and merchant admin with Shopify `2026-10` GraphQL compatibility, deterministic Rust/WASM functions, GitHub-repo apps, forced PostgreSQL 18 tenant row-level security, and 0% revenue share.

Bring your own Hydrogen, Astro, or Next.js storefront, or start from Archway's free Astro 7 starter themes at [archwayai.com/themes](https://www.archwayai.com/themes). Looking for managed hosting? **Archway Cloud** (managed Commerce, Console, and Growth Kit) is in invite-only Early Access at [archwayai.com/cloud](https://www.archwayai.com/cloud).

| Merchant Admin orders | Merchant Admin products |
| --- | --- |
| [![Merchant Admin order detail](docs/assets/admin-orders.png)](docs/assets/admin-orders.png) | [![Merchant Admin products catalog](docs/assets/admin-products.png)](docs/assets/admin-products.png) |
| **Built-in GraphQL Playground (`2026-10`)** | **Hosted checkout receipt** |
| [![Built-in GraphQL Playground with Schema Explorer](docs/assets/graphql-playground.png)](docs/assets/graphql-playground.png) | [![Hosted checkout confirmation receipt](docs/assets/checkout-receipt.png)](docs/assets/checkout-receipt.png) |

[![Archway Commerce starter themes](docs/assets/storefront-themes.png)](https://www.archwayai.com/themes)

> **Shopify compatibility at a glance**
> Supported: bounded subsets of Storefront GraphQL, Admin GraphQL (`2026-01` to `2026-10` rolling window, canonical `2026-10`), Customer Account OIDC, `GET /admin/api/:version/shop.json`, webhook REST subscriptions, and HMAC-signed webhooks (`X-Shopify-Hmac-Sha256`).
> Not supported: Shopify Liquid theme runtime, Shop Pay network, Retail POS, B2B companies and catalogs, legacy REST Admin resources beyond shop and webhooks, and embedded App Bridge iframes. Read the full [Shopify compatibility matrix](docs/shopify-compatibility.md), [how Archway compares to Shopify, Medusa, Vendure, Saleor, and WooCommerce](docs/comparison.md), and the [public roadmap](ROADMAP.md).

## Drop-in Shopify `2026-10` client example

Unmodified Shopify SDK clients talk directly to a local or self-hosted engine by routing requests to your engine URL ([examples/shopify-sdk-drop-in](examples/shopify-sdk-drop-in/index.ts)):

```ts
import { createAdminApiClient } from "@shopify/admin-api-client";

const client = createAdminApiClient({
  storeDomain: "archway-demo.myshopify.com",
  apiVersion: "2026-10",
  accessToken: process.env.ARCHWAY_OWNER_KEY!,
  customFetchApi: (url, init) => {
    const target = new URL(url.toString());
    return fetch(`http://127.0.0.1:4318${target.pathname}${target.search}`, init);
  },
});

const { data, extensions } = await client.request(
  `query { shop { name currencyCode } products(first: 5) { nodes { id title totalInventory } } }`,
);
```

## Why Archway Commerce

| Capability | What ships in this repository |
| --- | --- |
| Shopify `2026-10` Storefront and Admin GraphQL | Documented [Storefront](conformance/COVERAGE.md) and [Admin](docs/admin-graphql.md) GraphQL APIs across the `2026-01` to `2026-10` window, Customer Account OIDC, HMAC webhooks, and Bulk Operations. |
| 0% revenue share | Zero platform take rates or GMV fees on Stripe, PayPal Complete Payments, Braintree, or any payment provider you connect. |
| Forced PostgreSQL 18 tenant RLS | Least-privilege `NOSUPERUSER NOBYPASSRLS` runtime login (`commerce_app`), forced `base.archway_org_id()` policies on tenant tables, per-shop envelope encryption, and `scripts/runtime-proof.ts` run on every quickstart. |
| Sandboxed Rust/WASM pricing and functions | Deterministic integer minor-unit pricing and split refunds in Rust (`crates/pricing`), plus a `wasmi` WASI preview1 host running [all 8 Shopify Functions targets](docs/functions.md) under fuel, memory, and 500 ms wall-clock limits. |
| Zero-marketplace GitHub-repo apps | Install SHA-pinned [`archway.app.v1`](docs/apps.md#github-repo-apps-archwayappv1) apps directly from any GitHub repo with upgrade capability diffs and atomic uninstall. |
| Governed agentic commerce | Built-in `@archway-ai/mcp` server (`--toolsets core` stays under 45 tools for Cursor and Claude Code), UCP over MCP, ACP over REST, and human-in-the-loop approvals. |

## Measured benchmarks

Full conditions and reproduction commands live in [docs/architecture.md](docs/architecture.md#measured-benchmarks).

| Metric | Measured result | Conditions |
| --- | --- | --- |
| `./scripts/quickstart.sh --prebuilt` (warm `postgres:18`) | `37.5 s` (`n=1`) | Apple Silicon, `v0.1.0-beta.6`, cold `linux/arm64` GHCR app and admin pull with **warm local `postgres:18`**, empty volume through migrations, RLS, `mock.shop` seed, `runtime-proof.ts`, and owner key mint. Cold all-image pulls and from-source builds take longer; see the [startup timing breakdown](docs/architecture.md#startup-timing-breakdown). |
| Live full-loop tour (`node examples/tour.ts`) | `0.73 s` (`n=1`) | Discovery, `/ready`, Storefront catalog, cart with `WELCOME10` and `DEMO-GIFT-CARD-2026`, `$0` hosted checkout (HTTP 303 redirect to `/orders/thanks`), Admin GraphQL order read |
| Alpine container sizes | Engine `347 MB` (`81.7 MB` pull), Admin `308 MB` (`74.7 MB` pull) | Multi-stage `node:26-alpine` runtime images (`Dockerfile`, `apps/admin/Dockerfile`) |
| Engine container cold module import | Median `992.5 ms` (`882.0` to `1,178.9 ms`, `n=5`) | Apple Silicon, Docker Desktop; lazy Admin GraphQL schema and lazy Wasm compilation |
| Admin GraphQL SQL batching (`first: 50`) | `15` queries (`products`), `21` (`orders`), `5` (`customers`) | PostgreSQL 18.7; identical counts at `first: 20` and `first: 50` (`query-batching.test.ts`) |

## Quickstart

Requires Docker Engine with BuildKit, Docker Compose v2, OpenSSL, and `curl`. Run from the repository root:

```sh
# Boot from prebuilt GHCR images without a local build (37.5 s on Apple Silicon with warm postgres:18; see docs/architecture.md#startup-timing-breakdown)
./scripts/quickstart.sh --prebuilt

# Or build locally and boot the stack
./scripts/quickstart.sh

# Add --mcp to print ready-to-paste configs for Claude Code, Cursor, and Claude Desktop
./scripts/quickstart.sh --prebuilt --mcp
```

Then run the zero-dependency 5-second end-to-end tour (no `pnpm install` and no Stripe keys required). It queries Storefront GraphQL, creates a cart, applies `WELCOME10` and the seeded `DEMO-GIFT-CARD-2026` card, places a real `$0` order through hosted checkout, verifies `/orders/thanks`, reads the order back via Admin GraphQL, and prints the direct Merchant Admin order link:

```sh
export ARCHWAY_OWNER_KEY=<cmk_... printed by quickstart>
node examples/tour.ts
```

`scripts/quickstart.sh` creates a private `.env` (mode `600`) with random local secrets when one does not exist, without overwriting an existing `.env`. It starts `db-init` once to bootstrap PostgreSQL 18 migrations, forced tenant RLS, and the `commerce_app` role before `app`, `admin`, and `cron` boot, seeds `mock.shop`, runs `scripts/runtime-proof.ts`, mints a demo owner `cmk_...` key, checks `/health` and `/ready`, and prints the discovery, GraphQL Playground, and Merchant Admin URLs. Stop the stack with `docker compose down` (or `docker compose -f docker-compose.prebuilt.yml down` for `--prebuilt`).

Ready to deploy beyond localhost? See the single-VPS automatic-HTTPS Caddy stack in [deploy/vps](deploy/vps/README.md), the Render Blueprint in [deploy/render](deploy/render/README.md), or the [self-hosting guide](docs/self-hosting.md).

<details>
<summary>Manual step-by-step setup</summary>

1. Generate local demo credentials in a private `.env` file (skip if `.env` already exists):

   ```sh
   (
     umask 077
     set -C
     printf 'POSTGRES_PASSWORD=%s\nPOSTGRES_APP_PASSWORD=%s\nARCHWAY_ADMIN_TOKEN=%s\nCRON_SECRET=%s\nADMIN_SESSION_SECRET=%s\nARCHWAY_SECRETS_KEY=%s\nARCHWAY_WEBHOOK_KEY=%s\nARCHWAY_CUSTOMER_SECRET=%s\nARCHWAY_ADMIN_TOKEN_ORG=00000000-0000-4000-8000-000000000001\n' \
       "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -base64 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
   )
   ```

2. Build the images (or run `docker compose -f docker-compose.prebuilt.yml pull` for prebuilt GHCR images), start the stack so `db-init` runs once, seed the demo shop, and run the tenant isolation proof:

   ```sh
   docker compose build app admin
   docker compose up -d --wait
   docker compose exec -T app node scripts/seed-mockshop.ts
   docker compose exec -T app node scripts/runtime-proof.ts
   ```

3. Mint an interactive owner key for the demo shop. Copy the printed `cmk_...` value, which is shown once, and export it as `ARCHWAY_OWNER_KEY`:

   ```sh
   docker compose exec -T app node scripts/gov-keys.ts create \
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

5. Open `http://127.0.0.1:3713/sign-in` and sign in with the `cmk_...` owner key from Step 3. You can also sign in with the read-only `ARCHWAY_ADMIN_TOKEN` from `.env` by choosing **Using a shared admin token? Specify Org ID**.

</details>

## Your first 10 minutes

| Try | Command or URL |
| --- | --- |
| Run the full zero-key tour | `ARCHWAY_OWNER_KEY=<cmk_...> node examples/tour.ts` |
| Discover every endpoint | Open `http://127.0.0.1:4318/` (`GET /` returns JSON to `curl`, HTML to a browser) |
| Query in the browser | Open `http://127.0.0.1:4318/playground` for Storefront and Admin GraphQL with Schema Explorer |
| Check the install | `pnpm install --frozen-lockfile && pnpm doctor --demo` |
| Run Shopify's official SDK | `ARCHWAY_OWNER_KEY=<cmk_...> node examples/shopify-sdk-drop-in/index.ts` |
| Write through Admin GraphQL | `ARCHWAY_OWNER_KEY=<cmk_...> node examples/admin-graphql/products-orders.ts` |
| Give an agent the shop | `./scripts/quickstart.sh --mcp` (or `pnpm archway mcp config`) |

The [examples](examples/README.md) directory includes runnable Node 26 starters for the full tour, Storefront GraphQL, Admin GraphQL, Shopify's unmodified `@shopify/admin-api-client`, a signed webhook receiver, MCP client configs, and a loyalty module.

## Release status

- **Public beta (`v0.1.0-beta.x`, `db/0945`):** Apache-2.0 engine and merchant admin running on PostgreSQL 18 with forced tenant row-level security (`ARCHWAY_REQUIRE_TENANT_RLS=1`).
- **Verified payment and tax adapters.** Phase 1 verifies Stripe, Stripe Tax, PayPal Complete Payments, and Braintree (including governed refunds and persistent PayPal operations). Other BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud) passed contract and fake-server tests and stay gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1` until live vendor sandbox traces finish. Shipping BYOK adapters (ShipEngine, EasyPost, ShipBob, ShipStation) remain BYOK preview. See [adapter verification status](docs/payments-release-runbook.md#adapter-verification-status).
- **Order money ledger:** `db/0723` (`cm__order_money_entries`) provides the schema and append writer (`src/money/append.ts`) ahead of dual-write cutover; live orders read and write the established money tables (`cm__orders`, `cm__payment_transactions`, `cm__refunds`, `cm__order_edits`). See [ROADMAP.md](ROADMAP.md) for Phase 1 GA hardening and Phase 2 (B2B, POS, automation).

## Architecture

```mermaid
flowchart LR
  Storefront["Storefront (Hydrogen, Astro, Next.js)"] -->|Storefront GraphQL| Engine["Engine (app :4318) + Rust/WASM Functions"]
  Admin["Merchant Admin (admin :3713)"] -->|Admin REST| Engine
  Cron["Scheduler (cron)"] -->|Scheduled jobs| Engine
  Engine -->|Forced tenant RLS| DB[("PostgreSQL 18 (db)")]
  Init["Bootstrap (db-init)"] -->|Migrations and RLS setup| DB
```

- **Engine (`app`):** Node.js 26 HTTP server serving Storefront GraphQL, Admin GraphQL, Admin REST, hosted checkout, webhooks, and sandboxed Rust/WASM functions.
- **Merchant Admin (`admin`):** Next.js app talking to the engine's Admin REST API.
- **Database (`db` and `db-init`):** PostgreSQL 18 storing catalog, carts, orders, inventory, governance audit logs, outbox/webhook queues, and encrypted shop settings. `db-init` applies migrations, forces tenant RLS, provisions `commerce_app` (`NOSUPERUSER NOBYPASSRLS`), and revokes `PUBLIC` access before `app` boots.
- **Scheduler (`cron`):** Runs background jobs (checkout sweep, webhooks, email delivery, bulk operations, scheduled publishing, backups, reconciliation).

Read the full internals and benchmark suite in [docs/architecture.md](docs/architecture.md).

## Workspace packages

| Path | Package | Scope | Purpose |
| --- | --- | --- | --- |
| [apps/admin](CONTRIBUTING.md#run-the-admin-app) | `@archway-ai/commerce-admin` | Core OSS | Next.js merchant admin app ([Console SSO guide](apps/admin/CONSOLE.md)) |
| [apps/operator](apps/operator/README.md) | `@archway-ai/operator` | Optional companion | Single-shop Eve AI store operator calling `@archway-ai/mcp` |
| [packages/cli](packages/cli/README.md) | `@archway/commerce-cli` | Core OSS | `archway` CLI (`doctor`, `app inspect`, `mcp config`, offline `shopify adapt` and `shopify migrate-theme --target nextjs\|hydrogen\|astro`) |
| [packages/pixel](packages/pixel/README.md) | `@archway-ai/pixel` | Core OSS | Consent-aware storefront customer-events pixel client (`POST /api/collect`) |
| [packages/sdk](packages/sdk/README.md) | `@archway/commerce-sdk` | Core OSS | TypeScript SDK for authoring in-process Commerce modules (`defineModule`, `defineAction`) |
| [packages/mcp](packages/mcp/README.md) | `@archway-ai/mcp` | Optional companion | Governed MCP server over stdio or Streamable HTTP (`--toolsets core` trims about 360 tools below 45) |
| [packages/content-studio](packages/content-studio/README.md) | `@archway-ai/content-studio-publisher` | Optional companion | Server-side HTTP publisher client for pages, articles, and landing-page sections |
| [scripts/verify-hydrogen](scripts/verify-hydrogen/README.md) | `@archway-ai/commerce-verify-hydrogen` | Verification | Playwright suite verifying an unmodified Hydrogen storefront against the engine |

## Install your first GitHub-repo app in 60 seconds

With `ARCHWAY_OWNER_KEY` exported from `./scripts/quickstart.sh`, inspect and install the public Wasm discount function starter directly from GitHub with no app store required:

```sh
api_url="http://127.0.0.1:${COMMERCE_PORT:-4318}"
org_id="00000000-0000-4000-8000-000000000001"
source_url="https://github.com/Archway-AI/archway-growth-kit/tree/main/examples/app-starters/function"

# 1. Dry-run inspect (resolves commit SHA, validates archway-app.json and artifact SHA-256)
curl -fsS -X POST "$api_url/admin/v1/orgs/$org_id/apps/inspect-source" \
  -H "Authorization: Bearer $ARCHWAY_OWNER_KEY" \
  -H "Content-Type: application/json" \
  --data "{\"source\":\"$source_url\"}"

# 2. Install pinned to the resolved commit (functions start disabled by default)
curl -fsS -X POST "$api_url/admin/v1/orgs/$org_id/apps/install-source" \
  -H "Authorization: Bearer $ARCHWAY_OWNER_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: install-starter-function-1" \
  --data "{\"source\":\"$source_url\"}"
```

`pnpm archway app inspect "$source_url" --api-url "$api_url" --org-id "$org_id"` runs the same dry run from the CLI and prints the pinned commit, outbound hosts, resources, and blockers.

To scaffold your own `archway.app.v1` app repo (Wasm function, checkout block, pixel, or full Console and Commerce app), run [`@archwayai/app-cli`](https://www.npmjs.com/package/@archwayai/app-cli) directly from npm ([source](https://github.com/Archway-AI/archway-growth-kit/tree/main/packages/app-cli)):

```sh
npx @archwayai/app-cli init my-archway-app --template function
```

See [docs/apps.md](docs/apps.md#github-repo-apps-archwayappv1) for the manifest schema, SHA-pinned upgrades, and atomic uninstall behavior.

## Documentation

- [Shopify compatibility matrix](docs/shopify-compatibility.md)
- [How Archway compares to Shopify, Medusa, Vendure, Saleor, and WooCommerce](docs/comparison.md)
- [Architecture and measured benchmarks](docs/architecture.md)
- [Public roadmap](ROADMAP.md)
- [Runnable examples](examples/README.md)
- [Self-host with Docker Compose](docs/self-hosting.md), [single VPS with Caddy auto-HTTPS](deploy/vps/README.md), and [Render Blueprint](deploy/render/README.md)
- [Database architecture, RLS, and canonical schema snapshot](docs/database.md)
- [Database migrations](docs/migrations.md)
- [Apps, OAuth, and GitHub-repo apps (`archway.app.v1`)](docs/apps.md)
- [Custom pixels and storefront event bridge](docs/custom-pixels.md)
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
- [MCP server and toolsets](packages/mcp/README.md)
- [Run the AI store operator](docs/operator.md)
- [Contribute and run the admin app](CONTRIBUTING.md)
- [Get help](SUPPORT.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Changelog](CHANGELOG.md)
- [Report a security issue](SECURITY.md)

## Get help

Ask setup and integration questions in [GitHub Discussions](https://github.com/Archway-AI/archway-commerce/discussions) and file reproducible bugs as issues. [SUPPORT.md](SUPPORT.md) lists the right channel for each kind of request, including the Shopify compatibility form.

## License

Archway Commerce uses the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
