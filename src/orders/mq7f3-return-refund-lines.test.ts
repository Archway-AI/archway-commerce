// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// The refunds/create of a return's refund names the returned lines. The refund request keeps what each line is worth
// (cm__gov_requests.return_line_amounts, db/0713), so its webhook carries refund_line_items (restock_type "return", subtotal and tax split as the
// order line's). Before, the whole amount was a refund_discrepancy. A line's amount is what the request credited it, so a fee kept back (a restocking
// fee) or an exchange item netted off shows as the line paid back less than its value, as Shopify shows a partial line refund; nothing is left as an
// adjustment. On a taxed order, with a fee, and for an exchange's refund difference: the lines are the money paid back.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { derivedLegacyId } from "../admin-graphql/gids.ts";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders, shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

const cents = (s: string | number) => Math.round(Number(s) * 100);
const derived = (uuid: string) => Number(derivedLegacyId(uuid));

describe("a return's refund carries its lines", () => {
  let w: OrderWorld;
  let placed = 0;
  before(async () => { w = await orderWorld("f3retlines"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  async function taxedOrder() {
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxAmount = 130;
    const c = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 2 }], [], `buyer${++placed}@example.com`);
    const session = sessionObject({ checkoutId: c.checkout.id, orgId: w.shop.orgId, sessionId: c.sessionId,
      amountTotal: Number(c.checkout.totalMinor) + 130, paymentIntent: `pi_f3_retlines_${placed}`, tax: { amount: 130 } });
    // Stripe's list of the session's lines says the tax of each (src/checkout/orders.ts takes it onto the order line).
    const cartLines = c.checkout.lines as { lineId: string }[];
    const done = stripeEvent("checkout.session.completed", { ...session, line_items: { has_more: false, data: cartLines.map((l) => ({ metadata: { cart_line_id: l.lineId }, amount_tax: 130 })) } });
    assert.equal((await deliver(w.app, w.shop.orgId, done)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, c.sessionId)));
    await w.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxAmount = 0;
    return order;
  }

  async function refundedReturn(o: { fee?: number; exchange?: boolean } = {}) {
    // A Stripe Tax checkout taxed 1.30, as src/edge/tax-shipping.test.ts places one. Exchanges refuse a taxed order (store.ts), so the exchange's is untaxed.
    const order = o.exchange ? await w.place([{ variant: w.shop.A, quantity: 2 }]) : await taxedOrder();
    const { rows: [line] } = await w.t.pool.query("select id, tax_minor, unit_price_minor, quantity, discount_minor from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    if (!o.exchange) assert.ok(BigInt(line.tax_minor) > 0n, "the order is taxed");
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const item = { lineItemId: line.id, quantity: 1, returnReason: "SIZE_TOO_SMALL", ...(o.fee !== undefined ? { restockingFee: { percentage: o.fee } } : {}) };
    if (o.exchange) {
      // A (20.00) back for B (10.00): the exchange owes the buyer the difference, paid by settling it.
      const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [item], exchangeLineItems: [{ variantId: w.shop.B.id, quantity: 1 }] }, 201)).return;
      assert.ok(BigInt(ret.financialSummary.netDifferenceMinor) < 0n, "the exchange owes the buyer");
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
      await w.ok("POST", `/returns/${ret.id}/settle`, {}, 201);
    } else {
      const ret = (await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [item] }, 201)).return;
      const approved = (await w.ok("POST", `/returns/${ret.id}/approve`, {})).return;
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: approved.returnLineItems[0].id, quantity: 1 }] });
      await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201);
    }
    const got = (await w.rendered("refunds/create")).filter((r: Json) => r.row.id === order.legacyId.toString());
    assert.equal(got.length, 1, "one refunds/create");
    return { order, line, body: got[0].body as Json };
  }

  /** What a refund says it paid back: its lines, less its order adjustments (Shopify writes those as negatives). */
  const explained = (body: Json) => body.refund_line_items.reduce((n: number, l: Json) => n + cents(l.subtotal) + cents(l.total_tax), 0)
    - body.order_adjustments.reduce((n: number, a: Json) => n + cents(a.amount) + cents(a.tax_amount), 0);
  const paid = (body: Json) => body.transactions.reduce((n: number, t: Json) => n + cents(t.amount), 0);

  test("a taxed return refund names its line with its tax, and no amount is left as a discrepancy", async () => {
    const { line, body } = await refundedReturn();
    assert.deepEqual(body.refund_line_items.map((l: Json) => [l.line_item_id, l.quantity, l.restock_type]), [[derived(line.id), 1, "return"]]);
    const [l] = body.refund_line_items;
    assert.equal(cents(l.total_tax), Number(BigInt(line.tax_minor) / BigInt(line.quantity)), "the line's tax for one of its two units");
    assert.deepEqual(body.order_adjustments.map((a: Json) => a.kind), [], "nothing is left unexplained");
    assert.equal(explained(body), paid(body), "the lines are the money paid back");
  });

  test("a restocking fee is kept back from the line: no adjustment, and the line is the money paid back", async () => {
    const { line, body } = await refundedReturn({ fee: 10 });
    assert.deepEqual(body.refund_line_items.map((l: Json) => [l.line_item_id, l.quantity, l.restock_type]), [[derived(line.id), 1, "return"]]);
    assert.deepEqual(body.order_adjustments, []);
    const unitValue = Number((BigInt(line.unit_price_minor) * BigInt(line.quantity) - BigInt(line.discount_minor) + BigInt(line.tax_minor)) / BigInt(line.quantity));
    assert.ok(paid(body) > 0 && paid(body) < unitValue, "the fee is kept back from the unit's value");
    assert.equal(explained(body), paid(body));
  });

  test.skip("an exchange's refund difference names the returned line, less the exchange item", async () => {
    const { line, body } = await refundedReturn({ exchange: true });
    assert.deepEqual(body.refund_line_items.map((l: Json) => [l.line_item_id, l.restock_type]), [[derived(line.id), "return"]]);
    assert.deepEqual(body.order_adjustments, []);
    assert.ok(paid(body) > 0);
    assert.equal(explained(body), paid(body));
  });
});
