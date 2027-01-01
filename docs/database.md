# Database Architecture

Archway Commerce runs on **PostgreSQL 18** with database objects in schema `base`. Commerce uses the `cm__` prefix for module tables. The shared `base.orgs` table and `base.archway_org_id()` helper sit outside that convention.

## Namespace and Multi-Tenant Key Architecture

- **Schema & table prefix:** Commerce module tables use the `base.cm__*` naming convention (core tables from `db/0001_core.sql` onward, installed module tables under `base.cm__mod_<module>_*`, and the migration ledger `base.cm__schema_migrations`).
- **Tenant-leading composite keys:** Tenant-scoped tables carry `org_id uuid NOT NULL` as the leading key column in primary keys, unique constraints, and composite foreign keys (`PRIMARY KEY (org_id, id)` and `FOREIGN KEY (org_id, <ref_id>) REFERENCES base.cm__<target> (org_id, id)`). Leading `org_id` guarantees tenant-local index locality and prevents cross-tenant foreign-key references even where PostgreSQL referential integrity checks bypass row-level security.
- **Explicit non-tenant exceptions (no RLS):**
  - `base.orgs` — standalone global organization directory owned by the migrator. The runtime login has `SELECT, INSERT, UPDATE, DELETE`.
  - `base.cm__shops` — shop directory used for pre-org authentication, platform listing, and cron enumeration.
  - `base.cm__schema_migrations` — global SHA-256 migration ledger.
  - `base.cm__reconcile_schedule` and `base.cm__shop_cron_schedule` — cross-shop cron rotation tables read and written by unbound dispatchers.
- **Platform catalog table:** `base.cm__platform_apps` has no `org_id` column and uses forced RLS policies allowing any session to read, only the platform org (`00000000-0000-8000-8000-000000000001`) to insert or update, and no runtime role to delete.
- **Self-documenting catalog:** Every `base.cm__*` table carries a `COMMENT ON TABLE` entry (applied forward-only in `db/0944_rls_org_helper_and_table_comments.sql` and `examples/loyalty/migrations/0004_table_comments.sql`) and verified in CI.

## Append-Only Migration History (`0000`–`0944+`)

- **Immutable SHA-256 history:** Numbered migrations in `db/NNNN_name.sql` (`0000_scratch_core.sql` through `0944_rls_org_helper_and_table_comments.sql` and above) and installed module directories (`examples/loyalty/migrations/0001`–`0004`) are strictly append-only. `scripts/lib/migrate.ts` hashes each file's exact bytes with SHA-256 into `base.cm__schema_migrations` and refuses edited historical files, out-of-order numbers, or missing applied files.
- **Lock-safe DDL:** Migrations above `0793` enforce a bounded `lock_timeout` (`<= 10s`, typically `5s`), `CREATE INDEX CONCURRENTLY` under `-- migrate: no-transaction`, `ADD CONSTRAINT ... NOT VALID` followed by separate `VALIDATE CONSTRAINT`, and expand-contract compatibility (verified by `scripts/check-migration-safety.ts` and `scripts/check-migration-order.ts`).
- See [docs/migrations.md](migrations.md) for deployment procedures, `--dry-run`, `--adopt-existing`, and replay contracts.

## Tenant Row-Level Security and `base.archway_org_id()`

### Helper Function Semantics

Migration `db/0944_rls_org_helper_and_table_comments.sql` defines the canonical PostgreSQL 18 tenant scope helper:

```sql
CREATE OR REPLACE FUNCTION base.archway_org_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $$
  SELECT nullif(pg_catalog.current_setting('app.org_id', true), '')::uuid;
$$;
```

- **`STABLE`:** Re-evaluated per statement so sequential `SET LOCAL` values inside one transaction or prepared statement remain accurate, while allowing PostgreSQL 18 to hoist `(SELECT base.archway_org_id())` into a per-statement `InitPlan` whose evaluation count is independent of row count.
- **`SECURITY INVOKER` + `SET search_path = pg_catalog`:** Runs with the caller's privileges and an explicit catalog search path.
- **`PARALLEL RESTRICTED`:** Executes safely on the leader backend where transaction-local GUCs live.
- **Fail-closed semantics:** Returns `NULL` when `app.org_id` is unset or empty (excluding all rows under `org_id = ...`), and raises SQLSTATE `22P02` on malformed non-empty UUIDs.

### Policy Form and Activation Lifecycle

Every tenant table enforces forced row-level security with a single permissive policy named `tenant_org`:

```sql
ALTER TABLE ONLY base.cm__<table_name> ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY base.cm__<table_name> FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_org ON base.cm__<table_name>
  USING (org_id = (SELECT base.archway_org_id()))
  WITH CHECK (org_id = (SELECT base.archway_org_id()));
```

