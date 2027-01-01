# From a storefront cart to a full refund

Use Node 26 and a disposable Canadian demo shop. The example **places an order and consumes one unit of stock**. It refunds the item and shipping to the active demo gift card without restocking. Each run uses a fresh buyer email and creates a separate order.

## Run without a shop

From the repository root, run the HTTP tests. They use a local server and require no keys.

```sh
node --test examples/storefront-to-refund/index.test.ts
```

## Run against the demo shop

Use an engine with the zero-balance checkout review page. Older builds can place the order on GET. The example stops on that redirect, so check Merchant Admin before retrying.

Run `./scripts/quickstart.sh` and export the [demo owner key](../README.md#keys) it prints. Keep enough balance on `DEMO-GIFT-CARD-2026` to cover shipping as well as the discounted item.

```sh
export ARCHWAY_OWNER_KEY=cmk_...
node examples/storefront-to-refund/index.ts
```

The client defaults to `http://127.0.0.1:4318` and the demo Storefront token. Set `ARCHWAY_API_URL` and `ARCHWAY_STOREFRONT_TOKEN` for another local demo instance.

## What to check

1. Storefront GraphQL picks a shippable variant and creates a cart with an Ottawa address, buyer email, `WELCOME10` and the gift card.
2. GET must return HTTP 200. The client submits the review form's hidden fields by POST and follows the 303 to `/orders/thanks`.
3. Admin GraphQL must find the exact receipt number and buyer email with status `PAID`. The shopper owes zero because the gift card paid the order total.
4. The client fulfills the order and requests a refund for the line and all shipping. It reads the order again by ID and requires `REFUNDED` and the original amount and currency.

If an operation needs approval or fails after checkout, inspect the order in Merchant Admin. A new run starts a new cart.
