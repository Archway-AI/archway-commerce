// After a market refund, a part of the current money in shop money is never below 0,
// and it is 0 when its presentment figure is 0. A changed tax is converted alone at the order's frozen rate. The rest that makes the parts add up to
// the current total goes to the subtotal, else the shipping, when it changed and still holds money; the tax never takes it. When no part can take
// it, the parts keep their figures and the total's own rounding (the placed ratio, as on base) shows as at most one cent apart.
// A USD shop sells to a Canada market in CAD. Each order goes through the shipped checkout and refund routes; the figures are the order webhook's
// and Admin GraphQL's, worked out by hand below.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkouts, orders, shops, variants } from "../db/schema.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { cartIn } from "./test-support.ts";

type Json = Record<string, any>;
let w: OrderWorld;
let market: string;
let australia: string;
before(async () => {
  w = await orderWorld("nm3mktparts", { stockA: 500 });
  await w.db.update(shops).set({ currency: "USD", country: "US", flatShippingMinor: 0n, taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  await w.db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, w.shop.orgId));
  await w.ok("POST", "/markets", { name: "United States", primary: true, regions: [{ countryCode: "US" }], currencySettings: { baseCurrency: "USD" } }, 201);
  market = (await w.ok("POST", "/markets", { name: "Canada", regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" }, rounding: "NONE",
    exchangeRate: { rate: "2.0", source: "test" } }, 201)).market.uuid;
  await w.ok("POST", "/discounts", { kind: "percentage", code: "HALF", percentOff: 50 }, 201);
  australia = (await w.ok("POST", "/markets", { name: "Australia", regions: [{ countryCode: "AU" }], currencySettings: { baseCurrency: "AUD" }, rounding: "NONE",
    exchangeRate: { rate: "1.5", source: "test" } }, 201)).market.uuid;
});
after(async () => { await w.done(); });

/** The Canada market converts at `rate` CAD per USD, A costs `cad` there, and the shop's flat shipping is `shippingUsd` (minor units). */
async function sell(rate: string, cad: string, shippingUsd: bigint) {
  const { rows: [m] } = await w.t.pool.query("select version from base.cm__markets where id=$1", [market]);
  await w.ok("PATCH", `/markets/${market}`, { exchangeRate: { rate, source: "test" }, expectedVersion: m.version }, 200);
  await w.ok("PUT", `/markets/${market}/prices`, { prices: [{ variantId: w.shop.A.gid, price: { amount: cad, currencyCode: "CAD" } }] });
  await w.db.update(shops).set({ flatShippingMinor: shippingUsd }).where(eq(shops.orgId, w.shop.orgId));
}
/** The Australia market (AUD 1.5 per USD) sells A at `aud`; the shop's flat shipping is USD 3.33, AUD 5.00 (4.995). */
async function sellAU(aud: string) {
  await w.ok("PUT", `/markets/${australia}/prices`, { prices: [{ variantId: w.shop.A.gid, price: { amount: aud, currencyCode: "AUD" } }] });
  await w.db.update(shops).set({ flatShippingMinor: 333n }).where(eq(shops.orgId, w.shop.orgId));
}

let n = 0;
/** An order of `quantity` units of A in Canada (CAD) or Australia (AUD), Stripe Tax charging `tax` (minor units), `shippingTax` of it on the shipping. */
async function order(tax: number, shippingTax: number, codes: string[] = [], quantity = 1, country = "CA") {
  const cart = await cartIn(w, country, [{ variant: w.shop.A, quantity }], codes);
  const res = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
  assert.ok(res.status === 200 || res.status === 303, `${res.status}`);
  const [c] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.cart.id), eq(checkouts.status, "open")));
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: c.id, orgId: w.shop.orgId, sessionId: c.stripeSessionId!, amountTotal: Number(c.totalMinor) + tax, currency: c.currency.trim().toLowerCase(),
    tax: { amount: tax }, shipping: { amount: Number(c.shippingMinor ?? 0n), tax: shippingTax }, email: "ada@example.com", paymentIntent: `pi_nm3_mkt_${++n}`,
  }));
  assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  const [o] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, c.id)));
  assert.equal(o.shopCurrency?.trim(), "USD");
  const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id=$1", [o.id]);
  return { ...o, line: line.id as string };
}
/** `quantity` units of the order's line refunded by line with their tax, through the shipped refund route. */
const refundLine = (o: { number: number; line: string }, quantity = 1) =>
  w.ok("POST", `/orders/${o.number}/refunds`, { reason: "nm3", refundLineItems: [{ lineItemId: o.line, quantity, restockType: "NO_RESTOCK" }] }, 201);
