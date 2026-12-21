// Tax on draft orders: in a shop on Stripe Tax the draft's tax is calculated from its lines, shipping, address and the customer's tax exemption
// (Shopify's DraftOrderInput.taxExempt), never typed. Completing the draft carries the calculation to the order, and the sale's tax is recorded when it is paid.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { draftOrders, marketCountries, markets, orderLines, orders, shops } from "../db/schema.ts";
import { sweepStripeTax } from "../checkout/tax-sale.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

const ADDRESS = { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" };

describe("draft orders calculate tax", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("drafttax", { stockA: 20 });
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1300;
  });
  after(async () => { await w.done(); });

  const make = async (body: Record<string, unknown> = {}, status = 201) => (await w.ok("POST", "/draft-orders", { email: "Buyer@Example.com", lines: [{ variantId: w.shop.B.id, quantity: 2 }], ...body }, status)).draftOrder as Json;
  const orderOf = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  test("inclusive drafts keep gross payment prices across a shop change and complete into net lines and shipping", async t => {
    const setDefault = (pricesIncludeTax: boolean) => w.t.db.update(shops).set({ pricesIncludeTax }).where(eq(shops.orgId, w.shop.orgId));
    t.after(async () => { await setDefault(false); });
    await setDefault(true);
    const d = await make({ discountMinor: 500, shipping: { title: "Courier", priceMinor: 700 }, shippingAddress: ADDRESS });
    assert.equal(d.taxesIncluded, true);
    assert.deepEqual(d.totals, { subtotalMinor: "2000", discountMinor: "500", shippingMinor: "700", taxMinor: "253", totalMinor: "2200" });
    assert.equal((await w.events("draft_orders/create")).find(p => p.name === d.name)!.taxes_included, true);
    const [saved] = await w.t.db.select().from(draftOrders).where(eq(draftOrders.id, d.id));
    assert.deepEqual([saved.taxesIncluded, saved.subtotalMinor, saved.shippingMinor], [true, 1827n, 620n]);
    await setDefault(false);
    const { draftOrder } = await w.ok("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, note: "keep prices" });
    assert.deepEqual(draftOrder.totals, d.totals);
    const call = w.stripe.taxCalls.at(-1)!;
    assert.deepEqual(call.line_items!.map(l => [l.quantity, l.amount, l.tax_behavior]), [[2, 1500, "inclusive"]]);
    assert.deepEqual(call.shipping_cost, { amount: 700, tax_behavior: "inclusive" });
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: draftOrder.version }, 201);
    const order = await orderOf(done.order.id);
    assert.deepEqual([order.taxesIncluded, order.subtotalMinor, order.shippingMinor, order.shippingTaxMinor, order.taxMinor, order.totalMinor],
      [true, 1827n, 620n, 80n, 253n, 2200n]);
    const session = w.stripe.sessions.get(order.stripeCheckoutSessionId!)!;
    assert.deepEqual(session.params.line_items!.map(l => [l.price_data!.unit_amount, l.quantity, l.price_data!.tax_behavior]),
      [[1000, 2, "inclusive"], [700, 1, "inclusive"]]);
    const rows = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id)).orderBy(orderLines.unitPriceMinor);
    assert.deepEqual(rows.map(l => [l.quantity, l.unitPriceMinor, l.taxMinor, l.taxReference]), [[1, 913n, 87n, "line-0"], [1, 914n, 86n, "line-0"]]);
    assert.deepEqual(await checkInvariants(w.t.pool), []);
  });

  test("a draft takes its destination market’s tax setting before the shop default", async () => {
    const { orgId } = w.shop;
    const marketId = randomUUID();
    await w.t.db.insert(markets).values({ orgId, id: marketId, handle: "britain", name: "Britain", currency: "CAD", legacyId: 1n, taxInclusive: true });
    await w.t.db.insert(marketCountries).values({ orgId, marketId, country: "GB" });
    const d = await make({ shippingAddress: { address1: "1 City Road", city: "London", countryCode: "GB", zip: "EC1Y 1AA" } });
    assert.deepEqual([d.taxesIncluded, d.totals.totalMinor, d.tax.status], [true, "2000", "calculated"]);
  });

  test("the tax is Stripe Tax's for the lines after the draft's discount, the shipping and the address; the person cannot type it", async () => {
    const calls = w.stripe.taxCalls.length;
    const d = await make({ discountMinor: 500, shipping: { title: "Courier", priceMinor: 700 }, shippingAddress: ADDRESS });
    // 13% of (2000 - 500 + 700)
    assert.deepEqual(d.totals, { subtotalMinor: "2000", discountMinor: "500", shippingMinor: "700", taxMinor: "286", totalMinor: "2486" });
    assert.deepEqual([d.tax.status, d.taxExempt], ["calculated", false]);
    const call = w.stripe.taxCalls.at(-1)!;
    assert.equal(w.stripe.taxCalls.length, calls + 1);
    assert.deepEqual(call.line_items!.map((l) => [l.quantity, l.amount, l.tax_behavior]), [[2, 1500, "exclusive"]]);
    assert.deepEqual(call.shipping_cost, { amount: 700, tax_behavior: "exclusive" });
    assert.deepEqual(call.customer_details!.address, { country: "CA", state: "ON", postal_code: "M5V 2T6", city: "Toronto", line1: "1 King St" });
    assert.equal((await w.events("draft_orders/create")).find((p) => p.name === d.name)!.total_tax, "2.86");

    const typed = await w.admin("POST", "/draft-orders", { email: "a@b.co", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: ADDRESS, taxMinor: 130 });
    assert.equal(typed.status, 400, JSON.stringify(typed.json));
    assert.match(typed.json.error, /taxMinor/);
  });

  test("an update recalculates it; an update that changes nothing about the tax asks Stripe nothing new", async () => {
    const d = await make({ shippingAddress: ADDRESS, shipping: { title: "Courier", priceMinor: 700 } });
    assert.equal(d.totals.taxMinor, "351"); // 13% of (2000 + 700)
    const u = await w.ok("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, lines: [{ variantId: w.shop.B.id, quantity: 3 }] });
    assert.deepEqual([u.draftOrder.totals.taxMinor, u.draftOrder.totals.totalMinor], ["481", "4181"]); // 13% of (3000 + 700)
    const calls = w.stripe.taxCalls.length;
    const same = await w.ok("PATCH", `/draft-orders/${d.id}`, { expectedVersion: u.draftOrder.version, note: "just a note" });
    assert.equal(same.draftOrder.totals.taxMinor, "481");
    assert.equal(w.stripe.taxCalls.length, calls + 1, "the calculation is asked again with the same key, which Stripe answers once");
    assert.equal(w.stripe.taxCalls.at(-1)!.line_items![0].amount, 3000);
  });

  test("taxExempt on the draft (DraftOrderInput.taxExempt), or a tax-exempt customer, means no tax and no question to Stripe", async () => {
    const calls = w.stripe.taxCalls.length;
    const d = await make({ shippingAddress: ADDRESS, taxExempt: true });
    assert.deepEqual([d.totals.taxMinor, d.taxExempt, d.tax.status], ["0", true, "exempt"]);
    const shopify = await make({ lineItems: [{ variantId: w.shop.B.id, quantity: 1 }], lines: undefined, shippingAddress: ADDRESS, taxExempt: true });
    assert.deepEqual([shopify.totals.taxMinor, shopify.taxExempt], ["0", true]);
    const created = await w.ok("POST", "/customers", { email: "exempt@example.com", taxExempt: true }, 201);
    const customer = (created.customer ?? created) as Json;
    const byCustomer = await make({ email: undefined, customerId: customer.id, shippingAddress: ADDRESS });
    assert.deepEqual([byCustomer.totals.taxMinor, byCustomer.tax.status], ["0", "exempt"]);
    assert.equal(w.stripe.taxCalls.length, calls);
    // Taking the exemption off calculates the tax.
    const back = await w.ok("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, taxExempt: false });
    assert.deepEqual([back.draftOrder.totals.taxMinor, back.draftOrder.tax.status], ["260", "calculated"]);
  });

  test("a draft's tax exemption stays in effect when its lines change before and after completion", async (t) => {
    const rate = w.stripe.taxRateBps;
    t.after(() => { w.stripe.taxRateBps = rate; });
    w.stripe.taxRateBps = 1000;
    const calls = w.stripe.taxCalls.length;
    const draft = await make({ shippingAddress: ADDRESS, taxExempt: true });
    const changed = (await w.ok("PATCH", `/draft-orders/${draft.id}`, {
      expectedVersion: draft.version, lines: [{ variantId: w.shop.B.id, quantity: 1 }],
    })).draftOrder;
    assert.deepEqual([changed.taxExempt, changed.totals.taxMinor], [true, "0"]);
    const done = await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: changed.version, paymentPending: true }, 201);
    assert.equal((await orderOf(done.order.id)).taxMinor, 0n);

    const { calculatedOrder } = await w.ok("POST", `/orders/${done.order.number}/edit-sessions`, {}, 201);
    const edit = `/edit-sessions/${calculatedOrder.id}`;
    const added = await w.ok("POST", `${edit}/custom-items`, {
      title: "Engraving", price: { amount: "10.00", currencyCode: "CAD" }, quantity: 1, requiresShipping: false,
    }, 201);
    assert.equal(added.calculatedOrder.totals.taxMinor, "0");
    const quoted = await w.ok("POST", `${edit}/recalculate-tax`, {});
    assert.deepEqual([quoted.calculatedOrder.tax.status, quoted.calculatedOrder.totals.taxMinor, quoted.calculatedOrder.totals.differenceMinor], ["calculated", "0", "1000"]);
    assert.equal(w.stripe.taxCalls.length, calls);
  });

  test("with no address the tax is pending and the draft cannot be completed; Stripe Tax down is the same, and an update gets it back", async () => {
    const d = await make();
    assert.deepEqual([d.totals.taxMinor, d.tax.status], ["0", "pending"]);
    assert.equal(d.tax.pendingReason, "no_address");
    const refused = await w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(refused.json.error, /tax has not been calculated/);

    w.stripe.failCalculateTax = true;
    const down = await make({ shippingAddress: ADDRESS });
    assert.deepEqual([down.totals.taxMinor, down.tax.status], ["0", "pending"]);
    assert.equal(down.tax.pendingReason, "calculation_unavailable");
    w.stripe.failCalculateTax = false;
    const fixed = await w.ok("PATCH", `/draft-orders/${down.id}`, { expectedVersion: down.version, shippingAddress: ADDRESS });
    assert.deepEqual([fixed.draftOrder.totals.taxMinor, fixed.draftOrder.tax.status], ["260", "calculated"]);
    assert.equal((await w.admin("POST", `/draft-orders/${down.id}/complete`, { expectedVersion: fixed.draftOrder.version })).status, 201);
  });

  test("completing carries the calculation to the order; the payment records the sale's tax once, and a refund of it reverses its share", async () => {
    const d = await make({ shippingAddress: ADDRESS, shipping: { title: "Courier", priceMinor: 700 } }); // tax 351, total 3051
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    const order = await orderOf(done.order.id);
    assert.deepEqual([order.taxMinor, order.totalMinor, order.taxTransactionId], [351n, 3051n, null]);
    assert.match(order.taxCalculationId!, /^taxcalc_taxcalc-/);
    const session = [...w.stripe.sessions.entries()].find(([id]) => id === order.stripeCheckoutSessionId)!;
    assert.deepEqual((session[1].params.line_items as Json[]).map((l) => [l.price_data.product_data.name, l.price_data.unit_amount]), [["Tee", 1000], ["Tax", 351], ["Courier", 700]]);

    const paid = stripeEvent("checkout.session.completed", { id: session[0], object: "checkout.session", metadata: { org_id: w.shop.orgId, draft_order_id: d.id, order_id: order.id }, payment_status: "paid", status: "complete", amount_total: 3051, currency: "cad", payment_intent: "pi_test_drafttax_1" });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const after = await orderOf(order.id);
    assert.equal(after.taxTransactionId, `tax_sale_${order.id}`);
    assert.equal([...w.stripe.taxSales.keys()].filter((k) => k === order.id).length, 1);

    const refund = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.id}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ amountMinor: 1130, reason: "Goodwill" }),
    });
    assert.equal(refund.status, 201, await refund.clone().text());
    const refundId = ((await refund.json()) as Json).refund.id as string;
    const call = w.stripe.refundCalls.at(-1)!;
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_drafttax_1", amountRefunded: 1130, orgId: w.shop.orgId, refunds: [{ id: refundId, amount: 1130, reason: "requested_by_customer", created: 1_800_000_500, metadata: call.params.metadata as Record<string, string> }] }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.deepEqual(w.stripe.taxReversals.filter((r) => r.transaction === `tax_sale_${order.id}`).map((r) => r.amountMinor), [1130]);
  });

  test("returning one paid draft item credits its 100 tax and excludes shipping tax", async (t) => {
    const rate = w.stripe.taxRateBps;
    t.after(() => { w.stripe.taxRateBps = rate; });
    w.stripe.taxRateBps = 1000;
    const draft = await make({ shippingAddress: ADDRESS, shipping: { title: "Courier", priceMinor: 500 } });
    const { order } = await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version, paymentPending: true }, 201);
    await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] }, 201);
    await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    const { refund } = await w.ok("GET", `/returns/${ret.id}`, undefined);
    assert.equal(refund.receivedValueMinor, "1100");
  });

  test("two separate returns share the one cent of tax paid on two units", async (t) => {
    const rate = w.stripe.taxRateBps;
    const fixed = w.stripe.taxAmount;
    t.after(() => { w.stripe.taxRateBps = rate; w.stripe.taxAmount = fixed; });
    w.stripe.taxRateBps = null;
    w.stripe.taxAmount = 1;
    const draft = await make({ shippingAddress: ADDRESS, lines: [{ title: "Small item", priceMinor: 100, quantity: 2 }] });
    const { order } = await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version, paymentPending: true }, 201);
    await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const credits = [];
    for (let unit = 0; unit < 2; unit++) {
      const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] }, 201);
      await w.ok("POST", `/returns/${ret.id}/approve`, {});
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
      credits.push((await w.ok("GET", `/returns/${ret.id}`, undefined)).refund.receivedValueMinor);
    }
    assert.deepEqual(credits, ["101", "100"]);
  });

  test("a draft order paid by hand has its tax recorded by the sweep; and an order that has none to record is left alone", async () => {
    const d = await make({ shippingAddress: ADDRESS });
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version, paymentPending: false }, 201);
    await w.t.pool.query("update base.cm__orders set captured_minor = total_minor, financial_status = 'paid' where org_id = $1 and id = $2", [w.shop.orgId, done.order.id]);
    assert.equal((await orderOf(done.order.id)).taxTransactionId, null);
    const result = await sweepStripeTax(w.t.db, w.stripe as unknown as StripePort);
    assert.ok(result.sales >= 1);
    assert.equal((await orderOf(done.order.id)).taxTransactionId, `tax_sale_${done.order.id}`);
    assert.deepEqual(await sweepStripeTax(w.t.db, w.stripe as unknown as StripePort), { sales: 0, refunds: 0, failed: 0 });
  });

  test("two identical new drafts have their own calculations, and a calculation too old to record stops completion until a save", async () => {
    const [one, two] = [await make({ shippingAddress: ADDRESS }), await make({ shippingAddress: ADDRESS })];
    const ids = (await w.t.pool.query("select tax_calculation_id from base.cm__draft_orders where org_id = $1 and id in ($2, $3)", [w.shop.orgId, one.id, two.id])).rows.map((r) => r.tax_calculation_id);
    assert.equal(new Set(ids).size, 2);
    await w.t.pool.query("update base.cm__draft_orders set updated_at = now() - interval '90 days' where org_id = $1 and id = $2", [w.shop.orgId, one.id]);
    const old = await w.admin("POST", `/draft-orders/${one.id}/complete`, { expectedVersion: one.version, paymentPending: false });
    assert.equal(old.status, 409, JSON.stringify(old.json));
    assert.match(old.json.error, /too old/);
    const saved = (await w.ok("PATCH", `/draft-orders/${one.id}`, { expectedVersion: one.version, note: "again" })).draftOrder;
    await w.ok("POST", `/draft-orders/${one.id}/complete`, { expectedVersion: saved.version, paymentPending: false }, 201);
  });

  test("a draft order's refund whose reversal failed is retried by the sweep", async () => {
    const d = await make({ shippingAddress: ADDRESS });
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version, paymentPending: false }, 201);
    await w.t.pool.query("update base.cm__orders set captured_minor = total_minor, financial_status = 'paid' where org_id = $1 and id = $2", [w.shop.orgId, done.order.id]);
    await sweepStripeTax(w.t.db, w.stripe as unknown as StripePort);
    await w.t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, gen_random_uuid(), $2, 500, 'succeeded')", [w.shop.orgId, done.order.id]);
    assert.equal((await sweepStripeTax(w.t.db, w.stripe as unknown as StripePort)).refunds, 1);
    assert.deepEqual(w.stripe.taxReversals.filter((r) => r.transaction === `tax_sale_${done.order.id}`).map((r) => r.amountMinor), [500]);
  });

});

