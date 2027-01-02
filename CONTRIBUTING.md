# Contribute to Archway Commerce

Everyone who takes part follows the [code of conduct](CODE_OF_CONDUCT.md). For setup questions and help, see [SUPPORT.md](SUPPORT.md). To try the engine before you change it, run the [quickstart](README.md#quickstart).

## Codebase map

| Path | Purpose |
| --- | --- |
| `src/` | Commerce engine HTTP server, Storefront, Admin, and Customer Account GraphQL, hosted checkout, payments, governance, and database client. |
| `crates/` | Rust crates compiled to Wasm (`crates/pricing` builds `src/pricing/engine.wasm`; `crates/function-host` builds `src/functions/host.wasm`). |
| `apps/admin/` | Next.js Merchant Admin application (`@archway-ai/commerce-admin`). |
| `packages/cli/` | Standalone `archway` CLI (`@archway/commerce-cli`) for diagnostics, Shopify migration, app inspection, MCP setup, and payment reconciliation. |
| `packages/mcp/` | Governed MCP server (`@archway-ai/mcp`) over stdio and Streamable HTTP. |
| `db/` | Append-only numbered PostgreSQL 18 migrations (`0000` through `0946`), RLS activation SQL, and the canonical schema snapshot. |
| `conformance/` | Public reference suite plus Storefront, Customer Account, Admin GraphQL, UCP, ACP, and event conformance runners. |
| `examples/` | Runnable Node 26 workflows including `tour.ts`, webhook loop, partial refund, Shopify import rehearsal, MCP configs, and the loyalty module. |

## Set up and run tests

Use the Node.js version in [`.nvmrc`](.nvmrc) and pnpm. Install the locked dependencies from the repository root.

```sh
pnpm install --frozen-lockfile
```

Set `DATABASE_URL` to a local PostgreSQL test server. Use a login with permission to create databases. The test runner creates and drops test databases beside the database named in the URL. Tests that seed the demo catalog use `mock.shop` unless you provide a saved `MOCKSHOP_SNAPSHOT`.

```sh
pnpm test
pnpm test src/orders/orders.test.ts
pnpm test --shard 2/4
pnpm typecheck
```

Use `TEST_CONCURRENCY` to limit how many files run in parallel. See the [test runner guide](docs/testing.md) for filters, offline seed data, and database setup.

Run the guardrails before you open a pull request. CI runs the same checks.

```sh
pnpm check:guardrails
```

They cover migration lock safety, `SECURITY DEFINER` grants, environment variable classification, raw request origins, money arithmetic and OSS hygiene. A failure names the rule and the file.

With a local stack running, `pnpm doctor` checks Node, `.env`, the engine's `/health` and `/ready`, and the admin app. Run it first when a local test or the admin app cannot reach the engine.

## Change money code

Keep amounts in integer minor units and do arithmetic on them with the helpers in `src/money/`. `node scripts/check-money-arithmetic.ts` rejects new arithmetic outside that module; when your change removes a finding, run it with `--update` to lower the baseline.

## Change the database

Treat migrations in `db/` as append-only: the runner checksums the whole file, comments included, and rejects a change to an applied one. Update `src/db/schema.ts` when columns change and make the new migration safe to replay.

Run `node scripts/check-migration-order.ts origin/main` (replace `origin/main` with your target base branch or commit). Follow the [migration guide](docs/migrations.md#check-a-migration-before-review) for schema and replay checks.

## Run the admin app

Start the engine and seed the demo shop with the [quickstart](README.md#quickstart). The root `pnpm install --frozen-lockfile` command already installs the admin workspace dependencies.

The Docker Compose `admin` service binds `127.0.0.1:3713` by default. Stop it before running the local dev server on port `3713`, then start `pnpm dev:admin` from the repository root (`COMMERCE_ENGINE_URL` defaults to `http://127.0.0.1:4318`, and `ADMIN_SESSION_SECRET` falls back to a local development key outside production).

```sh
docker compose -f docker-compose.prebuilt.yml stop admin
ADMIN_COOKIE_INSECURE=1 pnpm dev:admin
```

For a local-build Compose stack, run `docker compose stop admin` instead. To keep the Docker `admin` container running on `3713`, run `ADMIN_COOKIE_INSECURE=1 ADMIN_BASE_URL=http://127.0.0.1:3714 pnpm dev:admin -- --port 3714`.

Open `http://127.0.0.1:3713/sign-in` and sign in with the `cmk_...` owner key minted by the [quickstart](README.md#quickstart) so both reads and writes work. `ARCHWAY_ADMIN_TOKEN` from `.env` is read-only and works only through **Using a shared admin token? Specify Org ID**. Use `ADMIN_COOKIE_INSECURE=1` for local HTTP only. An HTTPS deployment requires `ADMIN_COOKIE_INSECURE=0` and its own `ADMIN_SESSION_SECRET`.

From the repository root, run `pnpm admin:typecheck`, `pnpm admin:lint`, and `pnpm admin:test` for changes to the admin app.

## Check files intended for redistribution

Run these checks from the repository root to scan for local paths and other release issues, test the scanner and verify the fixture inventory.

```sh
node scripts/oss-hygiene.ts
node --test scripts/oss-hygiene.test.ts
node scripts/conformance-provenance.ts --check
```

Before each public release, commit your changes and run the clean-room gate. It exports a commit to a temporary repository with a single commit, then checks that export for OSS hygiene, schema prose, files that belong in the private oracle, fixture provenance and secrets. It needs `python3` and the full Git history. It prints a JSON summary and exits 0 only when no check fails.

```sh
pnpm check:cleanroom --require-gitleaks
pnpm check:cleanroom --require-gitleaks --ref HEAD
```

The gate checks `HEAD` unless you pass `--ref`, and it ignores uncommitted changes. For a release, install [gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 and pass `--require-gitleaks`. Without the flag, a machine that has no gitleaks reports the secret scan as `skipped`. CI scans every pull request for secrets with the same version.

Review [data provenance](docs/data-provenance.md) for the schema and conformance fixture inventory (zero `UNKNOWN`-license artifacts remain in this repository). Admin screenshots stay under `apps/admin`. `run-e2e.sh` and `run-e2e-loop1.sh` write to `apps/admin/test-results/shots` by default, and `E2E_SHOTS_DIR` overrides it. The other `run-e2e-*.sh` scripts default to `apps/admin/shots`, and a spec that writes to a folder of its own names it in the spec. The tools that record Shopify events are in the private `archway-commerce-oracle` repository.

## Submit a change

Sign off each commit with `git commit -s`. The sign-off records your agreement to the [Developer Certificate of Origin](https://developercertificate.org/).

Describe the behavior that changes, why it changes, and how you checked it. Include a regression test for a behavior fix when the current tests miss the bug. For changes to an API or migration, update the relevant docs and include the compatibility checks you ran. Include screenshots for visible changes to the admin app. Keep credentials and customer data out of commits and review notes.
