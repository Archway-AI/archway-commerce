# Self-host Archway Commerce

Use Docker Engine >= 25.0 with BuildKit and Docker Compose >= v2.20.2 (required for healthcheck `start_interval`) to run Archway Commerce on one host. The stack has five services (four long-running plus the one-shot `db-init` bootstrapper).

| Service | Purpose | Address on the host |
| --- | --- | --- |
| `db` | PostgreSQL 18 with a persistent volume | None |
| `db-init` | One-shot migrator & least-privilege bootstrapper (runs as `postgres`, forces tenant RLS, provisions `commerce_app`, revokes `PUBLIC`) | None |
| `app` | Commerce engine (connects as `NOSUPERUSER NOBYPASSRLS` `commerce_app` with `ARCHWAY_REQUIRE_TENANT_RLS=1`) | `http://127.0.0.1:4318` |
| `admin` | Merchant admin app | `http://127.0.0.1:3713` |
| `cron` | Scheduler for the engine's jobs. It uses the engine image. | None |

## Deployment guides

- [Run on a single VPS](../deploy/vps/README.md) with Docker Compose and automatic HTTPS through Caddy.
- [Deploy with a Render Blueprint](../deploy/render/README.md) and configure tenant isolation on managed PostgreSQL.

## Run the demo

Follow the [quickstart](../README.md#quickstart) in a fresh checkout. It sets up `.env`, bootstraps least-privilege PostgreSQL 18 with forced RLS, seeds the demo shop, starts all services, and signs in to the admin app. See [Database Architecture](database.md) for the complete role and privilege manifest.

| Compose setting | Purpose |
| --- | --- |
| `POSTGRES_PASSWORD` | Owner/migrator database password used by `db` and `db-init`. Use hex so the value can go in the database URL without escaping. |
| `POSTGRES_APP_USER` | Least-privilege `NOSUPERUSER NOBYPASSRLS` runtime database login provisioned by `db-init`. Defaults to `commerce_app`. |
| `POSTGRES_APP_PASSWORD` | Separate database password for `POSTGRES_APP_USER` used by `app`. Never reuse `POSTGRES_PASSWORD`. |
| `ARCHWAY_REQUIRE_TENANT_RLS` | Startup posture check refusing superuser or `BYPASSRLS` logins and unforced tenant tables. Defaults to `1`. |
| `ARCHWAY_ADMIN_TOKEN` | Shared bearer token for Admin REST reads. Keep it private. |
| `ARCHWAY_ADMIN_TOKEN_ORG` | Shop UUID that scopes the shared token. The quickstart uses the seeded demo shop UUID. |
| `CRON_SECRET` | Bearer secret that the scheduler sends to the engine. Use printable characters without spaces or commas. Outside production, leaving it empty skips the `cron` service (it logs `cron.disabled` and exits `0`), so run `docker compose up -d --wait app admin` instead of `up -d --wait` across all services. |
| `ADMIN_SESSION_SECRET` | Secret that encrypts admin sign-in cookies. Sign-in fails without it. Changing it signs everyone out. |
| `COMMERCE_PORT` | Host port for the engine, published on loopback. It defaults to `4318`. Set it in `.env` if that port is busy. |
| `ADMIN_PORT` | Host port for the admin app, published on loopback. It defaults to `3713`. |

The quickstart runs `docker compose exec -T app node scripts/runtime-proof.ts` after startup. If you change `POSTGRES_APP_USER`, pass the expected login to the proof with `docker compose exec -T -e ARCHWAY_DB_APP_USER=your_login app node scripts/runtime-proof.ts`.

The [engine](../Dockerfile) and [admin](../apps/admin/Dockerfile) images build on `node:26-bookworm-slim`, run on `node:26-alpine`, and install the pnpm version pinned in `packageManager` in `package.json`. [Compose](../docker-compose.yml) uses `postgres:18`. The image tags track updates within those versions. Pin image digests in your deployment if you need repeatable builds.

### Add the new services to an existing `.env`

An `.env` from an earlier quickstart needs `POSTGRES_APP_PASSWORD`, `CRON_SECRET`, and `ADMIN_SESSION_SECRET`. Add any missing values once, rebuild the images, and start the stack so `db-init` runs once to apply new migrations, activate forced tenant RLS, and provision `commerce_app`.

```sh
printf 'POSTGRES_APP_PASSWORD=%s\nCRON_SECRET=%s\nADMIN_SESSION_SECRET=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env
docker compose build app admin
docker compose up -d --wait
```

## Migrate and seed

`db-init` runs [`scripts/db-bootstrap-runtime.ts`](../scripts/db-bootstrap-runtime.ts) automatically before `app` starts (and on every upgrade). It connects as the owner role (`postgres`) to apply core and installed module migrations through the SHA-256 ledger, forces tenant row-level security (`db/activation/tenant_rls.sql`), provisions or reconciles the `NOSUPERUSER NOBYPASSRLS` runtime login (`commerce_app`), grants runtime privileges (`db/activation/grant_app_role.sql`), and revokes `PUBLIC` access (`db/activation/revoke_public_lookups.sql`). The `app` container never receives `POSTGRES_PASSWORD` and boots with `ARCHWAY_REQUIRE_TENANT_RLS=1`. See the [migration runner details](migrations.md#apply-migrations) and [Database Architecture](database.md).

Run the seed only on a demo database. Rerunning it can overwrite demo catalog edits. For an offline seed, pass `MOCKSHOP_SNAPSHOT` as an environment variable to the seed container and mount a saved snapshot file at that path. The [test guide](testing.md#template-databases) describes the same snapshot setting.

## Check the engine

The engine serves three endpoints that need no key and read no shop data.

| Endpoint | Answer |
| --- | --- |
| `GET /` | A discovery document listing the API version and the paths of `/health`, `/ready`, Storefront GraphQL, Admin GraphQL, the admin API, the UCP profile, the Customer Accounts MCP and the playground. A browser gets the same list as an HTML page. |
| `GET /ready` | `200 {"ok":true}` when the engine can query PostgreSQL, `503 {"ok":false}` when it cannot. Point load balancer and orchestrator readiness probes here and keep `/health` for liveness. |
| `GET /playground` | A GraphQL explorer for the Storefront and Admin APIs. It is on outside production. With `NODE_ENV=production` it answers `404` unless `ARCHWAY_ENABLE_PLAYGROUND=1`. |

```sh
api_url="http://127.0.0.1:${COMMERCE_PORT:-4318}"
curl -fsS "$api_url/"
curl -fsS "$api_url/ready"
```

`./scripts/quickstart.sh` checks `/health` and `/ready` before it prints its banner. `pnpm doctor` checks both, plus the admin app's `/api/health`.

## Query the Storefront API

From the repository root, send a query with the public demo Storefront token.

```sh
. ./.env
api_url="http://127.0.0.1:${COMMERCE_PORT:-4318}"
curl -fsS "$api_url/api/2026-10/graphql.json" \
  -H 'Content-Type: application/json' \
  -H 'X-Shopify-Storefront-Access-Token: prototype-not-a-secret' \
  --data '{"query":"{ shop { name } products(first: 1) { nodes { title } } }"}'
```

## Scheduled jobs

The `cron` service runs [`scripts/docker-cron.ts`](../scripts/docker-cron.ts). It reads the job routes and their schedules from [`vercel.json`](../vercel.json) and calls each route when it is due, in UTC. It skips a route whose previous call is still running. `CRON_TIMEOUT_MS` sets how long it waits for one call. The default is `55000`, and values are held between `1000` and `240000`.

Each call logs one JSON line with `route`, `status`, `durationMs` and `ok`. `status` is `null` when the engine did not answer in time.

```sh
docker compose logs --tail 20 cron
```

When `CRON_SECRET` is empty and `NODE_ENV` is not `production`, the scheduler logs `cron.disabled` once and exits with status `0`, skipping the `cron` service while the engine and admin app keep running. Do not combine an empty `CRON_SECRET` with `docker compose up -d --wait` across all services because Compose waits for `cron` to report healthy; start `app` and `admin` explicitly (`docker compose up -d --wait app admin`) or set `CRON_SECRET`. A production scheduler refuses to start without `CRON_SECRET`, and so does a live engine. `--once` always needs it.

On the demo shop, if `ARCHWAY_WEBHOOK_KEY` or `ARCHWAY_STOREFRONT_WEBHOOK_URL` + `SHOPIFY_WEBHOOK_SECRET` are unset, the scheduler logs `/internal/webhooks/deliver` and `/internal/outbox/deliver` at `info` level with `"skipped": "not_configured"` and `"ok": true` while the remaining jobs run normally. Real 503 failures on those or any other routes still log at `error` level and fail `--once`.

To run every job now, use the command below. It exits with status `0` once all configured jobs succeed:

```sh
docker compose exec cron node scripts/docker-cron.ts --once
```

Run one scheduler for each deployment.

## Deployment settings

PostgreSQL is reachable only on the Compose network. The engine and admin app listen on the host's loopback interface. For production self-hosted deployments, start from [`deploy/self-hosted/docker-compose.prod.yml`](../deploy/self-hosted/docker-compose.prod.yml) and put a TLS reverse proxy in front of `app` and `admin`, blocking public requests to the engine's `/internal/*` routes.

- Set `ARCHWAY_ENV=production` and `NODE_ENV=production` on production deployments.
- Set `ADMIN_COOKIE_INSECURE=0` in `.env` when the proxy serves the admin app over HTTPS, so that its cookies are sent only over HTTPS.
- Set `TRUST_PROXY=true` (or `TRUST_PROXY=1`) when running behind a trusted reverse proxy, and configure your proxy to overwrite `X-Real-IP` with the client IP (`proxy_set_header X-Real-IP $remote_addr;`) so public rate limits and audit checks count the real client rather than the proxy socket. Never trust client-supplied `X-Real-IP` without your proxy stripping or overwriting it. If requests pass through multiple trusted reverse proxies that append to `X-Forwarded-For` (such as a CDN in front of Nginx or Caddy) instead of setting `X-Real-IP`, set `TRUST_PROXY_HOPS` to the exact number of trusted proxy hops (`1` to `16`, default `1`) so the engine selects the client IP from the right of `X-Forwarded-For` and ignores client-supplied entries on the left.
- Pass the original `Host` header to the admin app and set `X-Forwarded-Proto`, which its same-origin checks read.
- Configure durable object storage (`ARCHWAY_MEDIA_STORAGE=s3`, `cloudinary`, or `vercel_blob`, or a shop's own `media.storage` setting; see [media storage](media.md)). When `NODE_ENV=production` or `ARCHWAY_ENV=production` (or any non-workstation deployment), `checkMediaStorage` (`src/ops/deployment.ts`) refuses local disk uploads with HTTP `503`. The `media-data:/app/.data` volume in `docker-compose.yml` is for local and demo quickstarts only (`ARCHWAY_ENV=local`).

Use a Compose override or `deploy/self-hosted/docker-compose.prod.yml` to pass deployment settings to the `app` service. The project's `.env` supplies Compose interpolation values. The base Compose file passes only the variables declared on each service.

**Quickstart `.env` secrets vs. multi-shop production settings:** At runtime (`createShopApp`), the engine loads shop-scoped settings and credentials (payment providers, tax, fraud, shipping, `webhooks.signingKey`, `customer.secret`, URLs, and email transport) from per-shop database rows in `cm__shop_settings` and encrypted `cm__shop_secrets`, sealed under `ARCHWAY_SECRETS_KEY`. It does not fall back to `process.env` for shop credentials. Deployment-wide environment variables govern host-level services (`ARCHWAY_SECRETS_KEY`, `CRON_SECRET`, `ARCHWAY_WEBHOOK_KEY` for platform apps, `ARCHWAY_ALLOW_LIVE_PAYMENTS`, `ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS`, and default deployment media storage `ARCHWAY_MEDIA_STORAGE`). In the local Docker quickstart, `scripts/seed-mockshop.ts` seeds unset demo shop URLs (`urls.publicUrl`, `urls.storefrontUrl`, `urls.storefrontOrigin`) into `cm__shop_settings` and seals unset `webhooks.signingKey` (from `ARCHWAY_WEBHOOK_KEY`) and `customer.secret` (from `ARCHWAY_CUSTOMER_SECRET`) into `cm__shop_secrets` when `ARCHWAY_SECRETS_KEY` is set, without overwriting existing values on reruns. In multi-shop production, configure every shop's settings and secrets through Admin (**Settings**) or via `PATCH /admin/v1/orgs/{orgId}/settings` and `POST /admin/v1/orgs/{orgId}/settings/secrets` (see [multi-shop settings and secrets](multi-shop.md#settings-and-secrets)).

| Engine setting | Purpose |
| --- | --- |
| `ARCHWAY_ENV` | Deployment name, such as `local`, `preview`, or `production`. The engine uses it to choose deployment behavior and tag Stripe objects. Set `ARCHWAY_ENV=production` in production; a local Compose run defaults to `local`. |
| `NODE_ENV` | Set `NODE_ENV=production` in production deployments alongside `ARCHWAY_ENV=production`. |
| `TRUST_PROXY` | Set `TRUST_PROXY=true` (or `1`) only when the engine sits behind a trusted reverse proxy that overwrites `X-Real-IP` or appends to `X-Forwarded-For`. |
| `TRUST_PROXY_HOPS` | Number of trusted proxy hops (`1` to `16`, default `1`) used with `TRUST_PROXY=true` when resolving the client IP from the right of `X-Forwarded-For`. |
| `ARCHWAY_SECRETS_KEY` | Deployment key for encrypting per-shop secrets. Use a base64-encoded 32-byte key or a keyring for rotation. Share it across engine instances and jobs. |
| `ARCHWAY_WEBHOOK_KEY` | 32-byte hex key used to encrypt outbound app webhook secrets and enable OAuth/GitHub apps. |
| `ARCHWAY_CUSTOMER_SECRET` | 32-byte hex secret signing Customer Account tokens, order status links, and digital download links. |
| `CRON_SECRET` | Shared bearer secret for scheduled job endpoints. The Compose scheduler sends it in the `Authorization` header. Required on a live deployment. A non-production stack may leave it empty to turn scheduling off. |
| `ARCHWAY_ENABLE_PLAYGROUND` | Set to `1` to serve `GET /playground` with `NODE_ENV=production`. Any other value leaves it off in production. Outside production the playground is always on. Both `docker-compose.yml` and `docker-compose.prebuilt.yml` forward this variable from `.env` to `app`. |
| `EMAIL_PROVIDER`, `EMAIL_FROM` | Email transport and sender. The default provider, `log`, sends nothing. `resend` and `smtp` also need the credentials listed in [`.env.example`](../.env.example) and [`.env.providers.example`](../.env.providers.example), passed through a Compose override. |
| `ARCHWAY_PUBLIC_URL` | Public origin for the engine. Use an address that shoppers can reach. It defaults to the loopback address. |
| `ARCHWAY_STOREFRONT_URL`, `STOREFRONT_ORIGIN` | Public storefront URL and allowed storefront origin. Set them for the storefront that calls the engine. |
| `ARCHWAY_MEDIA_STORAGE` | Durable object storage backend (`s3`, `cloudinary`, or `vercel_blob`) required for uploads in production (`NODE_ENV=production` or `ARCHWAY_ENV=production`). Local disk (`local`) is allowed only on local quickstart and workstation runs (`docs/media.md`). |
| `DATABASE_URL` | Connection for the engine's runtime database role. |
| `DATABASE_URL_UNPOOLED` | Direct connection for the migration role. Pass it to the one-off migration command when the runtime uses a separate role or a pooler. |

When the runtime role differs from the migration role, the migration role owns the schema. Grant the runtime role `USAGE` on schema `base`, `SELECT`, `INSERT`, `UPDATE` and `DELETE` on its tables, and `USAGE` and `SELECT` on its sequences. There are **19 `SECURITY DEFINER` lookups** (`16` `base.cm_preorg_*` pre-org lookups plus `3` system functions: `cm_reconcile_shop_order`, `cm_gov_outcome_claim`, and `cm_ops_health`). A runtime login set up after migrations has no `EXECUTE` on the five restricted pre-org lookups (`base.cm_preorg_console_binding`, `base.cm_preorg_domain_owner`, `base.cm_preorg_stripe_connect_account`, `base.cm_preorg_paypal_merchant`, and `base.cm_preorg_shipping_account_org`), so calls to those five get SQLSTATE `42501`. Run `db/activation/grant_app_role.sql` for it (or grant it `UPDATE` on `base.cm__gov_keys` before running migrations). The remaining 14 lookups stay open to `PUBLIC` until `db/activation/revoke_public_lookups.sql` runs.

Forced tenant row-level security is active by default when using `db-init` (see [Database Architecture](database.md)). When bootstrapping a managed PostgreSQL database manually as the migration role before switching `app` to a `NOBYPASSRLS` login:

1. Run `db/activation/tenant_rls.sql` after the core and loyalty migrations.
2. Run `db/activation/grant_app_role.sql` for every login the app and its jobs use, old and new, in any order. This grants `EXECUTE` on `base.archway_org_id()`, helper functions, and all 19 `SECURITY DEFINER` lookups (`16` `cm_preorg_*` + `3` system). `PUBLIC` keeps `EXECUTE` on the 14 originally-public lookups during this step; the five restricted pre-org lookups already require a direct grant.
3. After every grant succeeds, run `db/activation/revoke_public_lookups.sql` once, last. This revokes `EXECUTE` from `PUBLIC` on all 19 `SECURITY DEFINER` lookups; a login without a direct or inherited grant now gets SQLSTATE `42501` on credential lookups.

To disable tenant row-level security and restore `EXECUTE` on the 14 originally-public lookups (keeping the five restricted pre-org lookups closed to `PUBLIC`), run `db/activation/rollback_tenant_rls.sql`.

Live deployments require `ARCHWAY_SECRETS_KEY` and `CRON_SECRET` at startup. Keep both in your deployment secret store. See [shop provisioning and secret rotation](multi-shop.md) for the other settings.

## Published images

Release tags from `v0.1.0-beta.6` onward publish multi-arch (`linux/amd64` and `linux/arm64`) images to `ghcr.io/archway-ai/archway-commerce` and `ghcr.io/archway-ai/archway-commerce-admin`. Images carry the version without its `v`, such as `0.1.0-beta.6` or `1.2.3`, and `sha-<commit>`. `latest` follows non-prerelease tags and skips prereleases.

### Run with prebuilt images (GHCR)

To run the stack without building from source, use `./scripts/quickstart.sh --prebuilt` or [`docker-compose.prebuilt.yml`](../docker-compose.prebuilt.yml) after creating `.env` from the [quickstart](../README.md#quickstart).

Set `ARCHWAY_IMAGE_TAG` (or `COMMERCE_IMAGE_TAG`) in `.env` to pin a release tag without a leading `v`, such as `0.1.0-beta.19` or `sha-<commit>`. `ARCHWAY_IMAGE_TAG` pins a tag only. Because the engine and admin images have separate multi-arch index digests, pin immutable digests by setting full `@sha256:...` references on `ARCHWAY_ENGINE_IMAGE` and `ARCHWAY_ADMIN_IMAGE` in `.env`. Both `docker-compose.prebuilt.yml` and `deploy/vps/docker-compose.caddy.yml` support these overrides:

```dotenv
ARCHWAY_ENGINE_IMAGE=ghcr.io/archway-ai/archway-commerce@sha256:0000000000000000000000000000000000000000000000000000000000000000
ARCHWAY_ADMIN_IMAGE=ghcr.io/archway-ai/archway-commerce-admin@sha256:0000000000000000000000000000000000000000000000000000000000000000
```

```sh
docker compose -f docker-compose.prebuilt.yml pull
docker compose -f docker-compose.prebuilt.yml up -d --wait
docker compose -f docker-compose.prebuilt.yml exec -T app node scripts/seed-mockshop.ts
docker compose -f docker-compose.prebuilt.yml exec -T app node scripts/runtime-proof.ts
docker compose -f docker-compose.prebuilt.yml exec -T app node scripts/gov-keys.ts create \
  --org 00000000-0000-4000-8000-000000000001 \
  --kind person --role owner --display "Demo Owner"
```

The default [`docker-compose.yml`](../docker-compose.yml) builds from your local checkout and does not pull these images.

## Day-2 operations

### Backups and tenant export

Keep an encrypted backup of `.env` (especially `ARCHWAY_SECRETS_KEY`) separate from PostgreSQL backups. Encrypted shop credentials in `cm__shop_secrets` cannot be decrypted without `ARCHWAY_SECRETS_KEY`.

Take logical PostgreSQL backups with `pg_dump` in custom format and verify restores against a separate throwaway database (never overwrite the live `commerce` database while `app` and `cron` are running).

```sh
# 1. Logical backup of the commerce database
BACKUP_FILE="commerce-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose -f docker-compose.prebuilt.yml exec -T db \
  pg_dump -U postgres -Fc commerce > "$BACKUP_FILE"

# 2. Verify "$BACKUP_FILE" against a separate throwaway database without touching live data.
# Only drop commerce_restore_check if pg_restore and the count-equality assertion both succeed.
COUNT_SQL="SELECT (SELECT count(*) FROM base.cm__schema_migrations), (SELECT count(*) FROM base.cm__shops);"
docker compose -f docker-compose.prebuilt.yml exec -T db \
  createdb -U postgres commerce_restore_check && \
docker compose -f docker-compose.prebuilt.yml exec -T db \
  pg_restore -U postgres -d commerce_restore_check --no-owner --no-privileges --exit-on-error < "$BACKUP_FILE" && \
SRC_COUNTS=$(docker compose -f docker-compose.prebuilt.yml exec -T db \
  psql -U postgres -d commerce -v ON_ERROR_STOP=1 -Atq -c "$COUNT_SQL") && \
RESTORED_COUNTS=$(docker compose -f docker-compose.prebuilt.yml exec -T db \
  psql -U postgres -d commerce_restore_check -v ON_ERROR_STOP=1 -Atq -c "$COUNT_SQL") && \
test -n "$SRC_COUNTS" && \
test "$SRC_COUNTS" = "$RESTORED_COUNTS" && \
printf 'Restore check passed (migrations|shops): %s\n' "$RESTORED_COUNTS" && \
docker compose -f docker-compose.prebuilt.yml exec -T db \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE commerce_restore_check;"
```

If `pg_restore` or the count-equality check fails, `commerce_restore_check` remains available for inspection; drop it manually after diagnosing the failure.

For an in-place disaster recovery restore into `commerce`, stop writers first (`docker compose -f docker-compose.prebuilt.yml stop app admin cron`), restore with `pg_restore --clean --if-exists -d commerce`, restart the stack so `db-init` reapplies grants and RLS checks, and verify with `docker compose -f docker-compose.prebuilt.yml exec -T app node scripts/runtime-proof.ts` and `scripts/check-invariants.ts`.

To export a single shop's non-secret business data as deterministic NDJSON plus a SHA-256 `manifest.json` (`archway.commerce.tenant_export.v1`), run `scripts/export-tenant.ts`. It executes inside one read-only `REPEATABLE READ` transaction as `commerce_app`, requires no `BYPASSRLS` privilege, and omits credentials, sessions, and delivery queues. See [export a shop's data](multi-shop.md#export-a-shops-data).

```sh
docker compose -f docker-compose.prebuilt.yml exec -T app \
  node scripts/export-tenant.ts --org 00000000-0000-4000-8000-000000000001 --out /tmp/tenant-export
docker compose -f docker-compose.prebuilt.yml cp app:/tmp/tenant-export ./tenant-export
```

### Upgrades and rollback

Pin production images in `.env` before upgrading.

- **Pin by release tag.** Set `ARCHWAY_IMAGE_TAG=0.1.0-beta.19` (without a leading `v`) so both engine and admin track that release tag.
- **Pin by immutable digest.** Engine and admin publish independent multi-arch OCI index digests. Set both `ARCHWAY_ENGINE_IMAGE` and `ARCHWAY_ADMIN_IMAGE` in `.env` to their full `ghcr.io/archway-ai/...@sha256:...` references from the release `GITHUB_STEP_SUMMARY`.

Run upgrades forward in four steps.

1. Take a `pg_dump` backup first.
2. Update `ARCHWAY_IMAGE_TAG` (or `ARCHWAY_ENGINE_IMAGE` and `ARCHWAY_ADMIN_IMAGE`) in `.env`.
3. Pull the new images and start the stack so `db-init` runs append-only migrations and verifies forced tenant RLS before `app`, `admin`, and `cron` start.

```sh
docker compose -f docker-compose.prebuilt.yml pull
docker compose -f docker-compose.prebuilt.yml up -d --wait
docker compose -f docker-compose.prebuilt.yml exec -T app node scripts/runtime-proof.ts
```

4. Check `/health`, `/ready`, and Merchant Admin `/api/health`.

Core migrations in `db/` are append-only and checksummed ([docs/migrations.md](migrations.md)). To roll back application containers after an upgrade without modifying applied migrations, restore the previous `ARCHWAY_IMAGE_TAG` or image digests in `.env` and recreate only `app`, `admin`, and `cron`.

```sh
docker compose -f docker-compose.prebuilt.yml pull app admin cron
docker compose -f docker-compose.prebuilt.yml up -d --no-deps app admin cron
```

Never edit or delete rows in `base.cm__schema_migrations`. If a bad data change requires restoring prior database state, restore your pre-upgrade `pg_dump` backup into a clean database before starting the previous image version.

### Troubleshooting

- **Busy host ports (`4318` or `3713`).** Set `COMMERCE_PORT` and `ADMIN_PORT` in `.env` to free loopback ports, then run `docker compose -f docker-compose.prebuilt.yml up -d --wait`.
- **`db-init` role or migration errors.** Run `docker compose -f docker-compose.prebuilt.yml logs db-init`. Common causes are blank `POSTGRES_PASSWORD` or `POSTGRES_APP_PASSWORD` values in `.env`, a changed `POSTGRES_PASSWORD` against an existing `postgres-data` volume, or a runtime database role that still holds `SUPERUSER` or `BYPASSRLS` while `ARCHWAY_REQUIRE_TENANT_RLS=1`. For a disposable demo stack, reset volumes with `docker compose -f docker-compose.prebuilt.yml down --volumes`.
- **`ADMIN_COOKIE_INSECURE` HTTP versus HTTPS sign-in mismatch.** Merchant Admin refuses to start with `ADMIN_COOKIE_INSECURE=1` when `ADMIN_BASE_URL` is not loopback, and browsers drop `Secure` cookies (`ADMIN_COOKIE_INSECURE=0`) over plain HTTP. Set `ADMIN_COOKIE_INSECURE=1` only for `http://127.0.0.1:<port>` loopback runs, and set `ADMIN_COOKIE_INSECURE=0` with an `https://` `ADMIN_BASE_URL` behind TLS.
- **Production HTTP `503` on media uploads.** When `NODE_ENV=production` or `ARCHWAY_ENV=production`, `checkMediaStorage` (`src/ops/deployment.ts`) refuses local disk uploads and logs `config.media_storage_local`. Configure durable storage with `ARCHWAY_MEDIA_STORAGE=s3`, `cloudinary`, or `vercel_blob` plus its credentials, or set `media.storage` per shop ([docs/media.md](media.md)).
- **Scheduler health inspection (`--check-health`).** The `cron` service records its last tick and per-route failure counts in `CRON_HEALTH_FILE` (default `/tmp/archway-cron-health.json`) and fails health checks when ticks go stale or consecutive failures reach `CRON_MAX_CONSECUTIVE_FAILURES` (default `3`). Inspect scheduler health directly from the `cron` container.

```sh
docker compose -f docker-compose.prebuilt.yml exec -T cron node scripts/docker-cron.ts --check-health
docker compose -f docker-compose.prebuilt.yml exec -T cron cat /tmp/archway-cron-health.json
```

## Stop the stack

```sh
docker compose down
```

The `postgres-data` volume retains the database, and `media-data:/app/.data` retains locally uploaded media for local and demo quickstarts across stops and container replacements. For a demo you intend to delete, `docker compose down --volumes` also deletes those volumes.

## Storefront catalog cache

After applying migrations through 0806, set `ARCHWAY_STOREFRONT_CACHE=1` and restart the server to cache repeated public catalog queries. By default, each query tracks changes to its catalog, inventory, content and shop pricing dependencies. Set `ARCHWAY_STOREFRONT_CACHE_DOMAINS=0` and restart to restore shop-wide invalidation. Remove `ARCHWAY_STOREFRONT_CACHE` and restart to bypass the cache. Each worker holds up to 512 serialized answers for 30 seconds with a 16 MiB string budget. Allow room for map entries and request processing too. POST responses stay private.

Every hit still makes one PostgreSQL call. It authenticates the token, checks the host and reads the shop revision, catalog version and next publication in one snapshot. A commit or scheduled publication invalidates old keys across workers. Use the primary for all reads and writes. Restart the workers after restoring a database or loading data with triggers disabled.

The cache accepts an explicit subset of product, collection, page, menu and shop fields. Private tokens, cookies, buyer context, search, cart, customer data, aliases, unknown fields and incomplete results bypass it. Shops with unlisted products or hidden combined listing children bypass it as well. Every catalog write still updates the version even when the switch is off. Writers need SELECT, INSERT, UPDATE and DELETE on `base.cm__catalog_versions` (and `base.cm__catalog_version_shards` for inventory writers after 0879). The migrations copy those grants for roles with direct UPDATE grants on products or inventory. Include both version tables when granting narrower inventory writer roles.
