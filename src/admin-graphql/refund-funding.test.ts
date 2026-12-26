import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";

let world: OrderWorld;
before(async () => {
  world = await orderWorld("paymentparents");
  await world.t.pool.query("update base.cm__shops set flat_shipping_minor=500 where org_id=$1", [world.shop.orgId]);
});
after(async () => { await world?.done(); });

async function refund(input: object, key: string = randomUUID()) {
  const response = await world.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, "idempotency-key": key },
    body: JSON.stringify({ query: `mutation($input: RefundInput!) {
      refundCreate(input:$input) { refund { id } userErrors { field message } }
    }`, variables: { input } }),
  });
  const body = await response.json() as {
    errors?: unknown[];
    data: { refundCreate: { refund: { id: string } | null; userErrors: {field: string[]; message: string}[] } };
  };
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data.refundCreate;
}

test("a refund refuses the wrong payment, order, currency and kind before creating any refund", async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const orderId = `gid://shopify/Order/${order.legacyId}`;
  const tx = { orderId, amount: "1.00", kind: "REFUND", gateway: "stripe" };
  const calls = world.stripe.refundCalls.length;
  for (const wrong of [
    { parentId: `gid://shopify/OrderTransaction/${randomUUID()}` },
    { orderId: "gid://shopify/Order/999999999" },
    { gateway: "gift_card" }, { kind: "SALE" },
  ]) {
    const result = await refund({ orderId, transactions: [{ ...tx, ...wrong }] });
    assert.equal(result.refund, null, JSON.stringify(wrong));
    assert.deepEqual(result.userErrors[0]?.field, ["input", "transactions", "0", Object.keys(wrong)[0]]);
  }
  const wrongCurrency = await refund({ orderId, currency: "USD", transactions: [tx] });
  assert.deepEqual(wrongCurrency.userErrors[0]?.field, ["input", "currency"]);
  assert.equal(world.stripe.refundCalls.length, calls);
  assert.equal((await world.t.pool.query("select id from base.cm__refunds where order_id=$1", [order.id])).rowCount, 0);
});

test("the quote, approved parents and two provider effects agree after a paid edit", async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const line = (await world.t.pool.query("select id from base.cm__order_lines where order_id=$1", [order.id])).rows[0].id;
  const path = `/orders/${order.number}`;
  const { calculatedOrder } = await world.ok("POST", path + "/edit-sessions", {}, 201);
  const session = `/edit-sessions/${calculatedOrder.id}`;
  await world.ok("PUT", `${session}/line-items/${line}/quantity`, { quantity: 2 });
  const { orderEdit } = await world.ok("POST", session + "/commit", { collectBalance: "payment_link", by: "owner" }, 201);
  const link = [...world.stripe.sessions.entries()].find(([, s]) => (s.params.metadata as { order_edit_id?: string })?.order_edit_id === orderEdit.id);
  assert.ok(link);
  const intent = "pi_second_sale";
  const delivered = await deliver(world.app, world.shop.orgId, stripeEvent("checkout.session.completed", {
    id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid",
    status: "complete", amount_total: 1000, currency: "cad", payment_intent: intent,
  }));
  assert.equal(delivered.status, 200);
  const { rows } = await world.t.pool.query("select id, provider_payment_id from base.cm__payment_transactions where order_id=$1 and kind='sale'", [order.id]);
  const parent = (key: string | null) => rows.find(r => r.provider_payment_id === key).id;
  const { suggestedRefund } = await world.ok("POST", path + "/refunds/suggest", { shipping: { fullRefund: true } });
  assert.deepEqual(suggestedRefund.suggestedTransactions, [{
    kind: "REFUND", gateway: "stripe", amountMinor: "500", maximumRefundableMinor: "1000", parentTransactionId: parent(intent),
  }]);
  const orderId = `gid://shopify/Order/${order.legacyId}`;
  const tx = (payment: string | null, amount: string) => ({
    orderId, gateway: "stripe", kind: "REFUND", parentId: `gid://shopify/OrderTransaction/${parent(payment)}`, amount,
  });
  const calls = world.stripe.refundCalls.length;
  const wrong = await refund({ orderId, transactions: [tx(order.stripePaymentIntentId, "15.00")] });
  assert.equal(wrong.refund, null);
  assert.equal(world.stripe.refundCalls.length, calls);
  const key = randomUUID();
  const request = { orderId, transactions: [tx(intent, "10.00"), tx(order.stripePaymentIntentId, "5.00")] };
  const made = await refund(request, key);
  assert.deepEqual(made.userErrors, []);
  assert.ok(made.refund);
  assert.deepEqual(await refund(request, key), made);
  assert.deepEqual(world.stripe.refundCalls.slice(calls).map(c => [c.params.payment_intent, c.params.amount]),
    [[intent, 1000], [order.stripePaymentIntentId, 500]]);
  const booked = await world.t.pool.query("select amount_minor from base.cm__refunds where order_id=$1 order by amount_minor", [order.id]);
  assert.deepEqual(booked.rows.map(r => r.amount_minor), ["500", "1000"]);
});

test("CANCEL releases exactly one committed unit and a retry cannot restock it twice", async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const line = (await world.t.pool.query("select id from base.cm__order_lines where order_id=$1", [order.id])).rows[0];
  const committed = async () => (await world.t.pool.query(
    "select sum(committed)::int as units from base.cm__inventory_levels where org_id=$1 and variant_id=$2",
    [world.shop.orgId, world.shop.B.id],
  )).rows[0].units;
  const before = await committed();
  const orderId = `gid://shopify/Order/${order.legacyId}`;
  const input = { orderId, notify: false, refundLineItems: [{
    lineItemId: `gid://shopify/LineItem/${line.id}`, quantity: 1, restockType: "CANCEL",
  }] };
  const bad = await refund({ ...input, allowOverRefunding: true });
  assert.deepEqual(bad.userErrors[0]?.field, ["input", "allowOverRefunding"]);
  assert.equal(await committed(), before);
  const key = randomUUID();
  const made = await refund(input, key);
  assert.deepEqual(made.userErrors, []);
  assert.ok(made.refund);
  assert.equal(await committed(), before - 1);
  assert.deepEqual(await refund(input, key), made);
  assert.equal(await committed(), before - 1);
});
