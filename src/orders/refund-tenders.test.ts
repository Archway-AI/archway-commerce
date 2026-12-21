// A refund's transactions name where the money goes back (Shopify OrderTransactionInput: gateway, parentId). The engine pays back in a fixed order
// (gift cards, then Stripe, then a replacement card), so a selector it cannot honour is refused before approval and before Stripe is asked.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

let world: OrderWorld;
before(async () => { world = await orderWorld("tenders"); });
after(async () => { await settleBackgroundEmails(); if (world) await world.done(); });

async function stripeOrder() {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const { rows: [sale] } = await world.t.pool.query(
    "select id from base.cm__payment_transactions where org_id = $1 and order_id = $2 and provider = 'stripe' and kind in ('sale', 'capture')", [world.shop.orgId, order.id]);
  return { path: `/orders/${order.number}/refunds`, saleId: sale.id as string };
}

test("an unknown gateway is refused before Stripe is asked", async () => {
  const { path } = await stripeOrder();
  const calls = world.stripe.refundCalls.length;
  const res = await world.admin("POST", path, { transactions: [{ amountMinor: 500, kind: "REFUND", gateway: "bogus" }], note: "x" });
  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.deepEqual(res.json.userErrors[0].field, ["transactions", "0", "gateway"]);
  assert.equal(world.stripe.refundCalls.length, calls);
});

test("a parent transaction that is not a payment of the order is refused before Stripe is asked", async () => {
  const { path } = await stripeOrder();
  const calls = world.stripe.refundCalls.length;
  const res = await world.admin("POST", path, { transactions: [{ amountMinor: 500, kind: "REFUND", gateway: "stripe", parentId: randomUUID() }], note: "x" });
  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.deepEqual(res.json.userErrors[0].field, ["transactions", "0", "parentId"]);
  assert.equal(world.stripe.refundCalls.length, calls);
});

test("a gateway the order was not paid with is refused", async () => {
  const { path } = await stripeOrder();
  const calls = world.stripe.refundCalls.length;
  const res = await world.admin("POST", path, { transactions: [{ amountMinor: 500, kind: "REFUND", gateway: "gift_card" }], note: "x" });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.deepEqual(res.json.userErrors[0].field, ["transactions", "0", "gateway"]);
  assert.equal(world.stripe.refundCalls.length, calls);
});

test("the Stripe sale named as parent, by id or gid, is refunded", async () => {
  for (const parent of [(id: string) => id, (id: string) => `gid://shopify/OrderTransaction/${id}`]) {
    const { path, saleId } = await stripeOrder();
    const calls = world.stripe.refundCalls.length;
    const res = await world.admin("POST", path, { transactions: [{ amount: "5.00", kind: "REFUND", gateway: "stripe", parentId: parent(saleId) }], note: "x" });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(world.stripe.refundCalls.length, calls + 1);
    assert.equal(world.stripe.refundCalls.at(-1)!.params.amount, 500);
  }
});
