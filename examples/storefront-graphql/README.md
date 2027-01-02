# Storefront GraphQL

Three scripts that call the Storefront API at `POST /api/2026-10/graphql.json` with `X-Shopify-Storefront-Access-Token`, the same requests a Hydrogen or Next.js storefront sends.

- `query.ts` prints the shop's name and its first five products with their price. It also exports the small `storefront()` helper the other scripts use.
- `cart-checkout.ts` finds the first variant for sale, runs `cartCreate`, then `cartLinesAdd` for one unit, and prints the cart total and its `checkoutUrl`. Send the buyer to that URL to pay.
- `discounts-and-gift-cards.ts` runs `cartCreate`, applies the seeded `WELCOME10` discount via `cartDiscountCodesUpdate`, and applies `DEMO-GIFT-CARD-2026` via `cartGiftCardCodesUpdate` to print the updated totals and `checkoutUrl`.

```sh
node examples/storefront-graphql/query.ts
node examples/storefront-graphql/cart-checkout.ts
node examples/storefront-graphql/discounts-and-gift-cards.ts
```

| Variable | Default |
| --- | --- |
| `ARCHWAY_API_URL` | `http://127.0.0.1:4318` |
| `ARCHWAY_STOREFRONT_TOKEN` | `prototype-not-a-secret`, the seeded demo shop's public token |

Example output against a seeded engine:

```text
cartCreate     gid://shopify/Cart/c1-9e48c7ab...?key=12d839bf...
cartLinesAdd   1 x Tee (Small), 1 item(s), 20.0 CAD
checkoutUrl    http://127.0.0.1:4318/checkouts/cn/c1-9e48c7ab...?key=12d839bf...
```
