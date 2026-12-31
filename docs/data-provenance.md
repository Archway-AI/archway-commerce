# Data provenance

This document records the provenance of the committed GraphQL schemas and every tracked file under `conformance/`. Classifications are `MIT-licensed upstream` or `synthetic` (written in this repository). Zero `UNKNOWN`-license artifacts remain in this repository.

Recorded Shopify conformance fixtures (groups G9 through G14, 218 files) and the archived upstream GraphQL introspection JSON snapshots (`admin-graphql/admin.schema.json`, `storefront/storefront.schema.json`, `customer-account/customer-account.schema.json`) live in the private companion oracle repository `archway-commerce-oracle`. Point `ARCHWAY_ORACLE_DIR` at a local checkout of that repository to run the recorded Shopify conformance suites (`pnpm conformance -- --require-oracle`, `pnpm conformance:events -- --require-oracle`, and full `conformance/cart/flow.ts`).

## GraphQL schemas

| Artifact | Provenance |
| --- | --- |
| `src/admin-graphql/schema.graphql` | Zero-description, zero-deprecation-prose GraphQL SDL wire contract pruned to Archway's implemented Admin GraphQL subset by `scripts/generate-admin-graphql-schema.ts` (enforced by `scripts/oss-hygiene.test.ts`). The upstream introspection snapshot is kept in private `archway-commerce-oracle`. |
| `src/storefront.schema.graphql` | `MIT-licensed upstream` zero-prose GraphQL SDL derived from `@shopify/hydrogen` `2026.10.2` (MIT License, Copyright 2023-present, Shopify Inc., see `THIRD_PARTY_NOTICES.md`), converted by `scripts/generate-hydrogen-schemas.ts` with all upstream doc and deprecation prose removed. The original JSON introspection snapshot is archived in private `archway-commerce-oracle`. |
| `src/customer/customer-account.schema.graphql` | `MIT-licensed upstream` zero-prose GraphQL SDL derived from `@shopify/hydrogen` `2026.10.2` (MIT License, Copyright 2023-present, Shopify Inc., see `THIRD_PARTY_NOTICES.md`), converted by `scripts/generate-hydrogen-schemas.ts` with all upstream doc and deprecation prose removed. The original JSON introspection snapshot is archived in private `archway-commerce-oracle`. |

## Webhook samples and demo images

| Artifact | Provenance |
| --- | --- |
| `src/events/shopify/samples.ts` | `synthetic`. The keys and JSON types are Shopify's webhook wire contract. Every value is a placeholder written in this repository. |
| Demo image URLs (`scripts/lib/cloudinary-map.ts`, `src/storage/demo-placeholder.ts`) | `synthetic`. When `ARCHWAY_PUBLIC_URL` is set and no hosted mapping is configured, seeds point demo images to the built-in `GET /media/demo/:folder/:slug` route (`src/storage/demo-placeholder.ts`), which renders deterministic zero-I/O SVG placeholders (`Content-Security-Policy: default-src 'none'; sandbox`). When `ARCHWAY_PUBLIC_URL` is unset, seeds fall back to synthetic `https://media.archway.example/demo/...` URLs. An optional hosted-image mapping lives outside this repository (or in private `archway-commerce-oracle`). |

## Conformance families (111 tracked files)

Count regenerated with `git ls-files conformance | wc -l`.

Per-file evidence for `conformance/` is in [conformance/PROVENANCE.md](../conformance/PROVENANCE.md).

| Family | Files | Provenance |
| --- | ---: | --- |
| `conformance/` root (`COVERAGE.md`, `PROVENANCE.md`, `cases.json`, runners) | 8 | `synthetic` (written in this repository). |
| `conformance/storefront-queries.json` (G3b) | 1 | `MIT-licensed upstream` GraphQL query documents from `vercel/shop` and `@shopify/hydrogen` (MIT License, see `THIRD_PARTY_NOTICES.md`) paired with our synthetic/demo request variables, with zero recorded responses, recorded cart IDs/keys, or CDN URLs. |
| `conformance/lib/` | 7 | `synthetic` (comparison, normalization, oracle resolution, and allowance helpers written in this repository). |
| `conformance/admin-graphql/` | 2 | `synthetic` (contract runners written in this repository using `@shopify/admin-api-client`, MIT License). |
| `conformance/cart/` | 3 | `synthetic` (cart replay runner, local server, and gift card fixture generator written in this repository. Gift card mutation shapes follow `@shopify/hydrogen`, MIT License). |
| `conformance/fulfillment/` | 1 | `synthetic` (`departures.json` test manifest written in this repository). |
| `conformance/discovery/` (`10` JSON fixtures, `2` SQL files) | 12 | `synthetic` (hand-written in this repository against `setup.sql` using public Storefront API field shapes. Two filter fixtures follow filter IDs and labels from a public Shopify community post). |
| `conformance/subscriptions/` (`2` JSON fixtures, `2` SQL files) | 4 | `synthetic` (hand-written in this repository against `setup.sql` using public Storefront API selling-plan shapes). |
| `conformance/acp/` (`5` JSON fixtures, `3` code and doc files) | 8 | `synthetic` (hand-written in this repository against the public Agentic Commerce Protocol `2026-04-17` OpenAPI and JSON Schema specifications). |
| `conformance/ucp/` (`21` JSON fixtures, `3` code and doc files) | 24 | `synthetic` (hand-written subset matchers written in this repository from UCP `2026-08-25` and Shopify agent MCP field lists, with no verbatim copied example bodies). |
| `conformance/customer-account/` (`2` scripts, `4` synthetic fixtures `20` to `23`) | 6 | `synthetic` (written in this repository from RFC 7517, OIDC discovery shape, and Customer Account schema. The generator `build-fixtures.py` embeds the `vercel/shop` and `Shopify/hydrogen` query documents listed below). |
| `conformance/customer-account/fixtures/` (`02`, `05`, `07`, `10`, `12`, `14`, `16`, `18`) | 8 | `MIT-licensed upstream` queries copied from `Shopify/hydrogen` (`2026-04` skeleton template, MIT License) with `synthetic` hand-written responses. |
| `conformance/customer-account/fixtures/` (`01`, `03`, `04`, `06`, `08`, `09`, `11`, `13`, `15`, `17`, `19`) | 11 | `MIT-licensed upstream` queries copied from `vercel/shop` (MIT License per its upstream `LICENSE`, read on 2026-12-14, see `THIRD_PARTY_NOTICES.md`) with `synthetic` hand-written responses. |
| `conformance/fixtures/` (G8) | 7 | `synthetic` gift card fixtures using mutation and query shapes from `@shopify/hydrogen` (MIT). |
| `conformance/events/` (runners, docs, `lib/`, `subscriber-fixtures/`) | 9 | `synthetic`. `documents.ts` includes `HydrogenCartFragment` from `@shopify/hydrogen` (MIT). |

