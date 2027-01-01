# How Archway Commerce compares

This page compares Archway Commerce with Shopify, Medusa v2, Vendure, Saleor and WooCommerce. Claims about Archway link to the code or documentation in this repository. Claims about other platforms reflect their public documentation as of December 2026. If a cell is out of date, open a pull request with a source link.

Archway Commerce is in public beta (`v0.1.0-beta.x`). See [ROADMAP.md](../ROADMAP.md) for what ships today and what is planned.

## Summary matrix

| | Archway Commerce | Shopify | Medusa v2 | Vendure | Saleor | WooCommerce |
| --- | --- | --- | --- | --- | --- | --- |
| License and revenue share | Apache-2.0, self-hosted, 0% platform fee on any payment provider | Proprietary SaaS with subscription plans, plus a transaction fee when a store uses a third-party gateway instead of Shopify Payments | MIT, self-hosted, no platform fee | GPL-3.0 core with a commercial license option, no platform fee | BSD-3-Clause, self-hosted, no platform fee | GPL-3.0 WordPress plugin, no platform fee |
| Primary stack and database | Node.js 26 and TypeScript, Rust compiled to Wasm, PostgreSQL 18 | Managed by Shopify | Node.js and TypeScript, PostgreSQL | Node.js, TypeScript and NestJS, PostgreSQL, MySQL, MariaDB or SQLite | Python and Django, PostgreSQL | PHP and WordPress, MySQL or MariaDB |
| Shopify `2026-10` API compatibility | Documented subsets of Storefront GraphQL, Admin GraphQL and the Customer Account API with OIDC, plus HMAC-signed webhooks, across the `2026-01` to `2026-10` window | Native | Own REST APIs | Own GraphQL schema (Shop API and Admin API) | Own GraphQL schema | Own REST API and Store API |
| Multi-tenancy enforcement | Forced PostgreSQL 18 row-level security on every tenant table, `NOSUPERUSER NOBYPASSRLS` runtime role | Managed by Shopify, one store per account | Application-layer scoping | Application-layer scoping with channels | Application-layer scoping with channels | One store per WordPress site |
| Extension sandbox | GitHub-repo `archway.app.v1` apps with SHA-pinned installs, Wasm functions in a `wasmi` sandbox for all 8 Shopify Functions targets | Shopify Functions in Wasm, apps run as external services | In-process npm modules and plugins | In-process npm plugins | Apps as external services over webhooks | In-process PHP plugins |
| Payment providers | Phase 1 verified Stripe, Stripe Tax, PayPal Complete Payments and Braintree; further adapters behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1` | Shopify Payments and third-party gateways | Stripe module and community providers | Payment plugins such as Stripe, Mollie and Braintree | Payment apps such as Stripe and Adyen | Payment extensions such as WooPayments, Stripe and PayPal |
| Agentic commerce | Governed `@archway-ai/mcp` server (`--toolsets core` lists fewer than 45 tools), UCP over MCP, ACP over REST | UCP over MCP at the store domain | No first-party UCP or ACP endpoint in core | No first-party UCP or ACP endpoint in core | No first-party UCP or ACP endpoint in core | No first-party UCP or ACP endpoint in core |
| Storefront approach | Bring your own Hydrogen, Astro or Next.js storefront, no Liquid runtime | Liquid themes or headless Hydrogen | Headless, Next.js starter | Headless, community and official starters | Headless, Next.js storefront | WordPress themes and blocks |

## Archway Commerce in one paragraph

Archway Commerce is a Node.js engine that speaks Shopify's GraphQL wire format, a Next.js merchant admin that calls the engine's Admin REST API, a scheduler container and PostgreSQL 18. Tenant isolation lives in the database. Every `base.cm__*` table with an `org_id` column except the three global cross-shop tables (`cm__shops`, `cm__reconcile_schedule`, `cm__shop_cron_schedule`) carries a forced `tenant_org` policy (`db/activation/tenant_rls.sql`), and the engine refuses to boot with `ARCHWAY_REQUIRE_TENANT_RLS=1` unless its login is `NOSUPERUSER NOBYPASSRLS`. Cart pricing and refund allocation run in a Rust crate compiled to Wasm. Third-party logic runs as Wasm inside a `wasmi` interpreter with fuel, memory and wall-clock limits. [docs/architecture.md](architecture.md) covers each mechanism with file paths and measurements.

## Key differences

### Shopify

Shopify is a hosted platform that runs the storefront, checkout, payments, POS and app marketplace for the merchant. Archway implements part of Shopify's Admin, Storefront and Customer Account APIs so that clients written against Shopify `2026-10` can run against a self-hosted engine. The subset is listed in [docs/shopify-compatibility.md](shopify-compatibility.md), [docs/admin-graphql.md](admin-graphql.md) and [conformance/COVERAGE.md](../conformance/COVERAGE.md). Archway does not run Liquid themes, does not serve legacy REST Admin resources beyond `GET /admin/api/:version/shop.json` and webhook subscriptions, and does not host embedded App Bridge iframes. Both platforms run Functions as Wasm under the same published resource limits (`src/functions/limits.ts`). The difference is operational. With Shopify, Shopify operates the platform. With Archway, you operate PostgreSQL, the engine and the upgrades.

### Medusa v2

Medusa v2 composes commerce modules in one TypeScript process and exposes its own Store and Admin REST APIs. Extensions are npm packages that run in the same process as the core. Archway also runs in one Node.js process, but keeps third-party code out of it. App functions run in Wasm with a fuel budget, and apps call the engine over the same authenticated APIs as any client. Archway targets Shopify's GraphQL schema so that Shopify API clients can point at it. The `scripts/verify-hydrogen` suite runs an unmodified Hydrogen template against the engine. Medusa defines its own API and does not aim for Shopify compatibility.

### Vendure

Vendure is built on NestJS with its own GraphQL schema, split into a Shop API and an Admin API, and a plugin system that extends the schema, the database entities and the admin UI. Plugins run in process. Archway's GraphQL schemas are Shopify's (`src/admin-graphql/schema.graphql`, `src/storefront.schema.graphql`), so the schema is fixed by the target API version rather than by installed plugins. Vendure supports several databases through TypeORM. Archway supports only PostgreSQL 18 because its tenant isolation depends on PostgreSQL row-level security.

### Saleor

Saleor is a Python and Django application with its own GraphQL API. Saleor apps run as separate services and integrate through webhooks and the API, which gives language-independent extensions. Archway apps integrate through webhooks and the API, and can also ship Wasm functions that run inside the checkout path under a fuel and wall-clock budget. Teams choosing between them are often choosing a runtime. Saleor runs on Python, Archway on Node.js.

### WooCommerce

WooCommerce is a WordPress plugin. Storefront, admin and extensions share one PHP runtime and one MySQL or MariaDB database, and the large plugin ecosystem follows from that. Archway is headless. It has no theme runtime, and the storefront is a separate application that calls Storefront GraphQL.

## When to pick something else

- Pick Shopify if you need Liquid themes, the Shopify App Store with embedded App Bridge iframes, Shop Pay, Shopify POS or B2B today. Archway supports none of these. The [merchant parity tracker](parity/merchant-gaps.md) lists B2B companies, POS and Shopify Flow as out of scope for Phase 1.
- Pick Medusa v2 if you want an in-process TypeScript module monolith and do not need Shopify GraphQL compatibility.
- Pick Vendure if you prefer NestJS and a custom GraphQL schema that plugins extend, with admin UI extensions built into the plugin system.
- Pick Saleor if your team runs Python and Django.
- Pick WooCommerce if your storefront already lives on WordPress.
- Pick something else if you cannot operate PostgreSQL yourself and do not want a managed host. Archway's guarantees depend on the database roles and policies described in [docs/database.md](database.md).
- Check the [adapter verification status](payments-release-runbook.md#adapter-verification-status) before you plan a launch around a payment, tax, fraud or shipping provider other than Stripe, Stripe Tax, PayPal Complete Payments or Braintree. The other adapters pass contract and fake-server tests but stay behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1` until live vendor sandbox traces are recorded.

## Further reading

- [Shopify compatibility for app and storefront developers](shopify-compatibility.md)
- [Architecture and benchmarks](architecture.md)
- [Public roadmap](../ROADMAP.md)
- [Payments release runbook](payments-release-runbook.md)
