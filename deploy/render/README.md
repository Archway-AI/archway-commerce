# Deploy Archway Commerce on Render

The [Blueprint](render.yaml) defines two paid web services and a PostgreSQL 18 database. Prepare the database before you start the engine. Keep owner credentials out of both services.

## Check database access first

Confirm that your provider can supply both [database roles](../../docs/database.md#role-separation) before you buy a plan.

- The migration login owns the schema and needs `BYPASSRLS` or superuser access. The [lookup functions](../../db/0749_rls_lookups.sql) run as their owner and must see rows across shops after you force tenant isolation.
- Ask your database administrator to provision a fresh `commerce_app` login with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`, no memberships and no object ownership.

Do not assume Render grants these privileges. If you cannot get both roles, omit `databases` from your fork and use a compatible external PostgreSQL 18 database named `commerce`, or use the [VPS stack](../vps/README.md). Never disable tenant checks to make startup pass.

## Prepare the database

1. For Render Postgres, keep only the `databases` section of `deploy/render/render.yaml` in your fork for the first sync. Create a Blueprint from that path. Allow only your migration host's public IPv4 address with a `/32` mask in `ipAllowList` for setup. Restore `ipAllowList: []` after verification. For external Postgres, skip this sync.
2. Work from the matching release checkout with Node 26, pnpm and psql. Run `pnpm install --frozen-lockfile`. Load the owner's direct TLS URL into `DATABASE_URL_UNPOOLED` from your secret store. Set `DB_HOST` independently from the provider's connection details. Set `PGSERVICE` to a private psql profile for the same owner and endpoint. Use a password file.
3. Check both roles with `psql -X`. Confirm the owner and database match your target, the owner can bypass RLS and the app has only login enabled.

```sql
SELECT current_database(), current_user, rolname, rolcanlogin, rolsuper,
       rolbypassrls, rolcreatedb, rolcreaterole, rolinherit, rolreplication,
       EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid) AS memberships
FROM pg_roles r WHERE rolname IN (current_user, 'commerce_app');
```

Stop if either role fails these checks. Use the migration runner below. The VPS bootstrapper `scripts/db-bootstrap-runtime.ts` also creates or alters roles, which a managed login might lack permission to do. The Blueprint runs no owner command on deploy.

```sh
node scripts/db-migrate-remote.ts --expect-db commerce --expect-host "${DB_HOST:?Set DB_HOST}" --dry-run
node scripts/db-migrate-remote.ts --expect-db commerce --expect-host "${DB_HOST:?Set DB_HOST}"
```

After migrations succeed, run the following from the repository root as the owner. Keep services offline until all grants and restrictions succeed.

```sh
psql -X -v ON_ERROR_STOP=1 -v app_role=commerce_app <<'SQL'
\i db/activation/tenant_rls.sql
BEGIN;
REVOKE ALL ON DATABASE commerce FROM PUBLIC, commerce_app;
GRANT CONNECT ON DATABASE commerce TO commerce_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA base FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA base FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA base FROM PUBLIC;
GRANT USAGE ON SCHEMA base TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA base TO commerce_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON base.cm__schema_migrations FROM commerce_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA base TO commerce_app;
COMMIT;
\i db/activation/grant_app_role.sql
\i db/activation/revoke_public_lookups.sql
SQL
```

In a separate shell, load the runtime URL into `DATABASE_URL` and run `node scripts/runtime-proof.ts`. Continue only if it exits successfully. Repeat migrations, activation and verification before switching image versions.

## Start the web services

Restore `services` and sync the same Blueprint. For an external database, create the services-only Blueprint now. [Render prompts for unsynced values only on initial creation](https://render.com/docs/blueprint-spec#setting-environment-variables). On an update, expect startup to fail until you set these values under each service's Environment tab and redeploy.

| Service | Variable | Value |
| --- | --- | --- |
| Engine | `DATABASE_URL` | Direct URL for `commerce_app`. Use the internal endpoint for Render Postgres in the same region. |
| Engine | `ARCHWAY_PUBLIC_URL` | Public HTTPS engine origin |
| Engine | `ARCHWAY_SECRETS_KEY` | Output of `openssl rand -base64 32`. Back up this encryption key securely. |
| Engine | `ARCHWAY_PLATFORM_ADMIN_KEY` | Output of `node -p '"cmplat_" + require("node:crypto").randomBytes(32).toString("base64url")'` |
| Admin | `COMMERCE_ENGINE_URL` | Same HTTPS origin as `ARCHWAY_PUBLIC_URL` |
| Admin | `ADMIN_BASE_URL` | Public HTTPS admin origin |

Use the assigned service URLs or your verified custom domains. Render generates the remaining secrets. Check `/health` on the engine and `/api/health` on admin.

## Create the first owner

In a private engine shell, choose a permanent shop handle and run this once. Save the response in a secret manager. A replay omits credentials.

```sh
node --input-type=module <<'JS'
const response = await fetch("http://127.0.0.1:4318/admin/v1/platform/shops", {
  method: "POST",
  headers: {
    authorization: "Bearer " + process.env.ARCHWAY_PLATFORM_ADMIN_KEY,
    "content-type": "application/json",
    "idempotency-key": "create-first-shop"
  },
  body: JSON.stringify({ name: "First shop", handle: "first-shop" })
})
if (!response.ok) throw new Error("Shop creation failed with HTTP " + response.status)
console.log(await response.text())
JS
```

Use the returned `cmk_` staff key (`staffKey`) to sign in to admin. Keep the platform credential separate. See [shop provisioning](../../docs/multi-shop.md#provision-a-shop).

## Run scheduled jobs

Run one continuous background worker from the same engine image with `node scripts/docker-cron.ts`. Set `NODE_ENV=production`, `COMMERCE_API_URL` to the engine HTTPS origin and `CRON_SECRET` to the engine's generated value. The worker reads UTC schedules from [vercel.json](../../vercel.json). Add this worker separately after the health checks pass.
