// refunds/create follows Shopify's contract (src/orders/contracts/refunds-create.json): one webhook per refund, queued when the refund is created
// without errors, independent from the movement of money. The outbox row is step 1's (the order's numeric id and the refund's id); the body a
// subscriber gets is Shopify's REST Refund, rendered from the records, with numeric ids only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { derivedLegacyId } from "../admin-graphql/gids.ts";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { assertNumericIds, orderWorld, type Json, type OrderWorld } from "./test-support.ts";

const CONTRACT = JSON.parse(readFileSync(new URL("./contracts/refunds-create.json", import.meta.url), "utf8"));
let world: OrderWorld;
before(async () => { world = await orderWorld("refund_webhook"); });
after(async () => { await settleBackgroundEmails(); if (world) await world.done(); });

const money = (minor: string | number) => (Number(minor) / 100).toFixed(2);
const derived = (uuid: string) => Number(derivedLegacyId(uuid));

function assertShopifyShape(row: Json, body: Json) {
  for (const key of CONTRACT.shopify.refund) assert.ok(key in body, `refund.${key}`);
  for (const line of body.refund_line_items) for (const key of CONTRACT.shopify.refundLineItem) assert.ok(key in line, `refund_line_items[].${key}`);
  for (const t of body.transactions) for (const key of CONTRACT.shopify.transaction) assert.ok(key in t, `transactions[].${key}`);
  assertNumericIds(body);
  assert.deepEqual(problems(EVENT_CATALOGUE["refunds/create"].payload, row), []);
  assert.deepEqual(problems(EVENT_CATALOGUE["refunds/create"].payload, CONTRACT.row.sample), [], "the contract's row sample fits the catalogue");
}

test("a Stripe line refund queues one refund when it is created, and none when the money moves; the body follows the money", async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 2 }]);
  const { rows: [line] } = await world.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [world.shop.orgId, order.id]);
  const created = async () => (await world.rendered("refunds/create")).filter((r) => r.row.id === order.legacyId.toString());
  world.stripe.refundStatus = "pending";
  let stripeId: string;
  let res: Json;
  try {
    res = await world.ok("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: "NO_RESTOCK" }], note: "damaged" }, 201);
    assert.equal(res.refund.status, "pending");
    stripeId = res.refund.id;
  } finally { world.stripe.refundStatus = "succeeded"; }
  const [first] = await created();
  assert.ok(first, "queued while Stripe's refund is still pending");
  const { rows: [plan] } = await world.t.pool.query("select request_id from base.cm__refund_plans where org_id = $1 and order_id = $2", [world.shop.orgId, order.id]);
  assert.equal(first.row.refundId, plan.request_id);
  const body = first.body;
  assert.equal(body.id, derived(plan.request_id));
  assert.equal(body.order_id, Number(order.legacyId));
  assert.equal(body.admin_graphql_api_id, `gid://shopify/Refund/${plan.request_id}`);
  assert.equal(body.note, "damaged");
  assert.equal(body.restock, false);
  assert.deepEqual(body.refund_line_items.map((l: Json) => [l.line_item_id, l.quantity, l.restock_type, l.subtotal, l.total_tax]),
    [[derived(line.id), 1, "no_restock", Number(money(res!.refundLineItems[0].subtotalMinor)), Number(money(res!.refundLineItems[0].taxMinor))]]);
  assert.deepEqual(body.transactions.map((t: Json) => [t.kind, t.gateway, t.status, t.amount, t.authorization, t.order_id]),
    [["refund", "stripe", "pending", money(res!.refund.amountMinor), stripeId!, Number(order.legacyId)]]);
  assertShopifyShape(first.row, body);

  const settled = stripeEvent("refund.updated", { id: stripeId!, payment_intent: order.stripePaymentIntentId, status: "succeeded", amount: Number(res!.refund.amountMinor), currency: order.currency.toLowerCase() });
  assert.equal((await deliver(world.app, world.shop.orgId, settled)).status, 200);
  const after = await created();
  assert.equal(after.length, 1, "the money moving is not a new refund");
  assert.deepEqual(after[0].body.transactions.map((t: Json) => [t.status, t.authorization]), [["success", stripeId!]], "one transaction per part, in its latest state");
});

test("a refund made in Stripe's dashboard is one refund record, and the amount no line explains is a refund discrepancy", async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, amountRefunded: 400, orgId: world.shop.orgId, refunds: [{ id: "re_dash", amount: 400, status: "succeeded", created: 1_800_000_100 }] }));
  assert.equal((await deliver(world.app, world.shop.orgId, event)).status, 200);
  const got = (await world.rendered("refunds/create")).filter((r) => r.row.id === order.legacyId.toString());
  assert.equal(got.length, 1);
  assert.equal(got[0].row.stripeRefundId, "re_dash");
  assert.deepEqual(got[0].body.transactions.map((t: Json) => [t.gateway, t.status, t.amount, t.authorization]), [["stripe", "success", "4.00", "re_dash"]]);
  assert.deepEqual(got[0].body.refund_line_items, []);
  assert.deepEqual(got[0].body.order_adjustments.map((a: Json) => [a.kind, a.amount]), [["refund_discrepancy", "-4.00"]]);
  assertShopifyShape(got[0].row, got[0].body);
});
