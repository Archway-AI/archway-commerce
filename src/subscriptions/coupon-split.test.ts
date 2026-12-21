// pnpm verify fast: needs no database
// How Stripe spreads one amount_off coupon over a first invoice's lines, when the order cannot read Stripe's own receipt. The model is checked on
// Stripe's documented example (docs.stripe.com/billing/subscriptions/prorations, "Calculation logic for coupons applied to multiple subscription
// items"): 5.00 over 10.00 and 20.00 is 1.66 and 3.34.
import assert from "node:assert/strict";
import { test } from "node:test";
import { stripeCouponSplit } from "./checkout.ts";

test("Stripe's documented example: a 5.00 coupon over 10.00 and 20.00 is 1.66 and 3.34", () => {
  assert.deepEqual(stripeCouponSplit(500n, [1000n, 2000n]), [166n, 334n]);
});

test("each share is rounded down and the cents left over go to the largest line; the shares add up to the coupon and never pass a line", () => {
  assert.deepEqual(stripeCouponSplit(300n, [2000n, 500n]), [240n, 60n]);
  assert.deepEqual(stripeCouponSplit(300n, [1000n, 1000n]), [150n, 150n]);
  // Equal lines and a cent left over: it goes to the last of them.
  assert.deepEqual(stripeCouponSplit(5n, [10n, 10n]), [2n, 3n]);
  assert.deepEqual(stripeCouponSplit(100n, [100n, 500n]), [16n, 84n]);
  assert.deepEqual(stripeCouponSplit(0n, [100n, 500n]), [0n, 0n]);
  for (const [coupon, lines] of [[1n, [1n, 1n, 1n]], [7n, [3n, 3n, 1n]], [999n, [333n, 333n, 334n]]] as const) {
    const split = stripeCouponSplit(coupon, [...lines]);
    assert.equal(split.reduce((a, b) => a + b, 0n), coupon);
    split.forEach((s, i) => assert.ok(s <= lines[i]));
  }
});
