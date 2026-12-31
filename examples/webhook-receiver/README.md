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
| `PORT` | Default `8787`. The server listens on `127.0.0.1`. |

Subscribe it with `cm.webhook.subscribe` (Admin, the admin API or the MCP tool `cm_webhook_subscribe`). The engine sends to `https://` addresses, and to `http://` only on loopback. The memory of webhook ids lasts only for the life of the process, so store ids in your database if a restart must not repeat work.
