# Architecture and benchmarks

This page describes how Archway Commerce isolates tenants, prices carts, sandboxes third-party code and serves Shopify-shaped GraphQL. Every mechanism links to the file that implements it. The last section lists measured numbers with their conditions and the commands that reproduce them.

For a comparison with other commerce platforms, see [comparison.md](comparison.md). For release scope, see [ROADMAP.md](../ROADMAP.md).

## Architecture overview

```mermaid
flowchart LR
  Storefront["Storefront (Hydrogen, Astro, Next.js)"] -->|"Storefront GraphQL"| Engine
  Admin["Merchant Admin (Next.js, :3713)"] -->|"Admin REST"| Engine
  Cron["Scheduler (cron)"] -->|"Scheduled jobs"| Engine
  subgraph EngineBox["Engine (app, :4318)"]
    Engine["Node.js HTTP server"]
    Pricing["Pricing engine (engine.wasm)"]
    Host["Function host (host.wasm, wasmi)"]
    Engine --> Pricing
    Engine --> Host
  end
  Engine -->|"commerce_app, forced RLS"| DB[("PostgreSQL 18")]
  Init["Bootstrap (db-init)"] -->|"Migrations, RLS policies, role grants"| DB
```

Docker Compose runs five services from `docker-compose.yml`.

| Service | Image | Role |
| --- | --- | --- |
| `db` | `postgres:18` | Catalog, carts, orders, inventory, governance audit log, outbox and webhook queues, encrypted shop settings |
| `db-init` | engine image | Runs once as the owner role. Applies migrations, forces tenant RLS, provisions `commerce_app` and revokes `PUBLIC` access |
| `app` | engine image (`Dockerfile`) | Storefront GraphQL, Admin GraphQL, Admin REST, hosted checkout, webhooks and Wasm functions (`src/server.ts`) |
| `admin` | admin image (`apps/admin/Dockerfile`) | Next.js merchant admin that calls the engine's Admin REST API |
| `cron` | engine image | Checkout sweep, webhook and email delivery, bulk operations, scheduled publishing, backups and reconciliation (`scripts/docker-cron.ts`) |

## Database and forced tenant isolation

Tenant isolation is a database property, not a convention in application code.

### Policies

`db/activation/tenant_rls.sql` selects every table in the `base` schema whose name starts with `cm__` and that has an `org_id uuid` column, minus a short list of global tables such as `cm__shops` and `cm__schema_migrations`. For each table it runs `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY` and creates one policy.

```sql
CREATE POLICY tenant_org ON base.<table>
  USING (org_id = (SELECT base.archway_org_id()))
  WITH CHECK (org_id = (SELECT base.archway_org_id()))
```

`base.archway_org_id()` is a `STABLE` SQL function that returns `current_setting('app.org_id', true)` as a `uuid`. Wrapping it in a scalar subquery lets the PostgreSQL 18 planner evaluate it once per statement as an InitPlan instead of once per row. `FORCE` applies the policy to the table owner as well. An unbound session sees zero rows and cannot insert any. See [database.md](database.md) for the helper semantics and the activation lifecycle.

### Runtime role

The engine connects as `commerce_app`, a `NOSUPERUSER NOBYPASSRLS` login that does not own the tables. With `ARCHWAY_REQUIRE_TENANT_RLS=1`, which both Compose files set, `assertTenantRlsPosture()` in `src/db/org-scope.ts` refuses to boot unless the current login neither is a superuser nor bypasses RLS, and unless every discovered tenant table has both `relrowsecurity` and `relforcerowsecurity` set.

### Binding the org per transaction

`src/db/org-scope.ts` tracks the current org in an `AsyncLocalStorage` cell. Routes call `bindOrg()` once they authenticate a credential. A request that tries to bind a second org throws.

- `withTx()` in `src/db/client.ts` sends `set_config('app.org_id', org, true)` with the transaction's `BEGIN`, in the same round trip, together with `statement_timeout`, `lock_timeout` and `idle_in_transaction_session_timeout`. The `true` argument scopes each setting to the transaction, so a pooled PgBouncer connection never carries an org into the next request.
- `withReadOnlyOrgTx()` batches a burst of reads into one `BEGIN READ ONLY` that binds the org once. Writes never join the read transaction, and no transaction stays open between bursts.
- Both helpers serialize statements on a `pg` client. `src/db/no-concurrent-client-query.test.ts` wraps the client, counts overlapping queries across transaction writes and scoped reads, and asserts zero overlaps and zero `pg` concurrency warnings.

### Secrets

