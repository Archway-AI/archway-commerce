# Production Docker Compose Deployment

Runs Archway Commerce (`app`, `admin`, and `cron`) from immutable SHA-tagged GHCR images against an external PostgreSQL 18 database with strict role separation and loopback-only host bindings behind a TLS reverse proxy.

## Security and isolation invariants

- **Immutable images only:** Publish version- or SHA-tagged images (`X.Y.Z` without a leading `v`, for example `0.1.0-beta.16`, or `sha-<short>`) via `.github/workflows/docker-publish.yml`, and pin either `COMMERCE_IMAGE_TAG` (or `ARCHWAY_IMAGE_TAG`) or digest-pinned references on `ARCHWAY_ENGINE_IMAGE` and `ARCHWAY_ADMIN_IMAGE` (`@sha256:...`). Both `docker-compose.migrate.yml` and `docker-compose.production.yml` fail closed when neither a digest nor an image tag is set. Do not compile Node or Next.js on production hosts.
- **Separate migration and runtime credentials:** Keep `DATABASE_URL_UNPOOLED` (schema owner with `BYPASSRLS` over a direct PostgreSQL connection) strictly in a migration-only secret config used with `docker-compose.migrate.yml`. Runtime hosts receive only the least-privilege `NOBYPASSRLS` `DATABASE_URL`.
- **Day-0 tenant row-level security:** Immediately after running initial migrations on a fresh database, activate forced RLS as the schema owner in this exact order:
  1. `db/activation/tenant_rls.sql`
  2. `db/activation/grant_app_role.sql` (with `-v app_role=<runtime_role>`)
  3. `db/activation/revoke_public_lookups.sql`
- **Loopback-only ports and edge guards:** `app` binds `127.0.0.1:${COMMERCE_PORT:-4318}` and `admin` binds `127.0.0.1:${ADMIN_PORT:-3713}`. The reverse proxy must block `/internal/*` with `404`, preserve the original `Host` header to `app`, and terminate HTTPS so `ADMIN_COOKIE_INSECURE=0` holds.
- **Live-money gate:** `ARCHWAY_ALLOW_LIVE_PAYMENTS` defaults to `0`. Complete `docs/launch/live-money-checklist.md` before setting it to `1`.

## Rollout sequence

1. **Apply pre-deploy migrations (migration config only):**

   ```sh
   docker compose -f deploy/production/docker-compose.migrate.yml pull
   docker compose \
     -f deploy/production/docker-compose.migrate.yml \
     -f deploy/production/docker-compose.migrate.do-ca.yml \
     run --rm migrator --expect-db archway_commerce --expect-host db.example.internal
   ```

2. **Pull and roll out runtime services (runtime config only):**

   ```sh
   docker compose \
     -f deploy/production/docker-compose.production.yml \
     -f deploy/production/docker-compose.do-ca.yml \
     pull
   docker compose \
     -f deploy/production/docker-compose.production.yml \
     -f deploy/production/docker-compose.do-ca.yml \
     up -d --no-build --wait
   ```

3. **Verify health:**

   ```sh
   curl -fsS http://127.0.0.1:4318/health
   curl -fsS http://127.0.0.1:3713/api/health
   ```