- **Transaction-local binding:** Application queries run through `TenantPool` / `TenantClient` (`src/db/org-scope.ts`), which binds `set_config('app.org_id', orgId, true)` inside explicit transactions (`withOrg`, `bindOrg`, `withTx`, `readOnlyScope`). Transaction-local binding ensures compatibility with PgBouncer transaction pooling and single-backend connection reuse across commits, rollbacks, and savepoints.
- **Activation scripts (run as migrator/owner role on a direct connection):**
  1. `db/activation/tenant_rls.sql` — idempotently ensures `base.archway_org_id()` exists and forces `tenant_org` and `cm__platform_apps` policies using `(SELECT base.archway_org_id())`. Re-running `tenant_rls.sql` preserves the helper policies and never downgrades to raw `current_setting`.
  2. `db/activation/grant_app_role.sql` — grants `EXECUTE` on `base.archway_org_id()`, pre-org lookups, and helpers, grants `SELECT` on security-invoker reporting views, and applies table-level least-privilege revocations for each serving role.
  3. `db/activation/revoke_public_lookups.sql` — revokes `EXECUTE` from `PUBLIC` on all `SECURITY DEFINER` pre-org and system lookup functions.
  4. `db/activation/rollback_tenant_rls.sql` — disables tenant RLS and restores only previously public lookups if rolling back activation.

## Least-Privilege Runtime Role and Privilege Manifest

Because `db/schema.sql` is dumped with `--no-owner --no-privileges` for environment portability, **ownership, runtime roles, and grants are explicitly defined here and certified by live PostgreSQL 18 tests** (`scripts/db-bootstrap-runtime.test.ts`, `scripts/lib/migrate-runtime-role.test.ts`, `src/db/tenant-rls.test.ts`, `src/db/console-dek-grants.test.ts`, and `scripts/check-tenant-rls-money.ts`).

### Role Separation