Per-shop secrets such as provider API keys are sealed before they reach the database (`src/shop/secrets.ts`). The deployment key or keyring comes from `ARCHWAY_SECRETS_KEY`. A shop can also get its own data encryption key (`src/shop/shop-keys.ts`), wrapped by the deployment key. Once a shop has one, new secrets are sealed under it. A platform operator can run `cm.shop.keys_destroy` on a disabled shop to destroy its data keys, which leaves every secret sealed under them unreadable (`src/shop/executors.ts`).

### Runtime proof

`scripts/runtime-proof.ts` runs against a live database as the runtime login. It asserts that the login is not privileged, does not own `base.cm__products` and has row security active on it, and that it cannot create a temporary table. It then creates two orgs and checks each of these.

- Each org reads only its own product.
- An `UPDATE` bound to org B on org A's product changes zero rows.
- An unbound `SELECT` returns zero rows.
- Inserting a row for org B while bound to org A, or while unbound, fails with SQLSTATE `42501`.

`./scripts/quickstart.sh` runs this proof on every fresh install.

```sh
docker compose exec -T app node scripts/runtime-proof.ts
```

## Rust and WebAssembly pricing and functions

### Pricing engine

`crates/pricing` holds the cart pricing rules and refund allocation as pure functions over plain data, with money as integer minor units. It compiles to `src/pricing/engine.wasm`. `src/pricing/engine.ts` writes a JSON request into Wasm memory, calls `price_cart` or `allocate_refund`, and converts decimal strings back to `bigint`. The module is compiled on the first call (`new WebAssembly.Module(...)` behind `??=`) and the instance is reused, so importing the server compiles no Wasm.

`src/pricing/engine.test.ts` rebuilds the crate with `scripts/build-pricing-wasm.sh` and fails if the result differs byte for byte from the committed `engine.wasm`. CI always runs this check. Locally it runs when `cargo` is installed.

### Function host

`crates/function-host` embeds the `wasmi` interpreter (`default-features = false`, with `deterministic` enabled) and compiles to `src/functions/host.wasm`. Guest functions run inside that interpreter, which itself runs inside V8.

- Fuel metering caps a call at 11,000,000 instructions for carts up to 200 lines, scaling linearly per 200 lines.
- A `ResourceLimiter` caps linear memory at 10 MiB, the stack at 512 KiB and tables at 10,000 elements (`crates/function-host/src/limits.rs`).
- Each call runs in a pooled `node:worker_threads` worker. A call that exceeds the 500 ms wall-clock timeout is ended with `worker.terminate()` and returns `TIMEOUT` (`src/functions/host.ts`).
- The WASI preview1 layer (`crates/function-host/src/wasi.rs`) exposes stdin, stdout and stderr only. Clock, random and poll calls return `ENOSYS`, and modules that import filesystem or socket calls are refused with `DISALLOWED_IMPORT`.

