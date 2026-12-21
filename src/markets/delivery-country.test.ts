// P1-7: the market that prices a cart (its currency and fixed prices) is the market of the country the order ships to. A buyer who says they are
// in Canada but has the order delivered to the United States pays United States prices, as the shipping zone already assumes; and an order whose
// shipping address Stripe collected in another market's country than the checkout priced in is held for a person.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { marketWorld, startCheckout } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

describe("market and delivery country", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("mktdelivery"); });
  after(async () => { await w.done(); });

  const cart = async (buyerCountry: string, deliveryCountry: string) => {
    const { cart, userErrors } = await writeCart({ ...w.shop.ctx, country: buyerCountry }, {
      kind: "create", input: {
        lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
        buyerIdentity: { email: "ada@example.com", countryCode: buyerCountry, deliveryAddressPreferences: [{ deliveryAddress: { country: deliveryCountry, address1: "1 Main St", city: "Springfield", zip: "12345" } }] },
      },
    });
    assert.ok(cart, JSON.stringify(userErrors));
    return cart;
  };

  test("a Canadian buyer shipping to the United States is priced in the United States market", async () => {
    const { checkout } = await startCheckout(w, await cart("CA", "US"));
    assert.equal(checkout.currency, "USD");
    assert.equal(checkout.marketId, w.us.uuid);
    assert.equal(checkout.subtotalMinor, 1000n, "USD 10.00, not the Canadian fixed price of CAD 15.00");
  });

  test("a Canadian buyer shipping to Canada still pays the Canadian price", async () => {
    const { checkout } = await startCheckout(w, await cart("CA", "CA"));
    assert.equal(checkout.currency, "CAD");
    assert.equal(checkout.subtotalMinor, 1500n);
  });

  test("an order shipped to a country of another market than the checkout's is held", async () => {
    const { checkout } = await startCheckout(w, await cart("CA", "CA"));
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), currency: "cad",
      email: "ada@example.com", paymentIntent: "pi_test_mktdelivery_held", address: { country: "US", state: "NY", postalCode: "10001" },
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    assert.match(order.holdReason ?? "", /market/i);
  });
});
