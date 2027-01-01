# Hydrogen Storefront E2E Verification Harness

This standalone Playwright harness proves that an unmodified checkout of Shopify Hydrogen works against a locally running Archway Storefront API (`2026-10`).

In Hydrogen 2026.10, Shopify renamed `templates/skeleton` (which lived on the `2026-04` branch and targeted Storefront API `2026-04`) to `templates/react-router` on `main`, targeting Storefront API `2026-10`. Archway accepts the rolling `2026-01` to `2026-10` API window (`src/http/api-version.ts`, served with `2026-10` behavior and returning `X-Shopify-API-Version: 2026-10`), so this harness clones `Shopify/hydrogen` `main` and runs `templates/react-router` unmodified.

## Prerequisites

- Node.js 26+ (native TypeScript execution)
- `pnpm`
- Local Postgres reachable at `DATABASE_URL` (unless `--archway-url` is provided)
- System Chromium or Chrome, auto-detected, or Playwright's installed Chromium. Override with `CHROMIUM_PATH`.
- Network access to clone `https://github.com/Shopify/hydrogen.git` and install workspace dependencies (unless reusing a clone with `--reuse-clone`)

## Quick Start

From the repository root:

```bash
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_hydrogen \
  node scripts/verify-hydrogen/run.ts
```

Or from this directory:

```bash
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_hydrogen \
  pnpm run verify
```

The command prints a Markdown verification report to stdout. It exits `0` only when all six storefront steps pass and zero GraphQL operations fail.

## CLI Options

- `--work-dir <dir>`: Store clone, logs, traces, and reports in a directory outside the git repository (kept on exit).
- `--reuse-clone <dir>`: Reuse an existing `Shopify/hydrogen` clone located outside the git repository.
- `--archway-url <url>`: Point at an already running Archway server (skips database reset, seeding, and starting Archway).
- `--skip-seed`: Start local Archway on `DATABASE_URL` without resetting or seeding the database.
- `--keep-work-dir`: Preserve the auto-created temporary work directory on exit.
- `--hydrogen-ref <ref>`: Git branch, tag, or commit SHA of `Shopify/hydrogen` (default `main`).
- `--storefront-token <token>`: Storefront API token written to `templates/react-router/.env` (defaults to the seeded demo shop token).
- `--archway-port <n>`: Local Archway server port (default `14318`).
- `--hydrogen-port <n>`: Local Hydrogen dev server port (default `15173`).

## What Gets Verified

Six independent Playwright specs run in order without skipping later steps when an earlier step fails:

1. **Home (`/`)**: Header, "New arrivals" product cards, and "Shop by category" collection cards render with HTTP 200.
2. **Collection (`/collections` to `/collections/:handle`)**: Opening a collection renders its heading and product grid.
3. **Product (`/` to `/products/:handle`)**: Product title, gallery, price, and add-to-cart button render.
4. **Add to cart**: Adding an in-stock product opens the cart drawer, confirms the server cart response replaces the optimistic line with no alert banner, and saves browser session state.
5. **Cart page (`/cart`)**: Loading `/cart` in a fresh browser context with the saved storage state displays the persisted line item, estimated total, and non-empty Checkout link.
6. **Search**: Predictive search in the search drawer returns product suggestions for `"shirt"`, and `/search?q=shirt` renders matching product cards.

## How the Recording Proxy Works

Hydrogen is never modified and never vendored in this repository. The runner clones `Shopify/hydrogen` into a temporary directory outside the git repository, writes only `templates/react-router/.env`, and checks `git status --porcelain` to verify the clone is clean.

`PUBLIC_STORE_DOMAIN` points to a local transparent HTTP proxy (`proxy.ts`) that forwards every request to Archway unchanged while recording one JSONL line per request in `graphql-trace.jsonl`:

- Each Playwright test posts its step name to `POST /__harness/step` so every Storefront API call is tagged with the browser step that triggered it.
- Request and response headers containing tokens or cookies are never written to trace files or reports.
- After Playwright finishes, `report.ts` correlates each failing GraphQL request's `x-request-id` against Archway's structured JSON logs (`archway.log`) and matches the operation name or root GraphQL fields against `conformance/fixtures/`.

## Observed Baseline (`d36d7278836f7512e80351710597961b6be348bb`)

Measured against seeded `seed-mockshop` data on Archway Storefront API `2026-10`:

- **Browser journeys**: 6/6 passed (`home`, `collection`, `product`, `add to cart`, `cart page`, `search`).
- **Storefront `2026-10` operations**: 30/30 calls passed with HTTP 200 and zero GraphQL errors across `RootLayout`, `Home`, `CollectionsList`, `CollectionPage`, `ProductPage`, `CartCreate`, `Cart`, `PredictiveSearch`, and `SearchPage`.
- **Hydrogen `consentManagement` probe on `/api/unstable/graphql.json`**: Hydrogen's `<ShopifyScripts consent={analyticsConsent} />` sends tokenless `POST /api/unstable/graphql.json` queries for `consentManagement` (`cookies(visitorConsent:{})` and `customerAccountUrl`) and optional public `shop` policy fields via `handleSfapiProxy`. Archway now serves those narrow, read-only queries in `src/server.ts` (verified by `src/http/api-version.test.ts`), while continuing to reject all other `/api/unstable/graphql.json` operations with HTTP `404` `UNSUPPORTED_API_VERSION`.

## Unit Tests

Run the zero-DB, zero-network proxy and report unit tests directly:

```bash
node --test scripts/verify-hydrogen/proxy.test.ts
```
