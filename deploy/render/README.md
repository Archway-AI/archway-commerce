# Deploy Archway Commerce on Render

> **Choose a deployment target before starting.**
> - **Single-VPS Caddy (recommended).** Fastest single-sync path with automatic HTTPS, `db-init` role bootstrap, and the built-in `cron` scheduler. See [deploy/vps/README.md](../vps/README.md).
> - **Render Blueprint (this guide).** Requires a two-phase database-first sync, manual role verification and `psql` activation, and manual Render Cron or Worker setup.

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

Choose a permanent shop handle and run `scripts/create-shop.ts` once. Save the response in a secret manager. A replay omits credentials.

```sh
# Inside a private Render Shell on archway-commerce-engine (already holds ARCHWAY_PLATFORM_ADMIN_KEY):
node scripts/create-shop.ts --api-url http://127.0.0.1:4318 --name "First shop" --handle first-shop

# Or from a private workstation against your hosted Render engine HTTPS URL:
export ARCHWAY_PLATFORM_ADMIN_KEY='cmplat_...'
node scripts/create-shop.ts --api-url "https://your-engine.onrender.com" --name "First shop" --handle first-shop
```

On a Docker Compose host, set `ARCHWAY_PLATFORM_ADMIN_KEY` in `.env` and start (or recreate) `app` so the engine enables `/platform/*`, then run the script inside the `app` container:

```sh
docker compose exec -T app node scripts/create-shop.ts --api-url http://127.0.0.1:4318 --name "First shop" --handle first-shop
```

Use the returned `cmk_` staff key (`staffKey`) to sign in to admin. Keep the platform credential separate. See [shop provisioning](../../docs/multi-shop.md#provision-a-shop) and [Day-2 operations](../../docs/self-hosting.md#day-2-operations).

## Run scheduled jobs

Payment recovery, PayPal and Braintree pending-refund polling, checkout hold sweeps, tax sweeps, webhook delivery, email delivery, and outbox sweeps all depend on scheduled calls to the engine's `/internal/*` routes with `Authorization: Bearer $CRON_SECRET`. Do not run a production shop on Render without a scheduler.

### Option 1. Render cron job (`archway-commerce-cron`)

Add this Render cron job service under `services:` in your fork's [deploy/render/render.yaml](render.yaml) after `/health` passes on the engine. It uses the same engine image and runs `node scripts/docker-cron.ts --once`, which calls every route in [vercel.json](../../vercel.json) with `CRON_SECRET`, treats unconfigured optional delivery routes cleanly, and exits non-zero if any scheduled job fails.

```yaml
  - type: cron
    name: archway-commerce-cron
    runtime: image
    image:
      url: ghcr.io/archway-ai/archway-commerce:0.1.0-beta.16
    plan: starter
    schedule: "*/5 * * * *"
    dockerCommand: "node scripts/docker-cron.ts --once"
    envVars:
      - key: NODE_ENV
        value: production
      - key: COMMERCE_API_URL
        sync: false
      - key: CRON_SECRET
        fromService:
          type: web
          name: archway-commerce-engine
          envVarKey: CRON_SECRET
      - key: CRON_TIMEOUT_MS
        value: "55000"
```

Set `COMMERCE_API_URL` to the engine's HTTPS origin (the same value as `ARCHWAY_PUBLIC_URL`), matching the image tag you deployed on `archway-commerce-engine`. Render syncs `CRON_SECRET` automatically from `archway-commerce-engine`.

### Option 2. Continuous background worker for one-minute UTC schedules

If you want one-minute webhook delivery, payment replay, and exact per-route UTC cadences from [vercel.json](../../vercel.json) instead of running every route together every five minutes, deploy a Render background worker instead of the cron job above.

```yaml
  - type: worker
    name: archway-commerce-cron
    runtime: image
    image:
      url: ghcr.io/archway-ai/archway-commerce:0.1.0-beta.16
    plan: starter
    dockerCommand: "node scripts/docker-cron.ts"
    envVars:
      - key: NODE_ENV
        value: production
      - key: COMMERCE_API_URL
        sync: false
      - key: CRON_SECRET
        fromService:
          type: web
          name: archway-commerce-engine
          envVarKey: CRON_SECRET
```

### Critical scheduled routes and smoke check

Both options drive the full route list in [vercel.json](../../vercel.json), including these critical recovery and delivery routes.

| Route | Purpose |
| --- | --- |
| `POST /internal/cron/replay-stripe-events` | Replays failed Stripe webhooks, polls pending PayPal settlement and refund operations (`provider-replay-worker.ts`), and runs scheduled fraud and landed-cost sweeps. |
| `POST /internal/cron/sweep-checkouts` | Releases expired checkout inventory holds, reconciles open Stripe sessions, and runs the scheduled Braintree transaction poller (`pollBraintreeTransactions` in `src/ops/cron.ts`), MIT cycles, and gateway batch sync. |
| `POST /internal/cron/sweep-tax` | Retries pending tax commits and reversals. |
| `POST /internal/cron/reconcile-stripe` | Reconciles Stripe sessions, charges, and refunds against local order records. |
| `POST /internal/webhooks/deliver` | Fans out and delivers signed Shopify-compatible subscriber webhooks. |
| `POST /internal/outbox/deliver` | Delivers storefront revalidation outbox events. |
| `POST /internal/email/deliver` | Sends queued transactional and customer-invitation emails. |

After the first scheduler deploy, verify bearer authentication and response codes from a private shell (never log `CRON_SECRET`).

```sh
curl -fsS -X POST "${COMMERCE_API_URL}/internal/cron/replay-stripe-events" \
  -H "Authorization: Bearer ${CRON_SECRET}"
curl -fsS -X POST "${COMMERCE_API_URL}/internal/cron/sweep-checkouts" \
  -H "Authorization: Bearer ${CRON_SECRET}"
curl -fsS -X POST "${COMMERCE_API_URL}/internal/webhooks/deliver" \
  -H "Authorization: Bearer ${CRON_SECRET}"
```

Check Render logs for `archway-commerce-cron` and confirm JSON lines report `"ok":true` with zero `401` responses.