## Private companion oracle

Recorded Shopify response fixtures (`G9` through `G14`) and the three upstream JSON introspection snapshots (`admin.schema.json`, `storefront.schema.json`, `customer-account.schema.json`) are excluded from this repository and enforced absent by `scripts/oss-hygiene.ts`. Run `node scripts/conformance-provenance.ts --check` to verify `conformance/PROVENANCE.md` matches tracked files.

## Release gate

Run `pnpm check:cleanroom --require-gitleaks` on the commit you plan to publish. This check is required before every public release. It squashes the commit into a temporary repository and fails if that repository has an OSS hygiene violation, a `*.schema.json` file, prose in one of the three GraphQL schemas, a `G9` to `G14` fixture, an archived capture tool or a secret. It also verifies `conformance/PROVENANCE.md` against the history of that commit. See [CONTRIBUTING.md](../CONTRIBUTING.md#check-files-intended-for-redistribution) for its options.

## Running companion oracle CI

Save this workflow in the private `archway-commerce-oracle` repository. Set repository variables `COMMERCE_REPOSITORY` (owner/repository) and `COMMERCE_SHA` (a reviewed full commit SHA). For a private engine repository, set `COMMERCE_READ_TOKEN` to a token with read access to its contents. Each job seeds its own disposable database. The Storefront seed needs network access to mock.shop.

```yaml
name: Companion oracle
on:
  workflow_dispatch:
  push:
    branches: [main]
permissions:
  contents: read

jobs:
  conformance:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        suite: [storefront, events]
    services:
      postgres:
        image: postgres:18
        env:
          POSTGRES_PASSWORD: dev
        ports: ["5432:5432"]
        options: --health-cmd "pg_isready -U postgres" --health-interval 5s --health-retries 10
    defaults:
      run:
        working-directory: commerce
    steps:
      - uses: actions/checkout@v7
        with:
          path: oracle
          persist-credentials: false
      - name: Require a pinned engine revision
        working-directory: oracle
        env:
          ENGINE_SHA: ${{ vars.COMMERCE_SHA }}
        run: '[[ "$ENGINE_SHA" =~ ^[[:xdigit:]]{40}$ ]]'
      - uses: actions/checkout@v7
        with:
          repository: ${{ vars.COMMERCE_REPOSITORY }}
          ref: ${{ vars.COMMERCE_SHA }}
          token: ${{ secrets.COMMERCE_READ_TOKEN || github.token }}
          path: commerce
          persist-credentials: false
      - uses: pnpm/action-setup@v6
        with:
          package_json_file: commerce/package.json
      - uses: actions/setup-node@v7
        with:
          node-version-file: commerce/.nvmrc
      - run: pnpm install --frozen-lockfile --filter @archway-ai/commerce
      - name: Replay recorded fixtures
        env:
          ARCHWAY_ORACLE_DIR: ${{ github.workspace }}/oracle
          PG_CONTAINER: ${{ job.services.postgres.id }}
          DATABASE_URL: postgres://postgres:dev@127.0.0.1:5432/commerce_ci
          PORT: "4318"
          CONFORMANCE_URL: http://127.0.0.1:4318
        run: |
          sh scripts/db-reset.sh commerce_ci
          if [ "${{ matrix.suite }}" = storefront ]; then
            pnpm seed
          fi
          ARCHWAY_PUBLIC_URL="$CONFORMANCE_URL" node src/server.ts &
          server=$!
          trap 'kill "$server" 2>/dev/null || true' EXIT
          curl -fsS --retry-connrefused --retry 30 --retry-delay 1 "$CONFORMANCE_URL/health"
          if [ "${{ matrix.suite }}" = events ]; then
            ENGINE_URL="$CONFORMANCE_URL" node scripts/shopify-events/seed-engine.ts
            pnpm conformance:events -- --require-oracle
          else
            pnpm conformance -- --require-oracle
          fi
```
