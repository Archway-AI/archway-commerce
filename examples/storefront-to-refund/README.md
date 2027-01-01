# From a two-unit storefront cart to partial fulfillment and partial refund

Use Node 26 and a disposable Canadian demo shop. Each run creates a 2-unit physical order with a fresh buyer email, fulfills 1 of 2 units, and cancels and refunds the remaining unshipped unit with `@idempotent(key: $key)`. The 1 shipped unit remains fulfilled, and the script checks exact integer minor-unit money conservation (`currentTotal + totalRefunded = originalTotal`).

## Run without a shop

From the repository root, run the HTTP test suite. It exercises both zero-key gift-card mode and `--stripe-test` mode against loopback servers without credentials.

```sh
node --test examples/storefront-to-refund/index.test.ts
```

## Run against the demo shop in zero-key gift-card mode

Start the stack with `./scripts/quickstart.sh` and export the [demo owner key](../README.md#keys) it prints. Keep enough balance on `DEMO-GIFT-CARD-2026` to cover two discounted units and shipping.

```sh
export ARCHWAY_OWNER_KEY=cmk_...
node examples/storefront-to-refund/index.ts
```

The client defaults to `http://127.0.0.1:4318` and the demo Storefront token. Set `ARCHWAY_API_URL` and `ARCHWAY_STOREFRONT_TOKEN` for another local instance.

## Run in Stripe test mode

Configure Stripe test credentials on the disposable shop in Merchant Admin, then pass `--stripe-test` with `STRIPE_SECRET_KEY=sk_test_...`. The script refuses `sk_live_` and `rk_live_` keys before sending any request. When you set `STRIPE_WEBHOOK_SECRET=whsec_...`, `--stripe-test` confirms a test `PaymentIntent` on Stripe and settles the local order via a synthetic, locally signed `checkout.session.completed` webhook posted directly to the engine. That lets local testing run without an exposed Stripe webhook tunnel, while the Stripe Checkout Session itself remains `open` on Stripe test mode. Omit `STRIPE_WEBHOOK_SECRET` to complete the Checkout Session in a browser with `stripe listen` forwarding live webhooks.

```sh
export ARCHWAY_OWNER_KEY=cmk_...
export STRIPE_SECRET_KEY=sk_test_...
export STRIPE_WEBHOOK_SECRET=whsec_...
node examples/storefront-to-refund/index.ts --stripe-test
```

## What this example verifies

1. Storefront GraphQL picks the cheapest available shippable variant and creates a 2-unit cart with an Ottawa address, buyer email, and `WELCOME10`. Default mode applies `DEMO-GIFT-CARD-2026` for a zero-balance checkout. `--stripe-test` omits the gift card and checks that a positive amount is due.
2. Default mode opens `checkoutUrl` with GET (requiring HTTP `200` review HTML, never an auto-order redirect), submits the hidden confirmation fields by POST, follows HTTP `303` to `/orders/thanks`, and reads `#order-number`. `--stripe-test` runs in two modes:
   - Synthetic webhook mode (`STRIPE_WEBHOOK_SECRET` set): reads the open Stripe test-mode Checkout Session, confirms a `pm_card_visa` test `PaymentIntent`, and settles the local order via a locally signed `checkout.session.completed` webhook posted directly to the engine. The Stripe Checkout Session remains `open` on Stripe test mode.
   - Browser sandbox mode (no `STRIPE_WEBHOOK_SECRET`): creates zero stray `PaymentIntent` objects, prints the Checkout Session URL to complete in a browser while `stripe listen` forwards the live webhook, polls for local order settlement, and verifies that the created order links to the completed Checkout Session's `PaymentIntent`.
3. Admin GraphQL verifies the `PAID`, `UNFULFILLED` order with line quantity `2` and fulfillment order remaining quantity `2`.
4. Admin GraphQL `fulfillmentCreate` fulfills exactly `1` of the `2` units. The script rereads the order and requires `displayFulfillmentStatus: "PARTIALLY_FULFILLED"` with `remainingQuantity: 1` and `1` shipped unit.
5. Admin GraphQL `refundCreate` with `@idempotent(key: $key)` cancels and refunds the `1` unshipped unit (`restockType: "CANCEL"`).
6. Final readback by order ID verifies `displayFinancialStatus: "PARTIALLY_REFUNDED"`, `1` shipped unit remaining fulfilled (`displayFulfillmentStatus: "FULFILLED"`, remaining open quantity `0`), matching currencies, and exact integer minor-unit conservation where `currentTotalPriceSet + totalRefundedSet` equals `totalPriceSet`.
