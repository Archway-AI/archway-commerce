// F3 on the product path: a cheap item in a market with price rounding keeps a positive price in the cart and at checkout (MKC rule 2).
// Before the fix, USD 0.30 was GBP 0.00 under whole-unit rounding and CAD 0.99 under .99 rounding.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { variants } from "../db/schema.ts";
import { cartIn, marketWorld, startCheckout } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

let w: MarketWorld;
before(async () => {
  w = await marketWorld("mkf3");
  await w.db.update(variants).set({ priceMinor: 30n }).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, w.shop.A.id)));
});
after(async () => { await w.done(); });

describe("F3: a positive price stays positive in a market that rounds prices", () => {
  test("a UK shopper (whole units, 0.79) pays GBP 0.24 for a USD 0.30 item, not GBP 0.00, and the checkout charges it", async () => {
    const cart = await cartIn(w, "GB", [{ variant: w.shop.A, quantity: 2 }]);
    assert.equal(cart.cart.currency, "GBP");
    assert.equal(cart.pricing.lines[0].unitMinor, 24n, "0.30 x 0.79 = 0.237: below the first whole unit, so not rounded");
    assert.equal(cart.pricing.subtotalMinor, 48n);
    const { checkout } = await startCheckout(w, cart);
    assert.equal(checkout.currency, "GBP");
    assert.ok(checkout.totalMinor !== null && checkout.totalMinor >= 48n, `checkout total ${checkout.totalMinor}`);
  });

  test("a Canadian shopper (.99 endings, 1.36) pays CAD 0.41, not CAD 0.99: rounding never moves a price by more than half a unit", async () => {
    const cart = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }]);
    assert.equal(cart.cart.currency, "CAD");
    assert.equal(cart.pricing.lines[0].unitMinor, 41n, "0.30 x 1.36 = 0.408: below the first .99 point");
  });
});
