# Webhook receiver

`server.ts` is a webhook endpoint with no dependencies. For each `POST` it:

1. Reads the body up to 1 MB and answers `413` above that, whatever `Content-Length` claims.
2. Computes the HMAC-SHA256 of the exact body bytes with the signing secret and compares it with `X-Shopify-Hmac-Sha256` using `crypto.timingSafeEqual`. A missing or wrong signature is `401`.
3. Remembers the last 10,000 `X-Shopify-Webhook-Id` values. A retry carries the same id, so a repeat is acknowledged with `200` and not handled twice.

```sh
ARCHWAY_WEBHOOK_SECRET=<secret> node examples/webhook-receiver/server.ts
```

| Variable | Purpose |
| --- | --- |
| `ARCHWAY_WEBHOOK_SECRET` | Required. For a subscription a person or agent made, the shop's signing secret: an owner reads it from `GET /admin/v1/orgs/<orgId>/webhooks/signing-secret`. For an app's own subscriptions, the app's client secret. |
| `PORT` | Default `8787`. |
| `HOST` | Default `127.0.0.1`. Set it to the Docker bridge address (usually `172.17.0.1`) when a Compose engine on Linux must reach the receiver. |

Subscribe it with `cm.webhook.subscribe` (Admin, the admin API or the MCP tool `cm_webhook_subscribe`). The memory of webhook IDs lasts only for the life of the process, so store IDs in your database if a restart must not repeat work.

## Deliver to a local receiver

By default the engine sends webhooks only to `https://` addresses on public hosts. It refuses `http://`, loopback addresses (`127.0.0.1`, `localhost`), private ranges and `.local` or `.internal` names, both when you subscribe and when it delivers. A plain `http://127.0.0.1:8787/` subscription fails until you set `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` on the engine.

The engine ignores `ARCHWAY_WEBHOOKS_ALLOW_HTTP` on a live deployment (`NODE_ENV=production`, `VERCEL_ENV=production` or a live Stripe key), so it only ever loosens a local or preview engine. The engine sends a delivery right after the write that queued it, and the scheduler's `/internal/webhooks/deliver` route retries due deliveries every minute.

Pick the setup that matches where the engine runs.

**Engine on the host** (`node src/server.ts`, see [docs/RUNBOOK.md](../../docs/RUNBOOK.md)). Start it with `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` and subscribe `http://127.0.0.1:8787/`.

**Engine in Docker Compose** (`./scripts/quickstart.sh`). Inside the `app` container `127.0.0.1` is the container itself, so subscribe `http://host.docker.internal:8787/` instead. `docker-compose.yml` forwards `ARCHWAY_WEBHOOKS_ALLOW_HTTP` from `.env`, so set `ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` in `.env` and apply it with `docker compose up -d --wait`. On Linux (where `host.docker.internal` is not mapped automatically) or when using `docker-compose.prebuilt.yml`, add a `docker-compose.override.yml` beside it:

```yaml
services:
  app:
    environment:
      ARCHWAY_WEBHOOKS_ALLOW_HTTP: "1"
    extra_hosts:
      - "host.docker.internal:host-gateway"
```

Then apply it with `docker compose up -d --wait`. Compose reads the override file automatically. With `--prebuilt`, pass both files with `docker compose -f docker-compose.prebuilt.yml -f docker-compose.override.yml up -d --wait`.

Docker Desktop on macOS and Windows forwards `host.docker.internal` to services on the host's loopback, so the default `HOST=127.0.0.1` works. On Linux, `host-gateway` is the Docker bridge address, so start the receiver with `HOST=172.17.0.1` (check yours with `ip -4 addr show docker0`).
