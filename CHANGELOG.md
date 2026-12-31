# Changelog

All notable changes to Archway Commerce are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Quickstart:** `./scripts/quickstart.sh --mcp` mints a 30-day agent key for the demo owner and prints a filled-in `claude mcp add` command and a Cursor and Claude Desktop JSON block with `--toolsets core`. The script checks `GET /health` and `GET /ready` before its banner, which now lists discovery, the GraphQL Playground, Storefront and Admin GraphQL, the demo Storefront token and three next steps.
- **Engine discovery:** `GET /` lists every public endpoint, `GET /ready` reports database readiness (`503` when PostgreSQL is unreachable), and `GET /playground` serves a GraphQL explorer outside production (`ARCHWAY_ENABLE_PLAYGROUND=1` turns it on in production).
- **CLI:** `archway doctor` (`pnpm doctor`) checks Node, `.env`, the engine, the admin app and a Storefront query. `archway app inspect` dry-runs a GitHub-repo app install from the command line.
- **MCP:** `--toolsets` (and `ARCHWAY_MCP_TOOLSETS`) scope the server. `core` lists fewer than 45 of about 360 tools.
- **Examples:** runnable starters in `examples/` for Storefront GraphQL, Admin GraphQL, Shopify's `@shopify/admin-api-client`, a signed webhook receiver, MCP client configs and the loyalty module, which now has its own README.

### Changed

- The quickstart stops before Docker builds when an existing `.env` has an empty `POSTGRES_PASSWORD` or `POSTGRES_APP_PASSWORD`, and prints the fix.
- The Admin examples read `ARCHWAY_OWNER_KEY`, then `ARCHWAY_ADMIN_KEY`, then `ARCHWAY_ADMIN_TOKEN`, and explain when a read-only shared token is refused.
- Documentation covers Docker Compose and host commands for `scripts/gov-keys.ts`, local webhook delivery (`ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` and `host.docker.internal`), the non-production `CRON_SECRET` switch and `--toolsets core` for day-to-day agents.
- Root and workspace `package.json` files carry consistent `version`, `homepage`, `repository` and `bugs` metadata. Dependabot also watches `packages/mcp`, `apps/operator` and `scripts/verify-hydrogen`.

### Fixed

- `examples/webhook-receiver/README.md` said the engine sends to `http://` on loopback by default. It refuses `http://` and private or loopback hosts until `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` is set on a non-production engine.

## [0.1.0-beta.6] - 2026-12-31

Schema `db/0944`.

### Added

- **PostgreSQL 18 forced tenant RLS & privilege manifest (`db/0944`):**
  - Added canonical `base.archway_org_id()` RLS helper and `COMMENT ON TABLE` coverage across all `base.cm__*` tables (`db/0944_rls_org_helper_and_table_comments.sql`).
  - Added deterministic `db/schema.sql` snapshot and `db/privileges.json` privilege catalog (`pnpm db:privileges:setup`, `pnpm db:privileges:check`).
  - Added least-privilege `commerce_app` (`NOSUPERUSER NOBYPASSRLS`) Docker Compose bootstrap (`db-init`) with startup posture enforcement (`ARCHWAY_REQUIRE_TENANT_RLS=1`).
- **Shopify `2026-10` parity (`db/0901` to `db/0943`):**
  - Rolling `2026-01` to `2026-10` API version window (canonical `2026-10`, returning `X-Shopify-API-Version: 2026-10`), `GET /admin/api/:version/shop.json` probe, and read-only Hydrogen `consentManagement` shim.
  - Expanded 8-target sandboxed Wasm Functions (`cart.transform.run`, `cart.validations.generate.run`, `cart.delivery-options.transform.run`, `cart.payment-methods.transform.run`, plus app function UI metadata).
  - Standard product taxonomy hierarchy, attributes, category constraints, and standard metafield templates (`db/0940` to `db/0943`).
  - Reverse deliveries, return dispositions, cancellations, and inspection resolution (`db/0906`, `db/0927` to `db/0932`), plus market-currency price filtering, expanded `node`/`nodes` resolution, and merchant product recommendations.
  - Canonical `ConfigAdapter` with PG18 forced RLS (`db/0901_config_apply_receipts.sql`).
