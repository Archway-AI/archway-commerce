# Gift cards at checkout against real Stripe (test mode)

Run 2026-12-06 on `feat/g`, and again on `m1/v1` after the lane G merge, against the Stripe test-mode sandbox account (an `sk_test_` key loaded from the dev secret store; the engine refuses a live key).
The script makes checkouts through the real `startCheckout` against a throwaway database, then reads each Checkout Session back from Stripe.
It expires the sessions and deletes the coupons it made.

For a new run, set `DATABASE_URL` to the local database that holds the test shop and `ARCHWAY_SECRETS_KEY` to its encryption keyring. Supply the shop UUID. The verifier uses that shop’s stored Stripe test credential and settlement currency.

```
node scripts/verify-giftcard-stripe.ts --org <test-shop-uuid>
```

Result: 11 of 11 checks passed, both times. The second run took `STRIPE_SETTLEMENT_CURRENCY` from the environment, with no override. The cart is one CAD 10.00 item plus CAD 5.00 shipping (CAD 15.00).

## (a) Part gift card (CAD 12.00 of 15.00), hosted and elements

| Read back from Stripe | Value |
| --- | --- |
| `amount_subtotal` | 1500 |
| `total_details.amount_discount` | 1200 (the single `amount_off` coupon) |
| `amount_total` | 300 |
| line items | "Tee" 1000, discount 800; "Standard shipping" 500, discount 400 |
| `status`, `payment_status`, `payment_intent` | open, unpaid, none yet (Stripe makes it when the shopper pays) |

Shipping is a line item in a gift-card session (Archway adds it, and tax when there is some, as line items so the coupon covers them). Stripe
spreads the coupon over every line in proportion, so the discount reaches shipping. The amounts Stripe computed match `checkouts.gift_card_minor`.

## (b) Full gift card (CAD 20.00 on a CAD 15.00 order), hosted and elements

At creation Stripe returns `amount_total` 0, `amount_discount` 1500, `mode` payment, `status` open, `payment_status` **unpaid**, `payment_intent` none.
`ui_mode` is `hosted_page` and `elements` as asked. Stripe accepts a zero-total session in both modes.

Not verified, because it needs a person at a browser: Stripe reports `payment_status: no_payment_required` and no PaymentIntent only when the
shopper submits the zero-total session. There is no server-side way to complete a Checkout Session (`POST /v1/checkout/sessions/{id}/confirm` and `/complete`
both answer 404 "Unrecognized request URL", checked 2026-12-06). What remains for a browser test, for each of hosted and elements:
open the session, submit it with no card, and confirm that `checkout.session.completed` arrives with `payment_status: no_payment_required` and
`payment_intent: null`, that the webhook makes one order with `captured_minor` 1500 and two payment rows (gift card 1500, no Stripe row), and that the gift card
hold becomes a sale. The order side of that event is covered by `src/giftcards/cart.test.ts` with a Stripe-shaped event.

## (c) Leftover below the minimum charge (CAD 14.75 card on CAD 15.00)

- Control: a plain session of CAD 15.00 with a CAD 14.75 coupon (CAD 0.25 due) is refused:
  `amount_too_small: The Checkout Session's total amount must convert to at least 50 cents. $0.25 CAD converts to approximately $0.18 USD.`
- With the guard, checkout takes CAD 14.14 from the card and Stripe holds a valid open session of CAD 0.86, in both modes.

Finding: the documented CAD minimum (0.50) is not the real one on this account. Stripe converts the charge into the settlement currency (this
account settles in USD) and holds it to that currency's minimum, so CAD 0.50 (about USD 0.35) is refused. `STRIPE_SETTLEMENT_CURRENCY=USD`
(set in the `dev` secret config; every other environment needs it too) makes the guard leaves at least the converted minimum (CAD 0.86: USD 0.50 at 0.70, with a 20% margin for the rate).
Without it the guard uses the table's CAD 0.50, and on this account the session is then refused by Stripe: the script fails at (c) and checkout answers
"The payment provider could not start this checkout". The margin is an estimate; Stripe's live rate decides.

## Not checked here

- `redeem_by` on the coupon equals the session's `expires_at`. Stripe accepted it at creation. Whether Stripe still honours the coupon for a payment submitted
  in the last second before `expires_at` was not tried.
- Stripe Tax transaction and reversal (`tax.transactions.createFromCalculation`, `createReversal` with `mode: partial`, `flat_amount` negative, and an idempotency key).
  The sandbox answers `stripe_tax_inactive: Stripe Tax isn't active for this account` to a tax calculation (checked 2026-12-06), so neither the sale record nor the
  reversal could be run against Stripe. The code follows Stripe's documented request (docs.stripe.com/tax/off-stripe, flat-amount partial reversal). Tests use the fake.
  What remains: turn on Stripe Tax in the test dashboard with a head office address, then make a calculation, record it, reverse part of it twice with the same key
  (expect one reversal) and read the reversal's `line_items` totals.
  An opt-in verification script now covers this end-to-end against a test-mode Stripe account: `scripts/verify-tax-refund-stripe.ts`.
  Run it once a test key with Stripe Tax active (origin address and an active registration, e.g. US-CA) is available:
  `DATABASE_URL=postgres://... ARCHWAY_SECRETS_KEY=... node scripts/verify-tax-refund-stripe.ts --org <test-shop-uuid>` or
  `DATABASE_URL=postgres://... STRIPE_SECRET_KEY=sk_test_... node scripts/verify-tax-refund-stripe.ts`.
