// NATIVEMONEY2 (review round 2, P2-C): a market order's current subtotal, shipping and tax in shop money add up to the current total in shop money
// the order shows, after taxed edits and refunds. A USD shop sells to a Canada market in CAD. Each order goes through the shipped checkout, edit
// session and refund routes; the figures are the order webhook's (orders/updated) and Admin GraphQL's, worked out by hand below. The current total
// in shop money is the CAD current total at the order's placed ratio (shop total / total), as before this change; its parts are as converted
// (stored while unchanged; a changed tax alone at the frozen rate, a changed subtotal or shipping at that ratio), and the first changed part of
// subtotal, shipping and tax takes the rest of the total (NATIVEMONEY3: the tax was the rest here before).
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
before(async () => {
  w = await orderWorld("nm2mktcurrent", { stockA: 500 });
  await w.db.update(shops).set({ currency: "USD", country: "US", flatShippingMinor: 0n, taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  await w.db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, w.shop.orgId));
  await w.ok("POST", "/markets", { name: "United States", primary: true, regions: [{ countryCode: "US" }], currencySettings: { baseCurrency: "USD" } }, 201);
  market = (await w.ok("POST", "/markets", { name: "Canada", regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" }, rounding: "NONE",
    exchangeRate: { rate: "2.0", source: "test" } }, 201)).market.uuid;
});
after(async () => { await w.done(); });

/** The Canada market converts at `rate` CAD per USD, A costs `cad` there, and the shop's flat shipping is `shippingUsd` (minor units). */
async function sell(rate: string, cad: string, shippingUsd: bigint) {
  const { rows: [m] } = await w.t.pool.query("select version from base.cm__markets where id=$1", [market]);
  await w.ok("PATCH", `/markets/${market}`, { exchangeRate: { rate, source: "test" }, expectedVersion: m.version }, 200);
  await w.ok("PUT", `/markets/${market}/prices`, { prices: [{ variantId: w.shop.A.gid, price: { amount: cad, currencyCode: "CAD" } }] });
  await w.db.update(shops).set({ flatShippingMinor: shippingUsd }).where(eq(shops.orgId, w.shop.orgId));
}

let n = 0;
/** A CAD order of `quantity` units of A, Stripe Tax charging `tax` (minor units), `shippingTax` of it on the shipping. */
async function order(quantity: number, tax: number, shippingTax = 0) {
  const cart = await cartIn(w, "CA", [{ variant: w.shop.A, quantity }]);
  const res = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
  assert.ok(res.status === 200 || res.status === 303, `${res.status}`);
  const [c] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.cart.id), eq(checkouts.status, "open")));
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: c.id, orgId: w.shop.orgId, sessionId: c.stripeSessionId!, amountTotal: Number(c.totalMinor) + tax, currency: "cad",
    tax: { amount: tax }, shipping: { amount: Number(c.shippingMinor ?? 0n), tax: shippingTax }, email: "ada@example.com", paymentIntent: `pi_nm2_mktcur_${++n}`,
  }));
  assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  const [o] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, c.id)));
  assert.deepEqual([o.currency.trim(), o.shopCurrency?.trim()], ["CAD", "USD"]);
  const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id=$1", [o.id]);
  return { ...o, line: line.id as string };
}