The host runs all 8 Shopify Functions targets across 5 APIs, listed in `src/functions/targets.ts` and enforced in PostgreSQL by `cm__functions_target_ck`. A failed run is recorded in `base.cm__function_runs` and skipped, so checkout continues. [functions.md](functions.md#resource-limits-and-fault-isolation) lists every limit and error code. `src/functions/host-wasm.test.ts` applies the same byte-match check to `host.wasm` as the pricing test applies to `engine.wasm`.

## Zero-marketplace GitHub-repo apps

A shop owner can install an `archway.app.v1` app from a GitHub repository or an HTTPS manifest URL with no marketplace or partner review (`src/apps/manifest.ts`, `src/apps/source-resolver.ts`, `src/apps/source-install.ts`, `db/0900_github_source_apps.sql`).

- The resolver turns a branch or tag into its 40-character commit SHA before it downloads `archway-app.json` or any artifact, and every Wasm or pixel artifact must match the `sha256` the manifest declares.
- `POST /admin/v1/orgs/:orgId/apps/inspect-source` is a dry run. With an `appId` it returns the capability diff between the installed version and the new one (`diffUpgrade` in `src/apps/manifest.ts`, called from `src/apps/source-install.ts`). An install can pin `expectedSha` and `expectedManifestSha256`.
- Installed functions start disabled and pixels start disconnected unless the owner opts in.
- Uninstall runs `cm.app.uninstall`, revokes the app's tokens and removes its functions, checkout blocks, custom pixels and webhook subscriptions in one transaction.
- An app addresses its own metafields as `$app:<key>`. `src/apps/metafield-namespace.ts` rewrites that to `app--<id>--<key>` and refuses another app's reserved namespace.

Manifests accept all 8 targets defined in `src/apps/manifest.ts`; the 4 app-bound targets (`cart.transform.run`, `cart.validations.generate.run`, `cart.delivery-options.transform.run` and `cart.payment-methods.transform.run`) start disabled until registered. See [apps.md](apps.md#github-repo-apps-archwayappv1) for the manifest schema.

## Shopify `2026-10` wire compatibility and constant-query GraphQL

### Version window

`src/http/api-version.ts` accepts every Shopify API version from `2026-01` to `2026-10`, serves all of them with `2026-10` behavior and returns `X-Shopify-API-Version: 2026-10`. Any other version returns HTTP `404` with `UNSUPPORTED_API_VERSION`. The schemas are committed as SDL (`src/admin-graphql/schema.graphql`, `src/storefront.schema.graphql`, `src/customer/customer-account.schema.graphql`). `scripts/compare-shopify-operations.ts` diffs them against Shopify introspection JSON. See [shopify-compatibility.md](shopify-compatibility.md).

### Batching

Admin GraphQL list resolvers load each child relation for the whole page in one query instead of once per parent. `src/admin-graphql/query-batching.test.ts` counts the SQL statements for `first: 20` and `first: 50`, asserts that the counts are equal and asserts an upper bound. Page size does not change the number of round trips. All reads for one Admin GraphQL request run inside read-only org transactions on the `NOSUPERUSER NOBYPASSRLS` role.

The Admin GraphQL schema module is imported on the first Admin GraphQL request (`loadSchemaModule` in `src/admin-graphql/routes.ts`), and a test in `src/admin-graphql/query-batching.test.ts` asserts that importing `routes.ts` does not load `schema.ts` or `queries.ts`.

## Governance and agentic commerce

Every governed admin write goes through the `Governance` port in `src/governance/port.ts`. The default `standalone` adapter decides each action locally from `src/governance/policy.ts` and per-shop overrides in `base.cm__gov_policy`. Actions that need a human return `pending_approval` and wait for an approver. An optional adapter delegates decisions to an external service ([base-layer-port.md](base-layer-port.md)).

`@archway-ai/mcp` exposes governed shop actions and reads over stdio or Streamable HTTP. The full server lists about 360 tools. `--toolsets core` lists fewer than 45 for catalog, inventory, orders, refunds, returns, customers, discounts, metrics and approvals ([packages/mcp/README.md](../packages/mcp/README.md)).

On the shopper side the engine serves UCP over MCP at `/api/ucp/mcp` ([ucp.md](ucp.md)) and ACP over REST at `/api/acp/checkout_sessions` with discovery at `/.well-known/acp.json` ([acp.md](acp.md)). Storefront GraphQL, UCP and ACP share one catalog, one pricing engine and one checkout core.

## Measured benchmarks

Each number below lists its hardware, the run count and a command to reproduce it. Single runs (`n=1`) are observations, not distributions.

| Measurement | Result | Runs | Conditions |
| --- | --- | --- | --- |
| `./scripts/quickstart.sh --prebuilt` (warm `postgres:18`) | 19.9 s | 1 | Apple Silicon, `v0.1.0-beta.14` (`bf4920d6`, 2027-01-02), prebuilt `linux/arm64` GHCR app and admin pull with **warm local `postgres:18` image**, empty volume through PostgreSQL 18 migrations, forced tenant RLS proof, `mock.shop` seed, and owner key mint |
| Live strict tour with refund (`node examples/tour.ts --strict --refund`) | 1.40 s cold, 0.66 s warm | 1 each | Apple Silicon, `v0.1.0-beta.14` (`bf4920d6`, 2027-01-02), against the prebuilt Docker stack with PostgreSQL 18 forced tenant RLS; discovery, `/ready`, catalog, cart with `WELCOME10` and `DEMO-GIFT-CARD-2026`, `GET` zero-due review, `POST` confirm, `/orders/thanks`, Admin GraphQL `PAID` check, and `refundCreate` to `REFUNDED` |
| Zero-warning stack check (`pnpm doctor --demo`) | 123 ms | 1 | Apple Silicon, `v0.1.0-beta.14` (`bf4920d6`, 2027-01-02), against the running prebuilt Docker stack; checks Node 26, `.env`, `/health`, `/ready`, `/playground`, version match, and admin `/api/health` |
| Database-only fresh bootstrap (`bootstrapRuntimeDatabase`) | 13.4 s | 1 | 8-vCPU Linux 6.12 x86_64, local PostgreSQL 18.7 under concurrent test load; core and loyalty migrations, forced RLS activation, and runtime role setup (excludes image pull, seed, and app start) |
| Host-engine live tour without refund (`node examples/tour.ts --strict`) | Median 0.38 s, range 0.34 to 0.51 s (0.72 s first cold run) | 5 | 12-core Apple Silicon, Node.js `v26.14.0`, host engine with PostgreSQL 18 forced tenant RLS; discovery, `/ready`, Storefront catalog, cart with `WELCOME10` and `DEMO-GIFT-CARD-2026`, `GET` zero-due review, explicit `POST` confirmation to `/orders/thanks`, and Admin GraphQL `PAID` order read (5 of 5 passing, bound by sequential HTTP and PostgreSQL round trips plus Node process startup) |
| Engine image size | 347 MB on disk, 81.7 MB compressed content | 1 | Multi-stage build, `node:26-alpine` runtime stage (`Dockerfile`) |
| Admin image size | 308 MB on disk, 74.7 MB compressed content | 1 | Multi-stage build, `node:26-alpine` runtime stage (`apps/admin/Dockerfile`) |
| Engine container cold module import | Median 992.5 ms, range 882.0 to 1,178.9 ms | 5 | Apple Silicon, Docker Desktop. No Admin GraphQL schema load and no Wasm compilation at import |
| `products(first: 50)` | 15 SQL queries, equal to `first: 20` | 1 | Apple Silicon, PostgreSQL 18.7, `src/admin-graphql/query-batching.test.ts` |
| `orders(first: 50)` with the full selection | 21 SQL queries, equal to `first: 20` | 1 | Same |
| `customers(first: 50)` | 5 SQL queries, equal to `first: 20` | 1 | Same |
| `node scripts/run-guardrails.ts`, warm cache | Median 176 ms, range 174 to 190 ms, 5 of 5 checks passing | 5 | Apple Silicon, Node.js 26.15. The first run after a cache clear took 2.45 s of wall time |

SQL query counts are deterministic for a given schema and seed, so one run is enough to establish them.

### Startup timing breakdown

The `19.9 s` (`n=1`) quickstart observation measured a prebuilt `--prebuilt` run on Apple Silicon at `v0.1.0-beta.14` (`bf4920d6`, 2027-01-02) with a **warm local `postgres:18` image**. Do not treat that number as a cold-cache or from-source build time. Separate startup stages have different limiters.

| Stage | Measured or expected timing | Primary limiter |
| --- | --- | --- |
| Cold image pull (all images uncached) | Longer than `19.9 s` (varies with bandwidth) | Network download and decompression of `postgres:18`, engine (`81.7 MB` compressed), and admin (`74.7 MB` compressed). The `19.9 s` run already had `postgres:18` cached locally. |
| Local source build (`./scripts/quickstart.sh` without `--prebuilt`) | Several minutes on a cold BuildKit cache | `pnpm install` and Next.js production build inside `Dockerfile` and `apps/admin/Dockerfile`. Not included in `--prebuilt`. |
| Empty-volume migration and RLS bootstrap (`db-init`) | `13.4 s` (`13.388 s`, `n=1`, Linux x86_64, PG 18.7) | Applying all numbered core and loyalty SQL migrations, forced tenant RLS policies, and `commerce_app` grants on a new database volume. |
| Prebuilt quickstart with warm `postgres:18` (`./scripts/quickstart.sh --prebuilt`) | `19.9 s` (`n=1`, Apple Silicon, `v0.1.0-beta.14`, `bf4920d6`, 2027-01-02) | Prebuilt `linux/arm64` GHCR app and admin pull, empty-volume `db-init`, `mock.shop` seed, `scripts/runtime-proof.ts`, and owner key mint. |
| Warm boot (`docker compose up -d` on an existing migrated volume) | A few seconds | PostgreSQL readiness plus engine module import (median `992.5 ms`, range `882.0` to `1,178.9 ms`, `n=5`). Skips pulls, migrations, and seeding. |

### Reproduce

Quickstart timing from an empty volume.

```sh
docker compose -f docker-compose.prebuilt.yml down -v
time ./scripts/quickstart.sh --prebuilt
```

Live strict tour with refund and zero-warning doctor check against the running quickstart stack.

```sh
printf 'Paste the owner key printed by quickstart and press Enter: '
IFS= read -rs ARCHWAY_OWNER_KEY </dev/tty
printf '\n'
export ARCHWAY_OWNER_KEY
time node examples/tour.ts --strict --refund
time pnpm doctor --demo
```

Image sizes after a local build:

```sh
docker compose build app admin
docker image ls archway-commerce:local
docker image ls archway-commerce-admin:local
```

Engine cold module import, run five times:

```sh
for i in 1 2 3 4 5; do
  docker run --rm archway-commerce:local node -e '
    const t = performance.now();
    import("./src/server.ts").then(() => console.log((performance.now() - t).toFixed(1), "ms"));
  '
done
```

Admin GraphQL SQL batching against a local PostgreSQL 18 server. The test creates and drops its own databases next to the one in `DATABASE_URL`, and prints the counts as `dataQueries` diagnostics.

```sh
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_dev \
  node --test --test-reporter=spec src/admin-graphql/query-batching.test.ts
```

Repository guardrails:

```sh
node scripts/run-guardrails.ts
```
