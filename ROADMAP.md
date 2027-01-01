# Roadmap

This roadmap separates what works in the current public beta from what comes next. Phase 1 items link to the documentation that describes their tested scope. Later phases are plans, not commitments to dates.

For how Archway compares with other platforms, see [docs/comparison.md](docs/comparison.md). For internals and measurements, see [docs/architecture.md](docs/architecture.md).

## Phase 1: Core commerce and Shopify `2026-10` compatibility (current beta, `v0.1.0-beta.x`)

These ship in this repository today under Apache-2.0.

- Storefront GraphQL, Admin GraphQL and the Customer Account API with OIDC, as documented subsets across the rolling `2026-01` to `2026-10` version window ([docs/shopify-compatibility.md](docs/shopify-compatibility.md), [docs/admin-graphql.md](docs/admin-graphql.md), [conformance/COVERAGE.md](conformance/COVERAGE.md)).
- Webhooks signed with `X-Shopify-Hmac-Sha256` ([docs/webhooks.md](docs/webhooks.md)) and Bulk Operations (`db/0894`).
- Hosted checkout with Stripe, Stripe Tax, PayPal Complete Payments and Braintree, including governed refunds ([docs/payments-release-runbook.md](docs/payments-release-runbook.md)).
- Cart pricing and refund allocation in Rust compiled to Wasm (`crates/pricing`), and a `wasmi` function host that runs all 8 Shopify Functions targets across 5 APIs ([docs/functions.md](docs/functions.md)).
- GitHub-repo `archway.app.v1` apps with SHA-pinned installs, capability diffs on upgrade and atomic uninstall ([docs/apps.md](docs/apps.md#github-repo-apps-archwayappv1)).
- The Next.js merchant admin in `apps/admin` ([docs/parity/merchant-gaps.md](docs/parity/merchant-gaps.md) tracks coverage).
- Forced PostgreSQL 18 row-level security with a `NOSUPERUSER NOBYPASSRLS` runtime role and per-shop envelope encryption ([docs/database.md](docs/database.md)).
- The governed `@archway-ai/mcp` server ([packages/mcp/README.md](packages/mcp/README.md)), UCP over MCP ([docs/ucp.md](docs/ucp.md)) and ACP over REST ([docs/acp.md](docs/acp.md)).
- Offline Shopify migration tools in the `archway` CLI, `archway shopify adapt` for apps ([docs/shopify-adapt.md](docs/shopify-adapt.md)) and `archway shopify migrate-theme` for Liquid themes ([docs/shopify-theme-migration.md](docs/shopify-theme-migration.md)).

## Phase 1 hardening toward `v0.1.0` GA

- Order money ledger Step 2. `db/0723` adds the `cm__order_money_entries` schema and `src/money/append.ts` adds the one writer, but no production code path writes the ledger yet. Step 2 turns on dual writes from checkout, refunds, edits and returns and adds a parity proof against the established money tables. The entry conditions are listed in [docs/money-ledger-step1.md](docs/money-ledger-step1.md).
- Live vendor sandbox promotion for the BYOK adapters gated behind `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1`. Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd and NoFraud pass contract and fake-server tests. Each one leaves the gate after live sandbox traces are recorded ([adapter verification status](docs/payments-release-runbook.md#adapter-verification-status)).
- More storefront verification. `scripts/verify-hydrogen` runs an unmodified Hydrogen template in a browser today. The plan adds the same style of check for more Hydrogen templates and for Astro starters.

## Phase 2: B2B, POS and automation

The [merchant parity tracker](docs/parity/merchant-gaps.md) marks these out of scope for Phase 1. They are the next candidates once Phase 1 reaches GA.

- B2B companies, company locations, catalogs, price lists and net payment terms.
- POS APIs and terminal integrations.
- Merchant workflow automation with triggers, conditions and actions, in the style of Shopify Flow.

## Non-goals

- No Shopify Liquid theme runtime. Use a headless storefront, or convert a theme with `archway shopify migrate-theme`.
- No embedded App Bridge iframes in the merchant admin.
- No proprietary marketplace and no revenue share. Apps install from GitHub repositories or manifest URLs.

## How to contribute or request compatibility

- Read [CONTRIBUTING.md](CONTRIBUTING.md) to set up the repository, run the tests and submit a change.
- Read [SUPPORT.md](SUPPORT.md) to pick the right channel for a question, bug or feature request.
- If a request behaves differently on Shopify and Archway, file it with the [Shopify compatibility form](.github/ISSUE_TEMPLATE/shopify_compatibility.yml). Include the API version and both responses, with credentials and customer data removed.
