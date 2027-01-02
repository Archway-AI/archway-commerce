# Archway Commerce

[![CI](https://github.com/Archway-AI/archway-commerce/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-commerce/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-336791.svg)](docs/database.md)
[![Rust/WASM](https://img.shields.io/badge/Functions-Rust%2FWASM-dea584.svg)](docs/functions.md)
[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/Archway-AI/archway-commerce?quickstart=1)

Archway Commerce is a self-hostable, Apache-2.0 headless commerce engine. It includes hosted checkout, Merchant Admin, Rust and Wasm pricing in integer minor units, PostgreSQL 18 forced tenant row-level security, and governed MCP tools.

**Shopify compatibility is partial.** Storefront and Admin GraphQL implement a subset of `2026-10`. The engine accepts `2026-01`, `2026-04`, and `2026-07` as aliases for that same behavior. It also supports Customer Account OIDC, HMAC webhooks, and legacy REST for shop reads and webhook subscriptions.

Liquid themes, most legacy REST resources, and embedded App Bridge iframes are outside scope. B2B, POS, and Flow-style automation are [Phase 2 plans](ROADMAP.md). Check the [workflow limits](docs/shopify-compatibility.md) or [compare engines](docs/comparison.md).

Bring your own Hydrogen, Astro, or Next.js storefront, or start from Archway's free Astro 7 starter themes at [archwayai.com/themes](https://www.archwayai.com/themes). Managed hosting (**Archway Cloud**) is in invite-only Early Access at [archwayai.com/cloud](https://www.archwayai.com/cloud).

## Quickstart

Requires Docker Engine >= 25.0 with BuildKit, Docker Compose >= v2.20.2 (for healthcheck `start_interval`), OpenSSL, and `curl` (no local Node install required for `--prebuilt --tour`). Or open the repository in [GitHub Codespaces](https://codespaces.new/Archway-AI/archway-commerce?quickstart=1) (pre-configured with Node 26 and forwarded ports 4318, 3713, and 4321) and run the printed `./scripts/quickstart.sh --prebuilt --tour` command on attach.

1. Clone the repository, boot the prebuilt GHCR stack (`19.9 s` measured on Apple Silicon with warm `postgres:18`; see the [startup timing breakdown](docs/architecture.md#startup-timing-breakdown)), and run the live Order `#1001` checkout-to-refund tour automatically.

```sh
git clone https://github.com/Archway-AI/archway-commerce.git
cd archway-commerce
./scripts/quickstart.sh --prebuilt --tour
```

`--prebuilt --tour` pulls the published GHCR images, bootstraps PostgreSQL 18 with forced tenant RLS, seeds `mock.shop`, proves tenant isolation, mints a one-time demo owner key, and runs [`examples/tour.ts --strict --refund`](examples/tour.ts) in memory (without writing the key to disk or process arguments) to verify Order `#1001` from `$0` hosted checkout (`PAID`) through full refund (`REFUNDED`) and gift-card restoration.

Add `--storefront` to boot the live Demo Storefront with GraphQL Wire inspector on `http://127.0.0.1:4321`, add `--mcp` to also mint a 30-day agent key and print ready-to-paste MCP configs for Claude Code, Cursor, and Claude Desktop, omit `--tour` to boot without running the tour, or omit `--prebuilt` to build locally.

```sh
# Boot + live Order #1001 checkout-to-refund tour + live Demo Storefront (:4321)
./scripts/quickstart.sh --prebuilt --tour --storefront

# Boot + live Order #1001 checkout-to-refund tour + ready-to-paste MCP configs
./scripts/quickstart.sh --prebuilt --tour --mcp

# Boot prebuilt images without running the tour
./scripts/quickstart.sh --prebuilt

# Build locally from source and boot the stack
./scripts/quickstart.sh
```

2. To run the strict order and refund tour manually with zero Stripe keys (Node 22.18+, Node 24 LTS, or Node 26; or inside the running `app` container without host Node), export the owner key printed by quickstart.

```sh
export ARCHWAY_OWNER_KEY='cmk_...' # Replace with the key printed by quickstart
node examples/tour.ts --strict --refund
```

Without Node >= 22.18 on the host, run the same tour inside the running `app` container.

```sh
docker compose -f docker-compose.prebuilt.yml exec -T \
  -e ARCHWAY_OWNER_KEY="$ARCHWAY_OWNER_KEY" \
  app node examples/tour.ts --strict --refund
```

3. Optionally start the browsable demo storefront on `http://127.0.0.1:4321` to browse the seeded catalog, inspect live Storefront GraphQL wire traffic, and complete checkout in a browser.

```sh
# One command with Docker Compose (no host Node required)
./scripts/quickstart.sh --prebuilt --storefront

# Or directly on the host with Node 26
node examples/demo-storefront/server.ts
```

`scripts/quickstart.sh` writes a private `.env` (mode `600`) with random local secrets when one does not exist, without overwriting an existing `.env`. It runs `db-init` once to apply PostgreSQL 18 migrations, enforce tenant RLS, and provision `commerce_app`, then seeds `mock.shop`, runs `scripts/runtime-proof.ts`, mints a demo owner key, verifies `/health` and `/ready` (plus `:4321/health` and `:4321/` when `--storefront` is passed), and prints the discovery, GraphQL Playground, Demo Storefront, and Merchant Admin URLs. Stop the stack with `docker compose -f docker-compose.prebuilt.yml down` (add `-f examples/demo-storefront/docker-compose.storefront.yml` when started with `--storefront`, or use `docker compose down` for local builds).

Ready to deploy beyond localhost? See the single-VPS automatic-HTTPS Caddy stack in [deploy/vps/README.md](deploy/vps/README.md), the Render Blueprint in [deploy/render/README.md](deploy/render/README.md), or the [self-hosting guide](docs/self-hosting.md).

<details>
<summary>Manual step-by-step setup</summary>

1. Generate local demo credentials in a private `.env` file (skip if `.env` already exists).

   ```sh
   (
     umask 077
     set -C
     printf 'POSTGRES_PASSWORD=%s\nPOSTGRES_APP_PASSWORD=%s\nARCHWAY_ADMIN_TOKEN=%s\nCRON_SECRET=%s\nADMIN_SESSION_SECRET=%s\nARCHWAY_SECRETS_KEY=%s\nARCHWAY_WEBHOOK_KEY=%s\nARCHWAY_CUSTOMER_SECRET=%s\nARCHWAY_ADMIN_TOKEN_ORG=00000000-0000-4000-8000-000000000001\n' \
       "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -base64 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
   )
   ```

2. Build the images (or run `docker compose -f docker-compose.prebuilt.yml pull` for prebuilt GHCR images), start the stack so `db-init` runs once, seed the demo shop, and run the tenant isolation proof.

   ```sh
   docker compose build app admin
   docker compose up -d --wait
   docker compose exec -T app node scripts/seed-mockshop.ts
   docker compose exec -T app node scripts/runtime-proof.ts
   ```

3. Mint an interactive owner key for the demo shop. Copy the printed `cmk_...` value, which is shown once, and export it as `ARCHWAY_OWNER_KEY`.

   ```sh
   docker compose exec -T app node scripts/gov-keys.ts create \
     --org 00000000-0000-4000-8000-000000000001 \
     --kind person --role owner --display "Demo Owner"
   ```

4. Check that the engine is healthy and serves the seeded catalog.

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

## Product screenshots

[![Order #1001 checkout-to-refund demo](docs/assets/checkout-to-refund-demo.gif)](docs/assets/checkout-to-refund-demo.gif)

*Live walkthrough captured on `v0.1.0-beta.12`: Order `#1001` hosted checkout (`PAID`) through Merchant Admin full refund (`REFUNDED`) and gift card balance restoration (`CA$100 -> CA$72.50 -> CA$100`).*

| Merchant Admin orders | Merchant Admin products |
| --- | --- |
| [![Merchant Admin order detail](docs/assets/admin-orders.png)](docs/assets/admin-orders.png) | [![Merchant Admin products catalog](docs/assets/admin-products.png)](docs/assets/admin-products.png) |
| **Hosted checkout review ($0 gift-card confirm)** | **Hosted checkout order receipt** |
| [![Hosted checkout zero-due final review screen](docs/assets/checkout-review.png)](docs/assets/checkout-review.png) | [![Hosted checkout confirmed order receipt](docs/assets/checkout-receipt.png)](docs/assets/checkout-receipt.png) |
| **Merchant Admin provider capabilities** | **Built-in GraphQL Playground (`2026-10`)** |
| [![Merchant Admin payment provider capabilities matrix](docs/assets/admin-payments-capabilities.png)](docs/assets/admin-payments-capabilities.png) | [![Built-in GraphQL Playground with Schema Explorer](docs/assets/graphql-playground.png)](docs/assets/graphql-playground.png) |

## Connect a Shopify Admin client

Route [Shopify's Admin SDK](examples/shopify-sdk-drop-in/index.ts) to the local engine with `customFetchApi`.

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
| Forced PostgreSQL 18 tenant RLS | Least-privilege `NOSUPERUSER NOBYPASSRLS` runtime login (`commerce_app`), forced `base.archway_org_id()` policies on tenant tables, per-shop envelope encryption, and `scripts/runtime-proof.ts` run on every quickstart. |
| Sandboxed Rust/Wasm pricing and functions | Deterministic integer minor-unit pricing and split refunds in Rust (`crates/pricing`), plus a `wasmi` WASI preview1 host running [all 8 Shopify Functions targets](docs/functions.md) under fuel, memory, and 500 ms wall-clock limits. |
| Apps from GitHub | Install SHA-pinned [`archway.app.v1`](docs/apps.md#github-repo-apps-archwayappv1) apps directly from any GitHub repo with upgrade capability diffs and atomic uninstall. |
| Governed MCP tools | Built-in `@archway-ai/mcp` server (`--toolsets core` stays under 45 tools for Cursor and Claude Code), UCP over MCP, ACP over REST, and human-in-the-loop approvals. |

## Agent-first workflows and standalone mode

- **Standalone mode by default.** Archway Commerce boots with `ARCHWAY_GOVERNANCE=standalone`, stores approval policies in PostgreSQL, and authenticates operators with local `cmk_...` staff keys. No external control plane is required.
- **Governed operator MCP tools.** `@archway-ai/mcp` exposes shop reads and writes over stdio or Streamable HTTP, and `--toolsets core` keeps the list below 45 tools for Cursor and Claude Code ([packages/mcp/README.md](packages/mcp/README.md)). Level 1 actions pause as `PENDING_APPROVAL` until a human approves them in Merchant Admin `/approvals`.
- **Shopper-side UCP and ACP.** The engine serves Universal Commerce Protocol over MCP at `/api/ucp/mcp` ([docs/ucp.md](docs/ucp.md)) and Agentic Commerce Protocol over REST at `/api/acp/checkout_sessions` ([docs/acp.md](docs/acp.md)). Both run on the same catalog, Rust/Wasm pricing engine, and inventory reservations as Storefront GraphQL.
- **Optional Archway Estate integration.** Operators who also run Archway Base Layer or Archway Console can enable the [Base Layer governance port](docs/base-layer-port.md) or [Console OIDC sign-in](apps/admin/CONSOLE.md) on the same self-hosted database and APIs.

## Phase 1 provider capability matrix

Archway Commerce charges no revenue share or GMV fee. Provider fees still apply.

| Provider | Phase 1 checkout and operations | Limits |
| --- | --- | --- |
| Stripe (primary) | Hosted Checkout and Elements, Stripe Tax for taxable and non-taxable variants, gift cards, store credit, subscriptions, preorders, agent checkout, manual capture, partial refunds, and disputes | No gift cards with subscriptions or preorders. No tax-inclusive subscriptions with Stripe Tax. No preorders with calculated tax. No tax-inclusive agent checkouts with calculated tax. |
| PayPal Complete Payments | Fixed-price checkout with a validated shipping address for physical goods, capture, partial refunds, and recovery of pending refunds as they settle | Fixed-price checkout only (`taxProvider = "none"`). Excludes calculated tax (including Stripe Tax), gift cards, store credit, selling plans, subscriptions, preorders, and agent checkout. |
| Braintree | Fixed-price card checkout, vault, manual capture, void before settlement, refund after settlement, and recovery | Same exclusions and address requirement as PayPal. Without proven 3DS linkage (the default in `src/payments/braintree-sdk.ts`), both shop and destination must be in the US or Canada across checkout routing and card selection. |

The [12 checkout currencies](src/money/currencies.ts) are CAD, USD, EUR, GBP, AUD, MXN, BRL, CHF, PLN, SEK, NOK, and DKK. Individual accounts and payment methods can narrow this list.

See the [payments runbook](docs/payments-release-runbook.md#adapter-verification-status) for verification status, recovery, and experimental adapters.

## Measured benchmarks

Full conditions and reproduction commands live in [docs/architecture.md](docs/architecture.md#measured-benchmarks).

| Metric | Measured result | Conditions |
| --- | --- | --- |
| `./scripts/quickstart.sh --prebuilt` (warm `postgres:18`) | `19.9 s` (`n=1`) | Apple Silicon, `v0.1.0-beta.14` (`bf4920d6`, 2027-01-02), prebuilt `linux/arm64` GHCR app and admin pull with warm local `postgres:18`, empty volume through PostgreSQL 18 migrations, forced tenant RLS proof, `mock.shop` seed, and owner key mint. See the [startup timing breakdown](docs/architecture.md#startup-timing-breakdown). |
| Live strict tour with refund (`node examples/tour.ts --strict --refund`) | `1.40 s` cold, `0.66 s` warm (`n=1` each) | Apple Silicon, `v0.1.0-beta.14` (`bf4920d6`, 2027-01-02), against the prebuilt Docker stack with PostgreSQL 18 forced tenant RLS; discovery, `/ready`, catalog, cart with `WELCOME10` and `DEMO-GIFT-CARD-2026`, `GET` zero-due review, `POST` confirm, `/orders/thanks`, Admin GraphQL `PAID` check, and `refundCreate` to `REFUNDED`. |
| Zero-warning stack check (`pnpm doctor --demo`) | `123 ms` (`n=1`) | Apple Silicon, `v0.1.0-beta.14` (`bf4920d6`, 2027-01-02), against the running prebuilt Docker stack; verifies Node 26, `.env`, `/health`, `/ready`, `/playground`, version match, and admin `/api/health`. |
| Alpine container sizes | Engine `347 MB` (`81.7 MB` pull), Admin `308 MB` (`74.7 MB` pull) | Multi-stage `node:26-alpine` runtime images (`Dockerfile`, `apps/admin/Dockerfile`). |
| Engine container cold module import | Median `992.5 ms` (`882.0` to `1,178.9 ms`, `n=5`) | Apple Silicon, Docker Desktop with lazy Admin GraphQL schema and lazy Wasm compilation. |
| Admin GraphQL SQL batching (`first: 50`) | `15` queries (`products`), `21` (`orders`), `5` (`customers`) | PostgreSQL 18.7 with identical counts at `first: 20` and `first: 50` (`query-batching.test.ts`). |
| 10,000-SKU Shopify migration dry-run (`examples/shopify-import-rehearsal/benchmark.ts`) | Median `1.32 s` total (`21,174 SKUs/sec` import, `8.94 ms` p50 / `13.08 ms` p95 batch, `n=5`) | `linux/x64`, Node `v24.22.3`, deterministic seed `20261001` (`10,000` SKUs, `500` customers, `1,000` orders, `47` batches), in-process loopback HTTP mock and real RFC 4180 CSV parser (no PostgreSQL writes), `0` errors, `0` silent drops, range `1.00` to `1.88 s` total, bound by single-core CSV parsing, SHA-256 digesting, and JSON serialization. |

## Try a workflow

Use a disposable demo shop with `ARCHWAY_OWNER_KEY` exported. These examples write data.

| Try | Command or URL |
| --- | --- |
| [Review, confirm, and refund a zero-balance order](examples/tour.ts) | `node examples/tour.ts --strict --refund` |
| [Browse the live Demo Storefront and inspect Storefront GraphQL wire traffic](examples/demo-storefront/README.md) | `./scripts/quickstart.sh --prebuilt --storefront` (or `node examples/demo-storefront/server.ts`) |
| [Benchmark a deterministic 10,000-SKU Shopify export and inspect the field compatibility diff](examples/shopify-import-rehearsal/README.md#10000-sku-migration-benchmark) | `node examples/shopify-import-rehearsal/benchmark.ts --skus 10000 --format markdown` |
| [Subscribe a local webhook receiver, verify live HMAC delivery, deduplicate repeats, and retry the write](examples/shopify-app-webhook-loop/README.md) | `ARCHWAY_WEBHOOK_CALLBACK_HOST=host.docker.internal node examples/shopify-app-webhook-loop/index.ts` (see Docker note below) |
| [Buy 2 units (gift card or `--stripe-test`), fulfill 1 unit, and partially refund the unshipped unit](examples/storefront-to-refund/README.md) | `node examples/storefront-to-refund/index.ts` |
| [Import a Shopify catalog, inventory, and canonical NDJSON history, invite customers, and reconcile to the cent](examples/shopify-import-rehearsal/README.md) | `node examples/shopify-import-rehearsal/index.ts` |
| Discover every endpoint | Open `http://127.0.0.1:4318/` (`GET /` returns JSON to `curl`, HTML to a browser) |
| Query in the browser | Open `http://127.0.0.1:4318/playground` for Storefront and Admin GraphQL with Schema Explorer |
| Check the install | `pnpm install --frozen-lockfile && pnpm doctor --demo` |
| Run Shopify's official SDK | `node examples/shopify-sdk-drop-in/index.ts` |
| Write through Admin GraphQL | `node examples/admin-graphql/products-orders.ts` |
| Give an agent the shop | `./scripts/quickstart.sh --prebuilt --mcp` (or `pnpm archway mcp config`) |

**Docker webhook loop setup.** Against the quickstart Docker stack, add `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` to `.env`, restart `app` with `docker compose -f docker-compose.prebuilt.yml up -d app`, and run `ARCHWAY_WEBHOOK_CALLBACK_HOST=host.docker.internal node examples/shopify-app-webhook-loop/index.ts` on macOS or Windows (use `172.17.0.1` on Linux Docker). Against a host-run engine, start the engine with `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` and run `node examples/shopify-app-webhook-loop/index.ts`.

**Running CLI commands.** Inside a repository checkout, run `pnpm archway <command>` after `pnpm install --frozen-lockfile`, or run `node packages/cli/src/cli.ts <command>` directly for zero-dependency commands (`doctor`, `app inspect`, `mcp config`, and `payments reconciliation`). Outside a checkout, install `@archway/commerce-cli` once published to npm (or build and pack it locally from [packages/cli/README.md](packages/cli/README.md)) to put the bare `archway` binary on `PATH`.

See [all examples](examples/README.md) for setup and offline tests.

## Questions migrating developers ask first

### Can I point Hydrogen or a Storefront API app at it?

- Yes, for supported queries. Point [Hydrogen](docs/hydrogen.md) or any Storefront client at `POST /api/2026-10/graphql.json` with `X-Shopify-Storefront-Access-Token`.
- Redirect shoppers to `checkoutUrl` for payment. Integrated Shop Pay sessions are not supported.

### Which operations work?

- Check the machine-generated [compatibility matrix](docs/compatibility-matrix.md) and scan your app offline with [`pnpm archway shopify adapt`](docs/shopify-adapt.md).
- Storefront `customerAccessTokenCreate` returns `UNSUPPORTED_OPERATION`. Use Customer Account OIDC instead.
- **Order edit, return, refund, and exchange limits ([`src/orders/fence.ts`](src/orders/fence.ts)).** Exchanges are unavailable (return items and place a new order). Item-level refunds and returns are refused on orders with a committed edit, an exchange, or more than one Stripe sale payment; amount-based refunds remain available within the payment balance and approval policy. Order edits are refused when a live item refund, a unit-claiming return, or a pending authorization operation exists on the order, or on DDP orders.

### Does Stripe Tax respect non-taxable variants, targeted discounts, and refunds?

- **One-time automatic-tax checkouts.** `variants.taxable=false` maps to `txcd_00000000` in quotes and checkout, and exact Rust/Wasm net-line amounts are sent to Stripe Checkout so Stripe Tax calculates tax on the same taxable base as Wasm.
- **Discounted Stripe Tax subscriptions (`src/subscriptions/checkout.ts`).** One-time-only discounts are net-priced directly, proportional discounts across priced lines work without first-invoice shipping distortion, and uniform proportional coupons work on homogeneous-tax recurring items. Targeted discounts on mixed-taxability carts or recurring items are refused before calling Stripe.
- **Refund tax reversals (`src/checkout/tax-sale.ts`, `src/orders/tax-split-flag.ts`).** Archway records Stripe reversal transaction IDs and provider reversal breakdowns when Stripe returns them. Single-rate orders and matching per-line records clear review, while discrepancies or unverified mixed-rate splits raise `TAX_SPLIT_FLAG` on the order for operator review.
- Verify mixed-taxability carts in sandbox using the [pre-live sandbox matrix](docs/payments-release-runbook.md#pre-live-sandbox-matrix) and review [docs/verification-evidence.md](docs/verification-evidence.md) before enabling live payments.

### What if the server crashes after capture or produces a post-capture discrepancy?

- Retry provider operations with the original idempotency key. Replay workers reconcile against immutable payment snapshots and preserve remote capture identity and inventory reservations instead of turning a completed capture into a decline.
- PostgreSQL lock ordering coordinates concurrent writes, and the outbox queues events for delivery.
- Tagged PayPal and Braintree refunds require explicit correlation before automatic adoption, and untagged legacy refunds require audited operator review (`bind_candidate`).
- Resolve `reconciling`, `needs_manual_resolution`, and `unknown` operations in Merchant Admin at `/settings/payments/reconciliation` or via `pnpm archway payments reconciliation` before charging again. See [recover uncertain payments](docs/payments-release-runbook.md#recover-uncertain-payments).

### Do passwords and subscription payment tokens transfer?

- Passwords cannot transfer. Run [examples/shopify-import-rehearsal](examples/shopify-import-rehearsal/README.md) to import catalog, inventory, and canonical NDJSON history, then send customer invitations (`POST /admin/v1/orgs/:orgId/customers/:customerId/send-invite`) for passwordless one-time-code sign-in.
- Arrange subscription payment-token migration separately with your payment providers or keep existing subscriptions on Shopify until they end. See the [import checklist](docs/shopify-import.md#before-switching-stores).

### How do I verify a release?

- Against a disposable shop with `ARCHWAY_OWNER_KEY` exported, run `node scripts/release-smoke.ts --admin-token "$ARCHWAY_OWNER_KEY" --with-refund --json`.
- Inspect verification suites with `pnpm verify --list` and run `pnpm verify release` for public release verification (`pnpm verify` resolves the migration base automatically from the latest reachable `v*` tag, then `origin/main`, then `main`, overridable via `--base` or `VERIFY_BASE`). Strict external Shopify oracle comparisons ([conformance/COVERAGE.md](conformance/COVERAGE.md)) and credentialed payment/tax provider qualification ([docs/verification-evidence.md](docs/verification-evidence.md)) run separately.
- Require exact-commit receipts (`VERDICT.json`, `REPORT.md`, `archway.provider-matrix/v1`, `storefront-conformance-manifest-*.json`, and `GITHUB_STEP_SUMMARY` with both `linux/amd64` and `linux/arm64` anonymous pull checks). See [docs/verification-evidence.md](docs/verification-evidence.md) and [conformance/COVERAGE.md](conformance/COVERAGE.md).

## Release status

- **Public beta (`v0.1.0-beta.x`, `db/0946`).** Apache-2.0 engine and Merchant Admin running on PostgreSQL 18 with forced tenant row-level security (`ARCHWAY_REQUIRE_TENANT_RLS=1`).
- **Phase 1 payment and tax adapters.** Stripe, Stripe Tax, PayPal Complete Payments, and Braintree are enabled by default with reproducible contract, PostgreSQL 18, and simulated HTTP provider-matrix verification. Other BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud) remain gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`, and shipping BYOK adapters remain preview. See [adapter verification status](docs/payments-release-runbook.md#adapter-verification-status).
- **Order money ledger and money fence.** `db/0723` (`cm__order_money_entries`) provides the schema and append writer (`src/money/append.ts`) ahead of dual-write cutover. Live orders still read and write the established order, transaction, refund, and edit tables, and [`src/orders/fence.ts`](src/orders/fence.ts) enforces Phase 1 order restrictions: exchanges are unavailable; item refunds and returns are blocked on edited, exchanged, or multi-sale Stripe orders while amount-based refunds remain available; and order edits are blocked on orders with a live item refund, a unit-claiming return, a pending authorization operation, or DDP landed cost. See [ROADMAP.md](ROADMAP.md).

## Architecture

```mermaid
flowchart LR
  Storefront["Storefront (Hydrogen, Astro, Next.js)"] -->|Storefront GraphQL| Engine["Engine (app :4318) + Rust/WASM Functions"]
  Admin["Merchant Admin (admin :3713)"] -->|Admin REST| Engine
  Cron["Scheduler (cron)"] -->|Scheduled jobs| Engine
  Engine -->|Forced tenant RLS| DB[("PostgreSQL 18 (db)")]
  Init["Bootstrap (db-init)"] -->|Migrations and RLS setup| DB
```

- **Engine (`app`).** Runs on Node.js 26 and serves Storefront GraphQL, Admin GraphQL, Admin REST, hosted checkout, webhooks, and sandboxed Rust/Wasm functions.
- **Merchant Admin (`admin`).** Uses Next.js to call the engine's Admin REST API.
- **Database (`db` and `db-init`).** Uses PostgreSQL 18 to store catalog, carts, orders, inventory, governance audit logs, outbox and webhook queues, and encrypted shop settings. `db-init` applies migrations, forces tenant RLS, provisions `commerce_app` (`NOSUPERUSER NOBYPASSRLS`), and revokes `PUBLIC` access before `app` boots.
- **Scheduler (`cron`).** Runs background jobs (checkout sweep, webhooks, email delivery, bulk operations, scheduled publishing, backups, and reconciliation).

Read the full internals and benchmark suite in [docs/architecture.md](docs/architecture.md).

## Workspace packages

| Path | Package | Scope | Purpose |
| --- | --- | --- | --- |
| [apps/admin](CONTRIBUTING.md#run-the-admin-app) | `@archway-ai/commerce-admin` | Core OSS | Next.js merchant admin app ([Console SSO guide](apps/admin/CONSOLE.md)) |
| [apps/operator](apps/operator/README.md) | `@archway-ai/operator` | Optional companion | Single-shop Eve AI store operator calling `@archway-ai/mcp` |
| [packages/cli](packages/cli/README.md) | `@archway/commerce-cli` | Core OSS | `archway` CLI (`doctor`, `app inspect`, `mcp config`, `payments reconciliation`, offline `shopify adapt` and `shopify migrate-theme --target nextjs\|hydrogen\|astro`) |
| [packages/pixel](packages/pixel/README.md) | `@archway-ai/pixel` | Core OSS | Consent-aware storefront customer-events pixel client (`POST /api/collect`) |
| [packages/sdk](packages/sdk/README.md) | `@archway/commerce-sdk` | Core OSS | TypeScript SDK for authoring in-process Commerce modules (`defineModule`, `defineAction`) |
| [packages/mcp](packages/mcp/README.md) | `@archway-ai/mcp` | Optional companion | Governed MCP server over stdio or Streamable HTTP (`--toolsets core` trims about 360 tools below 45) |
| [packages/content-studio](packages/content-studio/README.md) | `@archway-ai/content-studio-publisher` | Optional companion | Server-side HTTP publisher client for pages, articles, and landing-page sections |
| [scripts/verify-hydrogen](scripts/verify-hydrogen/README.md) | `@archway-ai/commerce-verify-hydrogen` | Verification | Playwright suite verifying an unmodified Hydrogen storefront against the engine |

## Install a GitHub app from source

With `ARCHWAY_OWNER_KEY` exported from `./scripts/quickstart.sh`, inspect and install the public Wasm discount function starter directly from GitHub with no app store required.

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

To scaffold your own `archway.app.v1` app repo (Wasm function, checkout block, pixel, or full Console and Commerce app), run [`@archwayai/app-cli`](https://www.npmjs.com/package/@archwayai/app-cli) directly from npm ([source](https://github.com/Archway-AI/archway-growth-kit/tree/main/packages/app-cli)).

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
- [Release verification evidence](docs/verification-evidence.md)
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