- **Merchant Admin, CLI, and DX:**
  - Added Bundles UI, Selling Plan group/product attachments, Wasm Functions, custom Shipping Profiles, Gift Cards, post-purchase upsell mode, staff alert views, and draft order edit UIs in `@archway-ai/commerce-admin`.
  - Added Astro starter scaffold target (`archway shopify migrate-theme --target astro`) emitting `src/styles/tokens.css`, `src/lib/storefront.ts`, and `src/layouts/Layout.astro`.
  - Added self-hosted SVG demo placeholders (`/media/demo/...svg`) for offline quickstarts, workspace package READMEs, and the custom pixels storefront bridge guide.

### Changed

- **Payments & adapter gating:** Persisted PayPal operations, wired Braintree refund polling, completed Phase 1 adapter gating behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`, and documented PayPal-primary payment customization support.
- **Docker & deploy overlays:** Forwarded documented proxy, storefront, email, media storage, and live-payment environment variables across `docker-compose.yml`, `docker-compose.prebuilt.yml`, `deploy/self-hosted/docker-compose.prod.yml`, and `deploy/production/docker-compose.production.yml`; hardened `deploy/self-hosted/docker-compose.prod.yml` with `no-new-privileges:true` and `cap_drop: [ALL]`; aligned `ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX` default to `myshopify.com`; aligned Docker CI with the `README.md` Quickstart `.env` credential set.
- **Workflows & public repo hygiene:** Removed hardcoded preview host URLs from `.github/scripts/preview-cron.sh` and `scripts/bench/preview-bench.ts`, removed dormant schedule triggers on public workflows, aligned `preview-cron.yml` and `health-poll.yml` inputs, scrubbed internal references from public documentation, and expanded `scripts/oss-hygiene.ts` guardrails.

### Security

- Hardened multi-hop proxy client IP resolution (`TRUST_PROXY_HOPS`), S3 private-bucket downloads, Liquid HTML parsing, egress deadlines, app source upgrades, unstable consent DoS bounds, and runtime database role least-privilege checks.

## [0.1.0-beta.5] - 2026-12-24

### Added

- Added prebuilt multi-arch GHCR Compose stack (`docker-compose.prebuilt.yml`).

### Changed

- Refreshed `README.md`, GitHub-repo apps documentation (`docs/apps.md`), and the merchant parity tracker (`docs/parity/merchant-gaps.md`).

## [0.1.0-beta.4] - 2026-12-24

Schema `db/0870` → `db/0900`.

### Added

- **Zero-marketplace GitHub-repo apps (`archway.app.v1`, `db/0900`):** Inspect, SHA-pinned install/upgrade with capability diffs, and atomic cascade uninstall directly from GitHub repositories or HTTPS manifest URLs.
- **Shopify parity Tiers 1 and 2 (`db/0871` to `db/0892`):** Customer privacy erasure & abandoned checkout ops, market catalog pricing, per-product tax codes, order edit shipping, store credit redemption at checkout, post-purchase one-click upsells, Resend/SES bounce & complaint suppressions, self-serve custom domains & Archway Shipping wallet, multi-language translations, sales channels & publications, custom reports builder, digital downloads, search merchandising, and back-in-stock waitlists.
- **Enterprise operations (`db/0893` to `db/0899`):** Split shipping, Shopify `2026-10` Bulk Operations, pre-order deposits & deferred balance collection, 3PL inbound receiving & carrier webhooks, scheduled store backups, and Admin scale performance indexes.
- **Migration & SSO:** Added Shopify shadow mirror, canonical NDJSON importer, default hosted URLs/verified domain seeding on `cm.shop.create`, and Console OIDC store-binding delegation to Commerce Engine.

## [0.1.0-beta.3] - 2026-12-21

Schema remains at `db/0870`.

### Fixed

- Fixed Admin GHCR Docker image build (`src/governance/staff-roles.ts` packaging and regression test).
- Fixed two live PayPal REST wire mismatches.

## [0.1.0-beta.2] - 2026-12-21

### Changed

- Developer preview stabilization and packaging updates on schema `db/0870`.

## [0.1.0-beta.1] - 2026-12-21

### Added

- Initial Apache-2.0 public developer preview of Archway Commerce with a headless Commerce engine, hosted checkout, Merchant Admin app, deterministic Rust/WASM pricing & functions host, Storefront & Admin GraphQL compatibility, and PostgreSQL 18 schema (`db/0000` to `db/0870`).
