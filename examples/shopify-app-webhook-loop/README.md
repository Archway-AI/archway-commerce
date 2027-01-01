# Retry a Shopify app write and verify a webhook

Use a disposable shop. Each run creates one draft canvas tote and leaves it in the catalog. Start the [demo engine](../README.md#start-an-engine) and export the owner key it prints as `ARCHWAY_OWNER_KEY`. Run from the repository root with Node 26.

```sh
node examples/shopify-app-webhook-loop/index.ts
```

The app reads the shop and three products at most through `/admin/api/2026-10/graphql.json`. It sends `X-Shopify-Access-Token` on each request. Set `ARCHWAY_API_URL` to override `http://127.0.0.1:4318`.

1. The app sends `productCreate` with a fresh `Idempotency-Key` and puts that key in the title.
2. A local fixture signs the returned product ID and title with a temporary secret. The receiver checks the HMAC over the original bytes, the shop domain, the `products/create` topic and the product. It handles the first delivery and ignores a repeat with the same `X-Shopify-Webhook-Id`.
3. The app repeats the mutation with the original body and key. It requires the same ID and searches the catalog by title. A second matching product fails the run.

The [delivery worker](../../docs/webhooks.md) refuses loopback callbacks by default. The fixture exercises receiver logic only. It does not register a subscription or test outbox delivery. For external callbacks, see the [HTTP receiver](../webhook-receiver/). A deployed app should persist delivery IDs with its work and reuse the original write key across restarts.

## Test without a shop

```sh
node --test examples/shopify-app-webhook-loop/index.test.ts
```

The tests run the CLI against a local HTTP server. They also check refused writes, changed IDs, duplicate products, modified bytes and incorrect headers.
