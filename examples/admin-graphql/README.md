# Admin GraphQL

`products-orders.ts` calls `POST /admin/api/2026-10/graphql.json` the way a Shopify app does.

1. It reads the shop, three products and the three newest orders with `X-Shopify-Access-Token`, and prints the query cost from `extensions.cost`: actual and requested cost, and how much of the throttle bucket is left.
2. It creates a draft product with `productCreate`, sending an `Idempotency-Key`. It then sends the same mutation with the same key again and prints the same product id: a retry after a timeout cannot create a duplicate.

```sh
ARCHWAY_ADMIN_TOKEN=<cmk_...> node examples/admin-graphql/products-orders.ts
```

| Variable | Purpose |
| --- | --- |
| `ARCHWAY_ADMIN_TOKEN` | Required. An owner or staff key from `scripts/gov-keys.ts`. Every write is a governed action: a level 1 action answers as pending until a person approves it. |
| `ARCHWAY_API_URL` | Default `http://127.0.0.1:4318`. |

Example output:

```text
Example Shop  (cost 6/11, 1995 of 2000 left)
product  gid://shopify/Product/100  Tee
productCreate  gid://shopify/Product/1000000000000000  (cost 11/12, 1987 of 2000 left)
retry, same Idempotency-Key  gid://shopify/Product/1000000000000000  (the same product)
```
