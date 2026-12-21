// Tax applies per market and country. Stripe Tax is asked in the order's currency for the shopper's country, the
// tax on the order is in that currency, and its shop-currency figure converts at the rate the checkout froze. A tax-inclusive market (GB) asks Stripe Tax
// for the tax inside its prices (TAX-02).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { cartIn, marketWorld, startCheckout } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

let w: MarketWorld;
before(async () => { w = await marketWorld("mq7btax"); await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId)); });
after(async () => { await w.done(); });

/** The shopper pays and Stripe Tax, which runs inside Checkout, reports `tax` on the session (in the session's currency). */
async function payWithTax(country: string, address: Record<string, string>, tax: number, n: number) {
  const { checkout, session } = await startCheckout(w, await cartIn(w, country, [{ variant: w.shop.A, quantity: 1 }], [], address));
  const event = stripeEvent("checkout.session.completed", {
    ...sessionObject({ checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor) + tax, currency: checkout.currency.toLowerCase(),
      paymentStatus: "paid", email: "ada@example.com", paymentIntent: `pi_test_tax_${n}` }),
    total_details: { amount_tax: tax, amount_shipping: Number(checkout.shippingMinor) },
  });
  assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
  return { order, session };
}

describe("tax per market and country, in the order's currency, at the frozen rate", () => {
  test("a Canadian market order is taxed by Stripe in CAD, and its shop-currency tax converts at the rate frozen on the order", async () => {
    const { order, session } = await payWithTax("CA", { address1: "12 Main", city: "Ottawa", province: "ON", zip: "K1A 0B1" }, 250, 951);
    assert.equal(session.params.line_items?.[0].price_data?.currency, "cad", "the session is in the market's currency");
    assert.equal(session.params.automatic_tax?.enabled, true, "Stripe Tax calculates inside Checkout");
    assert.deepEqual([order.currency, order.taxMinor, order.shopCurrency], ["CAD", 250n, "USD"]);
    assert.equal(Number(order.exchangeRate), 1.36);
    assert.equal(order.shopTaxMinor, 184n, "CAD 2.50 at 1.36 is USD 1.84");
  });

  test("a US order in the shop's currency carries tax in USD and no shop-currency copy", async () => {
    const { order, session } = await payWithTax("US", { address1: "1 Main St", city: "Austin", province: "TX", zip: "78701" }, 90, 952);
    assert.equal(session.params.line_items?.[0].price_data?.currency, "usd");
    assert.deepEqual([order.currency, order.taxMinor, order.shopTaxMinor], ["USD", 90n, null]);
  });

  test("a tax-inclusive market (GB) asks Stripe Tax for the tax inside its prices, and the order is the gross with that tax stored beside its net; a split Stripe did not itemize is flagged", async () => {
    const { checkout, session } = await startCheckout(w, await cartIn(w, "GB", [{ variant: w.shop.A, quantity: 1 }]));
    assert.equal(checkout.taxesIncluded, true);
    assert.deepEqual(session.params.line_items?.map((l) => l.price_data?.tax_behavior), ["inclusive"]);
    const tax = 300;
    const event = stripeEvent("checkout.session.completed", {
      ...sessionObject({ checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), currency: checkout.currency.toLowerCase(),
        paymentStatus: "paid", email: "ada@example.com", paymentIntent: "pi_test_tax_953", address: { country: "GB", postalCode: "SW1A 1AA" } }),
      total_details: { amount_tax: tax, amount_shipping: Number(checkout.shippingMinor) },
    });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    assert.deepEqual([order.taxesIncluded, order.totalMinor, order.taxMinor], [true, checkout.totalMinor, 300n], "the gross is charged once; the tax is inside it");
    assert.match(order.attentionReason ?? "", /did not say the tax on shipping/, "a session without its shipping tax keeps a documented split, for a person to see");
  });
});
