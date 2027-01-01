# Retry a Shopify app write and verify a live webhook

Use a disposable shop. Each run creates one draft canvas tote and leaves it in the catalog. Start the [demo engine](../README.md#start-an-engine) with `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` enabled for local loopback delivery, then export the owner key as `ARCHWAY_OWNER_KEY`. Run from the repository root with Node 26.

```sh
ARCHWAY_WEBHOOKS_ALLOW_HTTP=1 node examples/shopify-app-webhook-loop/index.ts
```

When the engine runs inside Docker Compose on macOS or Windows, set `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` in `.env` before starting Compose, and set `ARCHWAY_WEBHOOK_CALLBACK_HOST=host.docker.internal` so the container can reach your host receiver. On Linux Docker, pass the bridge host address such as `172.17.0.1`. Set `ARCHWAY_API_URL` to override `http://127.0.0.1:4318`. Pass `ARCHWAY_CRON_SECRET` (or `CRON_SECRET`) if you want the script to trigger `POST /internal/webhooks/deliver` directly instead of waiting for background or cron delivery.

## What this example verifies

1. Reads the shop domain and up to three products through `/admin/api/2026-10/graphql.json` with `X-Shopify-Access-Token`.
2. Resolves the shop org ID from `GET /admin/v1/me` and reads the shop's webhook signing secret from `GET /admin/v1/orgs/:orgId/webhooks/signing-secret`.
3. Starts a local HTTP webhook receiver on `127.0.0.1:0` and registers its callback URL through Admin GraphQL `webhookSubscriptionCreate` on topic `PRODUCTS_CREATE`.
4. Sends `productCreate` with a fresh `Idempotency-Key` and waits for the engine's real HTTP `POST` delivery.
5. Verifies `X-Shopify-Hmac-Sha256` against the raw request bytes, checks `X-Shopify-Topic`, `X-Shopify-Shop-Domain`, `X-Shopify-Webhook-Id`, and `X-Shopify-Event-Id`, confirms a tampered body returns HTTP `401`, and replays the exact signed delivery to prove duplicate `X-Shopify-Webhook-Id` deduplication.
6. Repeats `productCreate` with the identical body and `Idempotency-Key`, verifies the engine returns the same product ID, queries the catalog to confirm only one product exists, and removes the temporary webhook subscription with `webhookSubscriptionDelete`.

## Remote hosts without loopback HTTP callbacks

Production and remote deployments refuse non-HTTPS or loopback webhook destinations per [docs/webhooks.md](../../docs/webhooks.md). By default, this script fails closed if `webhookSubscriptionCreate` refuses the loopback callback URL. Pass `--allow-http-skip` on a remote HTTPS-only host to print an explicit skip notice for webhook delivery and still verify idempotent `productCreate` retry behavior. The script never substitutes a fake fixture for live delivery.

```sh
node examples/shopify-app-webhook-loop/index.ts --allow-http-skip
```

## Test without a shop

```sh
node --test examples/shopify-app-webhook-loop/index.test.ts
```

The test suite runs the CLI against a local mock engine that performs real outbound signed HTTP webhook delivery to the example's loopback receiver. It verifies inline delivery, `/internal/webhooks/deliver` outbox drain, tampered HMAC rejection, duplicate delivery deduplication, fail-closed refusal when loopback HTTP is disabled, explicit `--allow-http-skip` reporting, refused writes, changed IDs, and duplicate drafts.