/** The order's stored shop money, [subtotal less discount, shipping, tax, total] in USD. */
const stored = (o: { shopSubtotalMinor: bigint | null; shopDiscountMinor: bigint | null; shopShippingMinor: bigint | null; shopTaxMinor: bigint | null; shopTotalMinor: bigint | null }) =>
  [Number(o.shopSubtotalMinor! - o.shopDiscountMinor!) / 100, Number(o.shopShippingMinor) / 100, Number(o.shopTaxMinor) / 100, Number(o.shopTotalMinor) / 100];

/** [subtotal, shipping, tax, total] of the current money in USD and in the order's currency (`cad`, AUD for Australia), as the latest orders/* webhook body shows it; Admin GraphQL's subtotal is the webhook's. */
async function current(o: { legacyId: bigint }) {
  const bodies = (await Promise.all(["orders/create", "orders/updated", "orders/edited"].map((t) => w.rendered(t)))).flat().map((h) => h.body);
  const body = [...bodies].reverse().find((b) => b.id === Number(o.legacyId))!;
  const sets = ["current_subtotal_price_set", "current_shipping_price_set", "current_total_tax_set", "current_total_price_set"].map((k) => body[k]);
  const usd = sets.map((s) => Number(s.shop_money.amount)), cad = sets.map((s) => Number(s.presentment_money.amount));
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify({ query: "query($id: ID!) { order(id: $id) { currentSubtotalPriceSet { shopMoney { amount } presentmentMoney { amount } } } }",
      variables: { id: `gid://shopify/Order/${o.legacyId}` } }) });
  const g = ((await r.json()) as { data: { order: { currentSubtotalPriceSet: { shopMoney: { amount: string }; presentmentMoney: { amount: string } } } } }).data.order.currentSubtotalPriceSet;
  assert.deepEqual([Number(g.shopMoney.amount), Number(g.presentmentMoney.amount)], [usd[0], cad[0]], "Admin GraphQL currentSubtotalPriceSet");
  return { usd, cad };
}

test("case A: CAD 3 per USD, one CAD 0.04 item with HALF, CAD 15.00 untaxed shipping; the item refunded leaves USD 0.00 / 5.00 / 0.00", async () => {
  await sell("3.0", "0.04", 500n);
  // Placed: CAD 0.04 - 0.02 + 15.00 = 15.02. USD: 0.04 / 3 = 0.0133 -> 0.01 less 0.02 / 3 = 0.0067 -> 0.01, so 0.00; shipping 5.00; total 5.00.
  const o = await order(0, 0, ["HALF"]);
  assert.deepEqual(stored(o), [0, 5, 0, 5]);
  await refundLine(o);
  // CAD 0.00 + 15.00 + 0.00 = 15.00. USD total at the placed ratio (as on base): 15.00 x 5.00 / 15.02 = 4.9933 -> 4.99. Subtotal and tax are 0.00
  // in CAD, so 0.00 in USD; shipping is unchanged, USD 5.00 as stored. The parts are 5.00 by hand; the total's own cent is the gap.
  assert.deepEqual(await current(o), { usd: [0, 5, 0, 4.99], cad: [0, 15, 0, 15] });
});

test("case A with tax: CAD 3 per USD, one CAD 0.10 item with HALF and CAD 0.01 tax, CAD 15.00 untaxed shipping; the item refunded leaves 0.00 / 5.00 / 0.00", async () => {
  await sell("3.0", "0.10", 500n);
  // Placed: CAD 0.10 - 0.05 + 15.00 + 0.01 = 15.06. USD: 0.10 / 3 = 0.0333 -> 0.03 less 0.05 / 3 = 0.0167 -> 0.02, so 0.01; shipping 5.00; tax
  // 0.01 / 3 = 0.0033 -> 0.00; total 5.01.
  const o = await order(1, 0, ["HALF"]);
  assert.deepEqual(stored(o), [0.01, 5, 0, 5.01]);
  await refundLine(o);
  // CAD 15.00. USD total 15.00 x 5.01 / 15.06 = 4.9900 -> 4.99. Subtotal and tax 0.00; shipping 5.00 as stored.
  assert.deepEqual(await current(o), { usd: [0, 5, 0, 4.99], cad: [0, 15, 0, 15] });
});

test("case B: CAD 2 per USD, one CAD 0.03 item with CAD 0.01 tax, CAD 10.00 untaxed shipping; the item and its tax refunded leave no USD tax", async () => {
  await sell("2.0", "0.03", 500n);
  // Placed: CAD 0.03 + 10.00 + 0.01 = 10.04. USD 0.015 -> 0.02, 5.00, 0.005 -> 0.01; total 5.03.
  const o = await order(1, 0);
  assert.deepEqual(stored(o), [0.02, 5, 0.01, 5.03]);
  await refundLine(o);
  // CAD 10.00. USD total 10.00 x 5.03 / 10.04 = 5.0100 -> 5.01. Subtotal and tax 0.00 in CAD, so 0.00 in USD; shipping 5.00 as stored.
  assert.deepEqual(await current(o), { usd: [0, 5, 0, 5.01], cad: [0, 10, 0, 10] });
});

