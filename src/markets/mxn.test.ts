// MXN is a checkout currency. Pesos have two decimals in ISO 4217 and at Stripe, so a centavo is the stored minor unit and the
// Stripe amount as it stands. Proven through the real routes: the exchange rate, a Mexico market, a cart priced in pesos, its Stripe session, the order.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { decimal, fractionDigits } from "../format.ts";
import { CHECKOUT_CURRENCIES, currency } from "../money/currencies.ts";
import { cartIn, marketWorld, startCheckout } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

describe("MXN: a Mexico market sells and checks out in pesos", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("mxn"); });
  after(async () => { await w.done(); });

  test("MXN has two decimals in the table, the formatter, Intl and Stripe", () => {
    assert.ok(CHECKOUT_CURRENCIES.includes("MXN"));
    assert.deepEqual([currency("MXN").exponent, currency("MXN").stripeExponent, fractionDigits("MXN")], [2, 2, 2]);
    assert.equal(new Intl.NumberFormat("en", { style: "currency", currency: "MXN" }).resolvedOptions().maximumFractionDigits, 2);
    for (const minor of [34500n, 34550n, 1n]) assert.equal(decimal(minor, "MXN"), decimal(minor, "USD"), "a centavo is a cent");
  });

  test("PUT /exchange-rates takes MXN", async () => {
    const res = await w.admin("PUT", "/exchange-rates", { quoteCurrency: "MXN", rate: "17.25", source: "manual" });
    assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.json));
    assert.deepEqual([res.json.exchangeRate.baseCurrency, res.json.exchangeRate.quoteCurrency], ["USD", "MXN"]);
  });

  test("a Mexico market prices the cart in pesos, the Stripe session asks for centavos, and the order is in MXN", async () => {
    const created = await w.admin("POST", "/markets", { name: "Mexico", regions: [{ countryCode: "MX" }], currencySettings: { baseCurrency: "MXN" } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const cart = await cartIn(w, "MX", [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 2 }]);
    assert.equal(cart.cart.currency, "MXN");
    const { checkout, session } = await startCheckout(w, cart);
    assert.equal(checkout.currency, "MXN");
    // USD 20.00 and 10.00 at 17.25: MXN 345.00 and 172.50.
    const items = session.params.line_items as { quantity: number; price_data: { currency: string; unit_amount: number } }[];
    assert.ok(items.every((i) => i.price_data.currency === "mxn"));
    assert.deepEqual(items.map((i) => [i.price_data.unit_amount, i.quantity]).sort((a, b) => a[0] - b[0]), [[17250, 2], [34500, 1]]);
    assert.equal(checkout.subtotalMinor, 34500n + 2n * 17250n);

    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), currency: "mxn",
      paymentStatus: "paid", email: "ada@example.com", paymentIntent: "pi_test_mxn_1", address: { country: "MX", state: "CMX", postalCode: "06600" },
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    assert.equal(order.currency, "MXN");
    assert.equal(order.totalMinor, checkout.totalMinor);
    assert.equal(order.financialStatus, "paid");
    assert.equal(order.attentionReason, null, "Stripe's amount and currency agree with the order");
  });

  test("a currency the checkout does not take is still refused (JPY has no minor unit)", async () => {
    const res = await w.admin("PUT", "/exchange-rates", { quoteCurrency: "JPY", rate: "150", source: "manual" });
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(res.json), /MXN/, "the refusal lists the currencies the checkout takes");
  });
});
