# Archway Commerce

Archway Commerce is a self-hosted commerce engine and merchant admin app. It provides an Admin REST API and imports Shopify data.

Bring your own storefront. Commerce has no Shopify theme runtime.

## Release status

Commerce is pre-1.0. The new order ledger has a schema and a writer. Live orders still use the existing money records. Local resets and test databases use [tenant row-level security](docs/migrations.md#tenant-row-level-security-not-yet-active). Hosted databases do not yet use it.

Stripe, Stripe Tax and core Braintree flows passed checks in vendor sandboxes. The other 12 adapters passed contract or fake-server tests while sandbox credentials remain pending. See [Adapter verification status](docs/payments-release-runbook.md#adapter-verification-status).

## v1.0 scope

- Commerce supports only the documented parts of Shopify's `2026-10` [Storefront GraphQL API](conformance/COVERAGE.md), [Admin GraphQL API](docs/admin-graphql.md), and [webhook topics](docs/webhooks.md). Adapt apps that rely on other versions or fields.
- The Node.js engine and merchant admin app run as standalone applications. Commerce uses standalone governance by default. You can connect [Base Layer](docs/base-layer-port.md).
- Commerce hosts only WASI preview1 [Shopify Discount Functions](docs/functions.md) for `PRODUCT` and `ORDER` discounts on `cart.lines.discounts.generate.run`.

## Architecture

- The Node.js engine serves Storefront GraphQL, Admin GraphQL, Admin REST, and checkout over HTTP.
- The Next.js admin app calls the engine's Admin REST API.
- PostgreSQL stores the catalog, carts, orders, inventory, and shop settings.
- The engine checks shop credentials and applies approval rules to admin writes.
- Checkout supports Stripe, Braintree, Adyen, NMI, and Authorize.Net with multi-MID routing and failover. The engine handles incoming payment webhooks.
- An outbox queues outgoing webhooks for delivery and retries.
- The Shopify importer reads exports or connects to the Shopify Admin API.

## Quickstart

Use a fresh checkout, Docker Engine with BuildKit, Docker Compose v2, OpenSSL, and curl. Run these commands from the repository root. The build needs access to the image and package registries. The seed script reads the public demo catalog at `mock.shop`.

1. Generate local demo credentials in a private `.env` file.

   ```sh
   (
     umask 077
     set -C
     printf 'POSTGRES_PASSWORD=%s\nARCHWAY_ADMIN_TOKEN=%s\nCRON_SECRET=%s\nADMIN_SESSION_SECRET=%s\nARCHWAY_ADMIN_TOKEN_ORG=00000000-0000-4000-8000-000000000001\n' \
       "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
   )
   ```

2. Start PostgreSQL, build the engine and admin images, apply migrations, seed the demo shop, and start all four services.

   ```sh
   docker compose up -d --wait db
   docker compose build
   docker compose run --rm app node scripts/db-migrate-remote.ts --expect-db commerce --expect-host db
   docker compose run --rm app node scripts/seed-mockshop.ts
   docker compose up -d --wait
   ```

3. Check that the engine is up and that the Admin REST API returns a seeded product. The health response is `{"ok":true}`. The second response contains a `products` array with one entry.

   ```sh
   . ./.env
   api_url="http://127.0.0.1:${COMMERCE_PORT:-4318}"
   curl -fsS "$api_url/health"
   printf '\n'
   printf 'Authorization: Bearer %s\n' "$ARCHWAY_ADMIN_TOKEN" | \
     curl -fsS -H @- "$api_url/admin/v1/orgs/$ARCHWAY_ADMIN_TOKEN_ORG/products?limit=1"
   ```

4. Open the merchant admin app at `http://127.0.0.1:3713/sign-in`. Enter `ARCHWAY_ADMIN_TOKEN` from `.env` in **Staff key**. Choose **Using a shared admin token? Specify Org ID** and enter `ARCHWAY_ADMIN_TOKEN_ORG`. This token is read-only.

The `cron` service runs the engine's scheduled jobs. See [scheduled jobs](docs/self-hosting.md#scheduled-jobs).

Stop the stack with `docker compose down`. The PostgreSQL volume keeps the demo data.

## Documentation

- [Self-host with Docker Compose](docs/self-hosting.md)
- [Connect a Hydrogen storefront](docs/hydrogen.md)
- [Admin GraphQL API](docs/admin-graphql.md)
- [Webhooks](docs/webhooks.md)
- [Payments release runbook](docs/payments-release-runbook.md)
- [Live-money checklist](docs/launch/live-money-checklist.md)
- [Base Layer governance port](docs/base-layer-port.md)
- [Data provenance](docs/data-provenance.md)
- [Contribute and run the admin app](CONTRIBUTING.md)
- [Report a security issue](SECURITY.md)

## License

Archway Commerce uses the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
