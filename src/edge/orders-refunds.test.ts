// Edge cases of orders and refunds on a real Postgres, through the real app: what a store meets that the happy-path tests do not.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("order edge cases", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("eor", { stockA: 30 }); });
  after(async () => { await w.done(); });

  const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2 order by id limit 1", [orderId, variantId])).rows[0].id as string;
  const detail = async (n: number) => (await w.admin("GET", `/orders/${n}`)).json;

  test("a line removed by an edit has nothing left to ship: a fulfilment skips it, and naming it or a zero quantity is refused", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }, { variant: w.shop.A, quantity: 1 }]);
    const lineA = await lineOf(order.id, w.shop.A.id);
    const lineB = await lineOf(order.id, w.shop.B.id);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "remove", lineId: lineA }] }, 201);
    const named = await w.admin("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineA, quantity: 1 }] });
    assert.equal(named.status, 409);
    const zero = await w.admin("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineB, quantity: 0 }] });
    assert.equal(zero.status, 400);
    const shipped = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.deepEqual(shipped.fulfillment.lines.map((l: any) => l.quantity), [1]);
    assert.equal(shipped.order.fulfillmentStatus, "fulfilled", "the removed line does not keep the order partly shipped");
    const again = await w.admin("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineB, quantity: 1 }] });
    assert.equal(again.status, 409, "a line that is fully shipped has nothing left");
    assert.deepEqual(await w.violations(), []);
  });

  test("an edit after a partial fulfilment: units can be added and the rest shipped; the shipped units are the floor", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    const line = await lineOf(order.id, w.shop.B.id);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: line, quantity: 1 }] }, 201);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: line, quantity: 5 }] }, 201);
    assert.equal((await detail(order.number)).order.fulfillmentStatus, "partial");
    const below = await w.admin("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: line, quantity: 0 }] });
    assert.equal(below.status, 409);
    const rest = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.equal(rest.fulfillment.lines[0].quantity, 4, "the added units ship with the rest");
    assert.equal(rest.order.fulfillmentStatus, "fulfilled");
    const takeBack = await w.admin("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: line, quantity: 4 }] });
    assert.equal(takeBack.status, 409, "4 would go below the 5 shipped");
    assert.equal((await detail(order.number)).lines[0].fulfilledQuantity, 5);
  });

  test("order numbers made at the same moment are all different and count up with no gap", async () => {
    const before = Number((await w.t.pool.query("select coalesce(max(number), 0) as n from base.cm__orders where org_id = $1", [w.shop.orgId])).rows[0].n);
    const made = await Promise.all(Array.from({ length: 8 }, () => w.place([{ variant: w.shop.B, quantity: 1 }])));
    const numbers = made.map((o) => Number(o.number)).sort((a, b) => a - b);
    assert.deepEqual(numbers, Array.from({ length: 8 }, (_, i) => before + 1 + i));
    assert.deepEqual(await w.violations(), []);
  });

  test("an order keeps its own title, price and sku when the product is renamed, repriced or archived; its lines do not point at the variant by a foreign key", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }], { email: "keeps@example.com" });
    const restore = async () => {
      await w.t.pool.query("update base.cm__products set title = 'Tee', status = 'active' where org_id = $1 and handle = 'tee'", [w.shop.orgId]);
      await w.t.pool.query("update base.cm__variants set price_minor = 2000, title = 'Small' where org_id = $1 and id = $2", [w.shop.orgId, w.shop.A.id]);
    };
    await w.t.pool.query("update base.cm__products set title = 'Renamed', status = 'archived' where org_id = $1 and handle = 'tee'", [w.shop.orgId]);
    await w.t.pool.query("update base.cm__variants set price_minor = 9999, title = 'Other' where org_id = $1 and id = $2", [w.shop.orgId, w.shop.A.id]);
    const d = await detail(order.number).finally(restore);
    assert.deepEqual([d.lines[0].productTitle, d.lines[0].variantTitle, d.lines[0].unitPriceMinor], ["Tee", "Small", "2000"]);
    const fk = await w.t.pool.query("select 1 from pg_constraint c join pg_class t on t.oid = c.conrelid where t.relname = 'cm__order_lines' and c.contype = 'f' and c.confrelid::regclass::text like '%cm__variants%'");
    assert.equal(fk.rowCount, 0, "deleting a variant later cannot fail on, or erase, an order line");
  });

  test("the note is at most 5000 characters and a tag at most 255; 250 tags are allowed and a 251st is refused", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { note: "x".repeat(5001) })).status, 400);
    assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { note: "x".repeat(5000) })).status, 200);
    const many = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
    assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { tags: many(251) })).status, 400);
    assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { tags: many(250) })).status, 200);
    assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { tags: ["a,b"] })).status, 400, "a comma inside one tag is refused, as in Shopify");
    // Shopify's Order tags take 255 characters: an ops tag of 52 to 80 characters fits.
    const giftWrap = "gift-wrap:ribbon=gold;card=happy-birthday-from-the-whole-team;ship-by=2026-12-20";
    assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { tags: [giftWrap, "t".repeat(255)] })).status, 200);
    assert.deepEqual((await w.t.pool.query("select tags from base.cm__orders where id = $1", [order.id])).rows[0].tags, [giftWrap, "t".repeat(255)]);
    const tooLong = await w.admin("PATCH", `/orders/${order.number}`, { addTags: ["t".repeat(256)] });
    assert.equal(tooLong.status, 400);
    assert.match(JSON.stringify(tooLong.json), /255 characters/);
    for (const control of ["a\u0000b", "a\tb", "a\nb", "a\u007fb"]) {
      assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { addTags: [control] })).status, 400, `${JSON.stringify(control)}: a control character is refused`);
    }
  });
});

