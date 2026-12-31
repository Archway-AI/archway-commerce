# Shopify SDK drop-in

`index.ts` uses Shopify's own `@shopify/admin-api-client` package, unmodified and already in the workspace's dependencies, against a local engine. It reads the shop and its first five products and prints `extensions.cost`.

The client always builds an `https://<storeDomain>/admin/api/...` URL. A deployed engine serves your shop's domain over HTTPS, so there you set `storeDomain` and nothing else. On a laptop the engine is plain HTTP on `127.0.0.1:4318`, so the script passes the client's documented `customFetchApi` option to send the same path, headers and body there.

Install the workspace dependencies once, then run the script:

```sh
pnpm install --frozen-lockfile
ARCHWAY_OWNER_KEY=<cmk_...> node examples/shopify-sdk-drop-in/index.ts
```

| Variable | Purpose |
| --- | --- |
| `ARCHWAY_OWNER_KEY` | Required. The `cmk_` owner key that `./scripts/quickstart.sh` printed, or an owner or staff key from `scripts/gov-keys.ts`, sent as `X-Shopify-Access-Token`. |
| `ARCHWAY_ADMIN_KEY`, `ARCHWAY_ADMIN_TOKEN` | Fallbacks, read in that order when `ARCHWAY_OWNER_KEY` is unset. The `ARCHWAY_ADMIN_TOKEN` in `.env` is the shared read-only token. |
| `ARCHWAY_API_URL` | Default `http://127.0.0.1:4318`. |
| `ARCHWAY_SHOP_DOMAIN` | The `storeDomain` the client is given. Default `archway-demo.myshopify.com`. |