test("a CAD 40.00 item with 13% tax at USD 0.73 per CAD, CAD 6.85 shipping: the item and its tax refunded leave shipping only", async () => {
  // 1.3698630137 CAD per USD; shipping USD 5.00 = CAD 6.85.
  await sell("1.3698630137", "40.00", 500n);
  // Untaxed shipping. Placed: CAD 40.00 + 6.85 + 5.20 = 52.05; USD 29.20 + 5.00 + 3.80 (5.20 x 0.73 = 3.796) = 38.00.
  const untaxed = await order(520, 0);
  assert.deepEqual(stored(untaxed), [29.2, 5, 3.8, 38]);
  await refundLine(untaxed);
  // CAD 6.85. USD total 6.85 x 38.00 / 52.05 = 5.0010 -> 5.00. Subtotal and tax 0.00; shipping 5.00.
  assert.deepEqual(await current(untaxed), { usd: [0, 5, 0, 5], cad: [0, 6.85, 0, 6.85] });

  // Shipping taxed 0.89. Placed: CAD 40.00 + 6.85 + 6.09 = 52.94; USD 29.20 + 5.00 + 4.45 = 38.65. The item and its 5.20 refunded: CAD 6.85 + 0.89
  // = 7.74. USD total 7.74 x 38.65 / 52.94 = 5.6508 -> 5.65; subtotal 0.00; shipping 5.00 as stored; tax 5.65 - 5.00 = 0.65 (by hand 0.89 x 0.73 =
  // 0.6497 -> 0.65).
  const taxed = await order(609, 89);
  assert.deepEqual(stored(taxed), [29.2, 5, 4.45, 38.65]);
  await refundLine(taxed);
  assert.deepEqual(await current(taxed), { usd: [0, 5, 0.65, 5.65], cad: [0, 6.85, 0.89, 7.74] });
});

test("AU1: AUD 1.5 per USD, three AUD 33.33 units with 10% tax, two refunded one at a time: the USD tax is its hand figure each time", async () => {
  await sellAU("33.33");
  // AUD 99.99 + 5.00 shipping + 10.50 tax (10.00 on the lines, 0.50 on the shipping) = 115.49. USD 99.99 / 1.5 = 66.66; 3.33; 10.50 / 1.5 = 7.00;
  // total 76.99.
  const o = await order(1050, 50, [], 3, "AU");
  assert.equal(o.shippingMinor, 500n);
  assert.deepEqual(stored(o), [66.66, 3.33, 7, 76.99]);
  // First unit: AUD 33.33 and its tax 10.00 x 1/3 = 3.33. AUD 66.66 + 5.00 + 7.17 = 78.83; USD total 78.83 x 76.99 / 115.49 = 52.5507 -> 52.55.
  // Tax 7.17 / 1.5 = 4.78 (base too: 7.00 less 3.33 x 7.00 / 10.50 = 2.22). Subtotal the rest: 52.55 - 3.33 - 4.78 = 44.44 (by hand 44.44).
  await refundLine(o);
  assert.deepEqual(await current(o), { usd: [44.44, 3.33, 4.78, 52.55], cad: [66.66, 5, 7.17, 78.83] });
  // Second unit: tax 10.00 x 2/3 = 6.67 refunded, 3.34 of it now. AUD 33.33 + 5.00 + 3.83 = 42.16; USD total 42.16 x 76.99 / 115.49 = 28.1052 -> 28.11.
  // Tax 3.83 / 1.5 = 2.5533 -> 2.55 (base too; head gave 2.56). Subtotal 28.11 - 3.33 - 2.55 = 22.23 (by hand 22.22: the total's cent; base 66.66).
  await refundLine(o);
  assert.deepEqual(await current(o), { usd: [22.23, 3.33, 2.55, 28.11], cad: [33.33, 5, 3.83, 42.16] });
});

test("the tax never takes the rest: AUD 1.5 per USD, three AUD 33.33 units, the taxed shipping refunded in full", async () => {
  await sellAU("33.33");
  const o = await order(1050, 50, [], 3, "AU");
  assert.deepEqual(stored(o), [66.66, 3.33, 7, 76.99]);
  await w.ok("POST", `/orders/${o.number}/refunds`, { reason: "nm3", shipping: { fullRefund: true } }, 201);
  // AUD 99.99 + 0 + 10.00 = 109.99; USD total 109.99 x 76.99 / 115.49 = 73.3226 -> 73.32. Subtotal unchanged, 66.66 as stored; shipping 0.00; tax
  // 10.00 / 1.5 = 6.6667 -> 6.67 (base 6.67). The parts are 73.33 by hand: the total's own cent is the gap.
  assert.deepEqual(await current(o), { usd: [66.66, 0, 6.67, 73.32], cad: [99.99, 0, 10, 109.99] });
});