describe("refund edge cases", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("eor_ref", { stockA: 30 }); });
  after(async () => { await w.done(); });

  const refund = (order: { number: number }, amountMinor: number, reason = "edge") => w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason });
  const orderRow = async (id: string) => (await w.t.pool.query("select refunded_minor::text as refunded, captured_minor::text as captured, financial_status, status from base.cm__orders where id = $1", [id])).rows[0];
  const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2 order by id limit 1", [orderId, variantId])).rows[0].id as string;

  test("a refund after a partial fulfilment moves money only: the shipped unit, the stock and the fulfilment status stay", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: await lineOf(order.id, w.shop.B.id), quantity: 1 }] }, 201);
    const stock = await w.level(w.shop.B.id);
    const res = await refund(order, 1000);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.deepEqual(await w.level(w.shop.B.id), stock, "a refund does not restock: returns do");
    const row = await orderRow(order.id);
    assert.deepEqual([row.refunded, row.financial_status], ["1000", "partially_refunded"]);
    assert.equal((await w.admin("GET", `/orders/${order.number}`)).json.order.fulfillmentStatus, "partial");
    assert.deepEqual(await w.violations(), []);
  });

  test("the shipping charge alone can be refunded, and the goods stay paid", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const shipping = Number((await w.t.pool.query("select shipping_minor::text as s from base.cm__orders where id = $1", [order.id])).rows[0].s);
    assert.equal(shipping, 500);
    assert.equal((await refund(order, shipping, "shipping was wrong")).status, 201);
    const row = await orderRow(order.id);
    assert.deepEqual([row.refunded, row.captured, row.financial_status], ["500", "1500", "partially_refunded"]);
    assert.equal((await refund(order, 1001)).status, 409, "only the goods are left: 10.00");
    assert.deepEqual(await w.violations(), []);
  });

  test("two refunds that race for the last amount: one is made, the other is refused, and Stripe is asked once", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const pi = order.stripePaymentIntentId;
    const results = await Promise.all([refund(order, 1500, "a"), refund(order, 1500, "b")]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409], JSON.stringify(results.map((r) => r.json)));
    assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 1);
    assert.equal((await orderRow(order.id)).refunded, "1500");
    assert.deepEqual(await w.violations(), []);
  });

  test("a refund of nothing, a negative amount or a fraction is refused, and a refund of more than was captured is refused with the amount left", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    for (const amountMinor of [0, -100, 0.5, "10", null]) assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "x" })).status, 400, String(amountMinor));
    const over = await refund(order, 1501);
    assert.equal(over.status, 409);
    assert.match(over.json.error, /1500 \(minor units\) left to refund/);
    assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === order.stripePaymentIntentId).length, 0);
  });

  test("a return refund is capped by what the order still has after a partial refund", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    assert.equal((await refund(order, 2000)).status, 201);
    const lineB = await lineOf(order.id, w.shop.B.id);
    const ret = (await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineB, quantity: 2, returnReason: "DEFECTIVE" }] }, 201)).return;
    await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 2 }] });
    const tooMuch = await w.admin("POST", `/returns/${ret.id}/refund`, { amountMinor: 4000 });
    assert.equal(tooMuch.status, 409, "both units are 20.00 but only 5.00 of the order is left");
    assert.match(tooMuch.json.error, /at most 500 \(minor units\)/);
    // With no amount the return refunds what is refundable, which the order caps (VFREF M1).
    const rest = await w.ok("POST", `/returns/${ret.id}/refund`, { reason: "what is left" }, 201);
    assert.equal(rest.refund.amountMinor, 500);
    assert.equal((await orderRow(order.id)).refunded, "2500");
    assert.deepEqual(await w.violations(), []);
  });

  test("three partial refunds reverse exactly their own amounts of the tax transaction: the parts add up to the whole, with no cent lost to rounding", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    await w.t.pool.query("update base.cm__checkouts set tax_transaction_id = 'tax_sale_edge' where id = $1", [order.checkoutId]);
    const total = Number(order.totalMinor);
    const parts = [Math.ceil(total / 3), Math.floor(total / 3), total - Math.ceil(total / 3) - Math.floor(total / 3)];
    for (const part of parts) assert.equal((await refund(order, part)).status, 201);
    const mine = w.stripe.taxReversals.filter((r) => r.transaction === "tax_sale_edge");
    assert.deepEqual(mine.map((r) => r.amountMinor), parts);
    assert.equal(mine.reduce((sum, r) => sum + r.amountMinor, 0), total);
    assert.deepEqual([(await orderRow(order.id)).refunded, (await orderRow(order.id)).financial_status], [String(total), "refunded"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("a cancelled order that was paid can still be refunded: cancelling moves no money, so the refund is its own step", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    const res = await refund(order, 1500);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const row = await orderRow(order.id);
    assert.deepEqual([row.status, row.financial_status, row.refunded], ["cancelled", "refunded", "1500"]);
    assert.deepEqual(await w.violations(), []);
  });
});