// A shop that does not calculate tax types the draft's tax by hand. The draft's own exemption takes it off, as the customer's does: the draft, its order and
// its payment link carry no tax. The typed tax is not kept while the draft is exempt: taking the exemption off charges the tax typed with it.
describe("draft orders with tax typed by hand", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("drafttaxmanual", { stockA: 20 }); });
  after(async () => { await w.done(); });

  const make = async (body: Record<string, unknown> = {}) => (await w.ok("POST", "/draft-orders", { email: "buyer@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], taxMinor: 130, ...body }, 201)).draftOrder as Json;
  const patch = async (d: Json, body: Record<string, unknown>) => (await w.ok("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, ...body })).draftOrder as Json;
  /** What the payment link asks the customer to pay: every line of its Stripe Checkout session. */
  const linkAsks = () => {
    const session = [...w.stripe.sessions.values()].at(-1)!;
    return session.params.line_items!.reduce((sum, l) => sum + l.quantity! * Number(l.price_data!.unit_amount), 0);
  };
  const complete = async (d: Json) => (await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201)).order as Json;
  const orderOf = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  test("an update that only marks the draft exempt takes the typed tax off the draft, its order and its payment link", async () => {
    const d = await make();
    assert.deepEqual([d.totals.taxMinor, d.totals.totalMinor], ["130", "1130"]);
    const exempt = await patch(d, { taxExempt: true });
    assert.deepEqual([exempt.taxExempt, exempt.totals.taxMinor, exempt.totals.totalMinor], [true, "0", "1000"]);
    const order = await orderOf((await complete(exempt)).id);
    assert.deepEqual([order.taxMinor, order.totalMinor], [0n, 1000n]);
    assert.equal(linkAsks(), 1000);
  });

  test("taking the exemption off charges the tax typed with it", async () => {
    const exempt = await patch(await make(), { taxExempt: true });
    const back = await patch(exempt, { taxExempt: false, taxMinor: 130 });
    assert.deepEqual([back.taxExempt, back.totals.taxMinor, back.totals.totalMinor], [false, "130", "1130"]);
    await complete(back);
    assert.equal(linkAsks(), 1130);
  });

  test("TR4-R1 C: taking the exemption off with no tax typed is refused until the tax is typed again, 0 included", async () => {
    const exempt = await patch(await make(), { taxExempt: true });
    const refused = await w.admin("PATCH", `/draft-orders/${exempt.id}`, { expectedVersion: exempt.version, taxExempt: false });
    assert.equal(refused.status, 409);
    assert.match(String(refused.json.error), /taxMinor/);
    const still = (await w.ok("GET", `/draft-orders/${exempt.id}`, undefined)).draftOrder as Json;
    assert.deepEqual([still.taxExempt, still.version], [true, exempt.version], "nothing was saved");
    const none = await patch(still, { taxExempt: false, taxMinor: 0 });
    assert.deepEqual([none.taxExempt, none.totals.taxMinor], [false, "0"]);
    // Given from a tax-exempt customer to one who is not: the same.
    const created = await w.ok("POST", "/customers", { email: "exempt-c@example.com", taxExempt: true }, 201);
    const other = await w.ok("POST", "/customers", { email: "taxed-c@example.com" }, 201);
    const d = await make({ email: undefined, customerId: ((created.customer ?? created) as Json).id });
    const moved = await w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, customerId: ((other.customer ?? other) as Json).id });
    assert.equal(moved.status, 409);
    const typed = await patch(d, { customerId: ((other.customer ?? other) as Json).id, taxMinor: 130 });
    assert.deepEqual([typed.taxExempt, typed.totals.taxMinor], [false, "130"]);
    // Lines changed on a draft that stays exempt need no tax typed.
    assert.equal((await patch(await patch(await make(), { taxExempt: true }), { note: "still exempt" })).totals.taxMinor, "0");
  });

  test("a tax-exempt customer's draft carries no tax", async () => {
    const created = await w.ok("POST", "/customers", { email: "exempt-manual@example.com", taxExempt: true }, 201);
    const customer = (created.customer ?? created) as Json;
    const d = await make({ email: undefined, customerId: customer.id });
    assert.deepEqual([d.taxExempt, d.totals.taxMinor, d.totals.totalMinor], [true, "0", "1000"]);
    await complete(d);
    assert.equal(linkAsks(), 1000);
  });

  test("the catalogue declares every field a draft's events and an edit's orders/updated event carry", async () => {
    const declared = (topic: keyof typeof EVENT_CATALOGUE) => (EVENT_CATALOGUE[topic].payload as { properties: Record<string, unknown> }).properties;
    const undeclared = (topic: keyof typeof EVENT_CATALOGUE, payload: Json) => Object.keys(payload).filter((k) => !(k in declared(topic)));
    const d = await make();
    await patch(d, { taxExempt: true });
    for (const topic of ["draft_orders/create", "draft_orders/update"] as const) {
      const payload = (await w.events(topic)).at(-1)!;
      assert.ok("total_tax" in payload && "tax_exempt" in payload && "taxes_included" in payload, topic);
      assert.deepEqual(undeclared(topic, payload), [], topic);
    }
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
    const { calculatedOrder: s } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${line.id}/quantity`, { quantity: 1 });
    await w.ok("POST", `/edit-sessions/${s.id}/commit`, {}, 201);
    const updated = (await w.events("orders/updated")).at(-1)!;
    assert.ok("current_total_tax_minor" in updated);
    assert.deepEqual(undeclared("orders/updated", updated), []);
  });

  test("a draft saved exempt with its typed tax (before the exemption took it off) is not completed until it is saved again", async () => {
    const d = await make();
    await w.t.pool.query("update base.cm__draft_orders set tax_exempt = true where id = $1", [d.id]);
    const sessions = w.stripe.sessions.size;
    const refused = await w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(w.stripe.sessions.size, sessions);
    const saved = await patch(d, { taxExempt: true });
    assert.deepEqual([saved.totals.taxMinor, saved.totals.totalMinor], ["0", "1000"]);
    await complete(saved);
    assert.equal(linkAsks(), 1000);
  });
});