test("the rest goes to the subtotal before the tax: AUD 1.5 per USD, five AUD 1.01 units with 20% tax, four refunded at once", async () => {
  await sellAU("1.01");
  // AUD 5.05 + 5.00 + 2.01 (1.01 on the lines, 1.00 on the shipping) = 12.06. USD 5.05 / 1.5 = 3.3667 -> 3.37; 3.33; 2.01 / 1.5 = 1.34; total 8.04.
  const o = await order(201, 100, [], 5, "AU");
  assert.deepEqual(stored(o), [3.37, 3.33, 1.34, 8.04]);
  // Four units: 4.04 and their tax 1.01 x 4/5 = 0.808 -> 0.81. AUD 1.01 + 5.00 + 1.20 = 7.21; USD total 7.21 x 8.04 / 12.06 = 4.8067 -> 4.81.
  // Tax 1.20 / 1.5 = 0.80 (base too). Subtotal 1.01 / 1.5 = 0.6733 -> 0.67, and the total's cent:
  // 4.81 - 3.33 - 0.80 = 0.68 (base 3.37). The tax is larger than the subtotal here, and it stays 0.80.
  await refundLine(o, 4);
  assert.deepEqual(await current(o), { usd: [0.68, 3.33, 0.8, 4.81], cad: [1.01, 5, 1.2, 7.21] });
});

test("a changed tax is converted alone at the frozen rate, not by the placed ratio: CAD 1.36 per USD, four CAD 1.75 units with 20% tax on the lines, two refunded", async () => {
  // Shipping USD 3.68 = CAD 5.00 (5.0048), untaxed. Placed: CAD 7.00 + 5.00 + 1.40 = 13.40; USD 7.00 / 1.36 = 5.1471 -> 5.15; 3.68; 1.40 / 1.36 =
  // 1.0294 -> 1.03; total 9.86.
  await sell("1.36", "1.75", 368n);
  const o = await order(140, 0, [], 4);
  assert.deepEqual(stored(o), [5.15, 3.68, 1.03, 9.86]);
  // Two units: 3.50 and their tax 0.70. CAD 3.50 + 5.00 + 0.70 = 9.20; USD total 9.20 x 9.86 / 13.40 = 6.7696 -> 6.77. Tax 0.70 / 1.36 = 0.5147 ->
  // 0.51 (base too: 1.03 less 0.70 x 1.03 / 1.40 = 0.515 -> 0.52; the placed ratio would give 0.70 x 9.86 / 13.40 = 0.5151 -> 0.52).
  // Subtotal 6.77 - 3.68 - 0.51 = 2.58 (by hand 3.50 / 1.36 = 2.5735 -> 2.57, and the total's cent; base 5.15).
  await refundLine(o, 2);
  assert.deepEqual(await current(o), { usd: [2.58, 3.68, 0.51, 6.77], cad: [3.5, 5, 0.7, 9.2] });
});

test("untaxed shipping refunded in full at USD 0.73 per CAD: USD shipping 0.00, the lines and their tax as stored", async () => {
  await sell("1.3698630137", "40.00", 500n);
  for (const [units, placedUsd, placedCad, nowUsd, nowCad] of [
    // CAD 40.00 + 6.85 + 5.20 = 52.05; USD 29.20 + 5.00 + 3.80 = 38.00. Shipping back: CAD 45.20; USD 45.20 x 38.00 / 52.05 = 32.9990 -> 33.00.
    [1, [29.2, 5, 3.8, 38], [40, 6.85, 5.2, 52.05], [29.2, 0, 3.8, 33], [40, 0, 5.2, 45.2]],
    // CAD 120.00 + 6.85 + 15.60 = 142.45; USD 87.60 + 5.00 + 11.39 (11.388) = 103.99. Shipping back: CAD 135.60; USD 135.60 x 103.99 / 142.45 =
    // 98.9895 -> 98.99.
    [3, [87.6, 5, 11.39, 103.99], [120, 6.85, 15.6, 142.45], [87.6, 0, 11.39, 98.99], [120, 0, 15.6, 135.6]],
  ] as const) {
    const o = await order(Math.round(4000 * units * 0.13), 0, [], units);
    assert.deepEqual(stored(o), placedUsd);
    assert.deepEqual(await current(o), { usd: placedUsd, cad: placedCad });
    await w.ok("POST", `/orders/${o.number}/refunds`, { reason: "nm3", shipping: { fullRefund: true } }, 201);
    assert.deepEqual(await current(o), { usd: nowUsd, cad: nowCad }, `${units} units`);
  }
});