/** A taxed edit of A's quantity through the shipped edit session, Stripe Tax at `bps`. */
async function edit(o: { number: number; line: string }, quantity: number, bps: number) {
  w.stripe.taxRateBps = bps;
  try {
    const s = (await w.ok("POST", `/orders/${o.number}/edit-sessions`, { by: "nm2" }, 201)).calculatedOrder as Json;
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${o.line}/quantity`, { quantity }, 200);
    await w.admin("POST", `/edit-sessions/${s.id}/recalculate-tax`, {});
    await w.ok("POST", `/edit-sessions/${s.id}/commit`, { by: "nm2", collectBalance: "later" }, 201);
  } finally {
    w.stripe.taxRateBps = null;
  }
}
const refund = (o: { number: number }, body: Json) => w.ok("POST", `/orders/${o.number}/refunds`, { reason: "nm2", ...body }, 201);

/** [subtotal, shipping, tax, total] of the current money, in the shop's USD and the order's CAD, as the latest orders/* webhook body shows it. */
async function current(o: { legacyId: bigint }) {
  const bodies = (await Promise.all(["orders/create", "orders/updated", "orders/edited"].map((t) => w.rendered(t)))).flat().map((h) => h.body);
  const body = bodies.find((b) => b.id === Number(o.legacyId))!;
  const sets = ["current_subtotal_price_set", "current_shipping_price_set", "current_total_tax_set", "current_total_price_set"].map((k) => body[k]);
  const usd = sets.map((s) => s.shop_money.amount as string), cad = sets.map((s) => s.presentment_money.amount as string);
  // The parts add up to the total in each currency.
  for (const [name, parts] of [["USD", usd], ["CAD", cad]] as const) {
    assert.equal(Math.round(parts.slice(0, 3).reduce((x, a) => x + Number(a) * 100, 0)), Math.round(Number(parts[3]) * 100), `${name} parts ${parts} add up`);
  }
  // Admin GraphQL's current subtotal is the webhook's.
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify({ query: "query($id: ID!) { order(id: $id) { currentSubtotalPriceSet { shopMoney { amount } presentmentMoney { amount } } } }",
      variables: { id: `gid://shopify/Order/${o.legacyId}` } }) });
  const g = ((await r.json()) as { data: { order: { currentSubtotalPriceSet: { shopMoney: { amount: string }; presentmentMoney: { amount: string } } } } }).data.order.currentSubtotalPriceSet;
  assert.deepEqual([Number(g.shopMoney.amount), Number(g.presentmentMoney.amount)], [Number(usd[0]), Number(cad[0])], "Admin GraphQL currentSubtotalPriceSet");
  return { usd: usd.map(Number), cad: cad.map(Number) };
}

test("Codex's case at CAD 2 per USD: one CAD 0.60 unit with 0.03 tax, edited at 5% to 2, 10 and 100 units", async () => {
  await sell("2.0", "0.60", 0n);
  // Placed: CAD 0.60 + 0.03 = 0.63; USD 0.30 + 0.02 (0.015 rounded) = 0.32. The order's ratio is 0.32 / 0.63.
  // n units: CAD n x 0.60 + n x 0.03. USD total = CAD total x 32/63; tax = CAD tax / 2; subtotal the rest.
  //   2: total 1.26 -> 0.64; tax 0.06 / 2 = 0.03; subtotal 0.61 (by hand 1.20 / 2 = 0.60, and the total's cent).
  //  10: total 6.30 -> 3.20; tax 0.30 / 2 = 0.15; subtotal 3.05 (by hand 3.00, and the total's 0.05).
  // 100: total 63.00 -> 32.00; tax 3.00 / 2 = 1.50; subtotal 30.50 (by hand 30.00: the total's own 0.50 over USD 31.50 comes from the placed ratio,
  //      as before this change; base showed 31.98 and 0.02).
  const cases: [number, number[], number[]][] = [
    [2, [0.61, 0, 0.03, 0.64], [1.2, 0, 0.06, 1.26]],
    [10, [3.05, 0, 0.15, 3.2], [6, 0, 0.3, 6.3]],
    [100, [30.5, 0, 1.5, 32], [60, 0, 3, 63]],
  ];
  for (const [units, usd, cad] of cases) {
    const o = await order(1, 3);
    assert.deepEqual(await current(o), { usd: [0.3, 0, 0.02, 0.32], cad: [0.6, 0, 0.03, 0.63] }, "as placed");
    await edit(o, units, 500);
    assert.deepEqual(await current(o), { usd, cad }, `after the edit to ${units}`);
  }
});

test("a CAD 40.00 item with 13% tax at USD 0.73 per CAD: edited up, edited down, refunded after an edit, refunded in part", async () => {
  // 1.3698630137 CAD per USD. Shipping USD 5.00 = CAD 6.85 with 0.89 tax. One unit: CAD 40.00 + 6.85 + 6.09 (5.20 + 0.89) = 52.94; USD 29.20 + 5.00 +
  // 4.45 = 38.65 as stored at the sale.
  await sell("1.3698630137", "40.00", 500n);
  const placedOne = { usd: [29.2, 5, 4.45, 38.65], cad: [40, 6.85, 6.09, 52.94] };

  // Up 1 -> 2: CAD 80.00 + 6.85 + 11.29 (6.09 + 5.20) = 98.14. USD total 98.14 x 3865/5294 = 71.6487 -> 71.65; subtotal 80.00 x 3865/5294 =
  // 58.4057 -> 58.41; shipping as stored 5.00; tax 71.65 - 58.41 - 5.00 = 8.24 (by hand 11.29 x 0.73 = 8.2417 -> 8.24).
  const up = await order(1, 609, 89);
  assert.deepEqual(await current(up), placedOne);
  await edit(up, 2, 1300);
  assert.deepEqual(await current(up), { usd: [58.41, 5, 8.24, 71.65], cad: [80, 6.85, 11.29, 98.14] });

  // Down 2 -> 1. Placed: CAD 80.00 + 6.85 + 11.29 = 98.14; USD as stored at the sale, each at the rate: 58.40 + 5.00 + 8.24 (8.2417) = 71.64. The
  // edit takes 40.00 and its 5.20 tax back: CAD 52.94; USD total 52.94 x 7164/9814 = 38.6450 -> 38.65; subtotal 40.00 x 7164/9814 = 29.1991 ->
  // 29.20; shipping as stored 5.00; tax 38.65 - 29.20 - 5.00 = 4.45 (by hand 6.09 x 0.73 = 4.4457 -> 4.45).
  const down = await order(2, 1129, 89);
  assert.deepEqual(await current(down), { usd: [58.4, 5, 8.24, 71.64], cad: [80, 6.85, 11.29, 98.14] }, "as placed");
  await edit(down, 1, 1300);
  assert.deepEqual(await current(down), placedOne);

  // Up 1 -> 3, then CAD 20.00 back by amount alone (goodwill takes nothing off the current figures): CAD 120.00 + 6.85 + 16.49 = 143.34; USD total
  // 143.34 x 3865/5294 = 104.6487 -> 104.65; subtotal 120.00 x 3865/5294 = 87.6086 -> 87.61; tax 104.65 - 87.61 - 5.00 = 12.04 (by hand 16.49 x 0.73
  // = 12.0377 -> 12.04).
  const refunded = await order(1, 609, 89);
  await edit(refunded, 3, 1300);
  await refund(refunded, { amountMinor: 2000 });
  assert.deepEqual(await current(refunded), { usd: [87.61, 5, 12.04, 104.65], cad: [120, 6.85, 16.49, 143.34] });

  // Two units, one refunded by line (40.00 + 5.20 tax): CAD 40.00 + 6.85 + 6.09 = 52.94; USD 29.20 + 5.00 + 4.45 = 38.65.
  const part = await order(2, 1129, 89);
  await refund(part, { refundLineItems: [{ lineItemId: part.line, quantity: 1, restockType: "NO_RESTOCK" }] });
  assert.deepEqual(await current(part), placedOne);
});
