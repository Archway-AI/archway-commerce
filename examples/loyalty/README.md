# Loyalty module

`module.ts` is a complete Commerce module built with `@archway/commerce-sdk` (`packages/sdk`). Commerce installs it by default through `src/modules/installed.ts`, so it runs on every quickstart engine.

It awards 10 points when an order is paid, takes them back when the order is fully refunded or cancelled, and lets staff redeem points for a non-monetary reward. The balance never goes below zero.

| Part | What it declares |
| --- | --- |
| Actions | `cm.loyalty.earn` (level 2), `cm.loyalty.reverse` (level 2) and `cm.loyalty.redeem` (level 1, so a person approves each redemption) |
| Subscriptions | `orders/paid` runs `earn`. `refunds/create` and `orders/cancelled` run `reverse`. |
| Read | `balance`, served at `GET /admin/v1/orgs/:orgId/modules/loyalty/balance?customerId=<gid>` |
| Events | `loyalty/earned`, `loyalty/reversed` and `loyalty/redeemed`, written to the outbox in the action's transaction |
| Privacy | `export` adds balances, awarded orders and events to a customer data request. `redact` deletes them and closes queued events. |
| Migrations | `migrations/0001_points.sql` to `0004_table_comments.sql`, applied after the core migrations with their own numbering |

## Try it

With the owner key from `./scripts/quickstart.sh` in `ARCHWAY_OWNER_KEY`, read a customer's balance. Get a customer ID from Admin GraphQL (`customers(first: 1) { nodes { id } }`).

```sh
curl -fsS -G "http://127.0.0.1:4318/admin/v1/orgs/00000000-0000-4000-8000-000000000001/modules/loyalty/balance" \
  -H "Authorization: Bearer $ARCHWAY_OWNER_KEY" \
  --data-urlencode "customerId=gid://shopify/Customer/<id>"
```

The answer is `{"customerId":"gid://shopify/Customer/<id>","points":0}` until one of that customer's orders is paid.

## Build your own

Copy this folder, rename the module, and add it to `installedModules` in `src/modules/installed.ts`. [docs/modules.md](../../docs/modules.md) covers actions, reads, subscriptions, migrations and the rules every module must follow, such as constraining every query to the `orgId` the SDK passes.