| Role | Attributes | Purpose |
| --- | --- | --- |
| Migrator / owner (`postgres` in Docker Compose; dedicated migrator login in managed Postgres) | Owns schema `base` and all objects; superuser or `BYPASSRLS` | Runs `scripts/db-migrate-remote.ts`, `scripts/db-bootstrap-runtime.ts`, and `db/activation/*.sql` over a direct (`DATABASE_URL_UNPOOLED`) connection |
| Runtime app role (`commerce_app` in Docker Compose) | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS` | Runs the `app` server, `seed-mockshop.ts`, and `gov-keys.ts` with `ARCHWAY_REQUIRE_TENANT_RLS=1` |

At startup, when `ARCHWAY_REQUIRE_TENANT_RLS=1` (enabled by default in `docker-compose.yml` and `docker-compose.prebuilt.yml`), `assertTenantRlsPosture()` (`src/db/org-scope.ts`) refuses to boot unless `current_user` is `NOSUPERUSER NOBYPASSRLS` and both the explicit required tables (`cm__orders`, `cm__shop_secrets`, `cm__shop_keys`, `cm__console_bindings`, and `cm__platform_apps`) and every dynamically discovered `base.cm__*` tenant table with an `org_id uuid` column (excluding the four global exceptions above) have `relrowsecurity` and `relforcerowsecurity` enabled.

### Runtime Privilege Manifest

`scripts/db-bootstrap-runtime.ts` (invoked automatically by the Compose `db-init` service) and `db/activation/grant_app_role.sql` enforce the following effective grant matrix:

- **Revoked from `PUBLIC`:** `ALL ON DATABASE`, `CREATE ON SCHEMA public`, `ALL ON SCHEMA base`, `ALL ON ALL TABLES IN SCHEMA base`, `ALL ON ALL SEQUENCES IN SCHEMA base`, and `EXECUTE` on all 19 `SECURITY DEFINER` lookups (`16` `base.cm_preorg_*` + `3` system functions: `base.cm_reconcile_shop_order`, `base.cm_gov_outcome_claim`, `base.cm_ops_health`) via `db/activation/revoke_public_lookups.sql`.
- **Database, schema, and sequences (`commerce_app`):** Bootstrap explicitly revokes `TEMP` from the runtime role on each run. The role has only `CONNECT` on the database, `USAGE` on schema `base`, and `USAGE, SELECT` on all sequences in schema `base`.
- **Views (`commerce_app`):** `SELECT` on `base.cm__order_money_entries_v`, `base.cm__finance_payouts_v`, `base.cm__finance_balance_transactions_v`, and `base.cm__payment_acceptance_v` (all `security_invoker = true`).
- **Functions (`commerce_app`):** The runtime role can execute all 88 routines in `base`, including those accessible through `PUBLIC`. It holds 23 direct `EXECUTE` grants on `base.archway_org_id()`, `base.cm_ledger_total_minor`, `base.cm_count_discount_code_use`, `base.cm_lock_discount_code_uses`, and all 19 `SECURITY DEFINER` lookups (`16` `base.cm_preorg_*` + `3` system functions) listed in `db/activation/grant_app_role.sql`.
- **Tables (`commerce_app`):** `SELECT, INSERT, UPDATE, DELETE` on tenant operational tables, tightened with explicit table-level revocations:
  - **Read-only (`SELECT` only):** `base.cm__schema_migrations`.
  - **Append-only (`SELECT, INSERT` only — `UPDATE, DELETE, TRUNCATE` revoked):** `base.cm__shipping_label_ledger`, `base.cm__order_shipping_lines`, `base.cm__return_dispositions`, `base.cm__reverse_delivery_lines`.
  - **Append + bounded column updates (`DELETE, TRUNCATE` revoked, column-scoped `UPDATE`):** `base.cm__subscription_cycle_batches` (`UPDATE (refused_keys)`), `base.cm__reverse_deliveries` (`UPDATE (tracking_number, tracking_url, tracking_company, label_url, label_created_at, label_updated_at, updated_at, version)`).
  - **No hard delete (`DELETE, TRUNCATE` revoked; soft-delete or tombstone only):** `base.cm__platform_apps`, `base.cm__console_bindings`, `base.cm__shop_keys`, `base.cm__shipping_accounts`, `base.cm__privacy_settings`, `base.cm__store_credit_holds`, `base.cm__digital_download_grants`, `base.cm__payment_customizations`, `base.cm__cart_validations`, `base.cm__delivery_customizations`.
  - **Replace-only (`SELECT, INSERT, DELETE` — `UPDATE, TRUNCATE` revoked):** `base.cm__cart_transforms` and `base.cm__market_catalog_exclusions`.

## Privilege catalog and startup timing

`db/privileges.json` records the PostgreSQL 18 bootstrap catalog after installed loyalty migrations and role setup. It includes owners, ACLs, effective runtime rights, RLS flags, routine paths, column grants, and creator defaults. The installed profile has no global or schema-specific entries in `pg_default_acl`. The reader expands direct grants, including column grants and grant options, and checks effective database, schema, table, column, sequence and routine privileges separately.
For an existing installation, set `DATABASE_URL` to the exact target including its user. The URL user identifies the expected owner. Set `ARCHWAY_DB_APP_USER` to the configured runtime login (default `commerce_app`). Run `pnpm db:privileges:check`. It validates the baseline before connecting and compares the supplied database in a single repeatable-read, read-only transaction. It requires PG18 and catalog visibility. An audit login can supply the expected owner with `pnpm db:privileges:check --migrator owner_name`.

For a new isolated CI service, set `DATABASE_URL` to the owner URL for an empty database and provide `ARCHWAY_DB_APP_PASSWORD` through the environment. Run `pnpm db:privileges:setup --expect-db commerce_ci --expect-host 127.0.0.1` with the actual database and host, then run the read-only check. Setup runs the runtime bootstrap, including login reconciliation. Use a dedicated service for the configured login.

To regenerate, run `pnpm db:privileges:write` as a PG18 cluster administrator. It reserves a disposable database and role, bootstraps them, verifies the grant matrix and policies against the activation rules and `db/schema.sql`, then removes the fixtures. Review the diff in `db/privileges.json`.

A database-only fresh bootstrap took 13.388 seconds on 2026-12-28, measured with `performance.now()` around `bootstrapRuntimeDatabase` after creating an empty database, including migrations, loyalty, role setup and activation. The checkout was based on `9849096a5a9d76ae3edd39341f7db37e753a9abe` with this change in progress. The machine was an 8-vCPU Linux 6.12 x86_64 workbench running PostgreSQL 18.7 locally. Other database tests ran concurrently. This is one observation, not a full-stack benchmark; it excludes database creation, seed, build, network pulls and service readiness.

A single measured run (`n=1`) of `./scripts/quickstart.sh --prebuilt` on Apple Silicon with `v0.1.0-beta.6` finished in 37.5 s (37.466 s wall clock), pulling cold `linux/arm64` GHCR images against a warm local `postgres:18` cache from an empty database volume through migrations, RLS bootstrap, `mock.shop` seeding, `scripts/runtime-proof.ts`, and owner key minting. Multi-run paired cold and warm distributions remain open; record cache and network state, versions, seed work, failures, and raw paired runs when adding them.

## Canonical `db/schema.sql` Snapshot

`db/schema.sql` is a deterministic, read-only reference snapshot of schema `base` generated by applying every numbered migration in `db/` and `examples/loyalty/migrations/` followed by `db/activation/tenant_rls.sql` on PostgreSQL 18 and running `pg_dump --schema-only --no-owner --no-privileges --schema=base`.

The snapshot script (`scripts/db-schema-snapshot.ts`) normalizes PostgreSQL 18.x nondeterminism (`\restrict` / `\unrestrict` keys, server/client minor version banners, and PG 18.4 `pg_attver` column attributes) so PostgreSQL 18.4 and 18.7 produce byte-identical output.

### Regenerate and Verify

Point `DATABASE_URL` at a local PostgreSQL 18 admin connection (and set `PG_CONTAINER` if using a `postgres:18` Docker container):

```sh
# Regenerate db/schema.sql after adding a new migration
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce pnpm db:schema:dump

# Verify db/schema.sql matches fresh migrated PostgreSQL 18 with zero drift
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce pnpm db:schema:check
```

`src/db/schema.test.ts` runs the same drift verification automatically on every CI run and fails if a migration lands without updating `db/schema.sql`.
