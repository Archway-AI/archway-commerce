// orders/paid: queued once, in the transaction that makes an order paid, whichever way the money arrives. Every path runs through the real checkout
// route, the real Stripe webhook route and the real admin API, and each payload is checked against the catalogue's schema.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { orders } from "../db/schema.ts";
import { decimal } from "../format.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("orders/paid", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("paid", { stockA: 20 }); });
  after(async () => { await w.done(); });

  const paidEvents = async (order: { legacyId: bigint }) => (await w.events("orders/paid")).filter((p) => p.id === Number(order.legacyId));

  test("the catalogue lists it as emitted", () => {
    assert.equal(EVENT_CATALOGUE["orders/paid"].status, "emitted");
  });

  test("checkout completion queues one, in the order webhook's shape, and a repeated event queues no second", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const [event, ...rest] = await paidEvents(order);
    assert.deepEqual(rest, []);
    assert.deepEqual(problems(EVENT_CATALOGUE["orders/paid"].payload, event), []);
    assert.deepEqual([event.financial_status, event.name, event.order_number, event.number, event.currency, event.email, event.totalMinor, event.total_price],
      ["paid", `#${order.number}`, order.number, order.number, "CAD", order.email, order.totalMinor.toString(), decimal(order.totalMinor, order.currency)]);
    assert.equal(event.admin_graphql_api_id, `gid://shopify/Order/${order.legacyId}`);
    // The same session again, under another event id, is the same order, paid once.
    const again = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: order.checkoutId!, orgId: w.shop.orgId, sessionId: order.stripeCheckoutSessionId!, amountTotal: Number(order.totalMinor), paymentIntent: order.stripePaymentIntentId }));
    assert.equal((await deliver(w.app, w.shop.orgId, again)).status, 200);
    assert.equal((await paidEvents(order)).length, 1);
  });

  test("a delayed payment queues it when the payment succeeds, not when the order is made, and once", async () => {
    // The settlement names the order's own payment intent: one naming another is not this order's money and holds it.
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { paid: false });
    assert.equal(order.financialStatus, "pending");
    assert.deepEqual(await paidEvents(order), []);
    const succeeded = stripeEvent("checkout.session.async_payment_succeeded", sessionObject({
      checkoutId: order.checkoutId!, orgId: w.shop.orgId, sessionId: order.stripeCheckoutSessionId!, amountTotal: Number(order.totalMinor), paymentIntent: order.stripePaymentIntentId,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, succeeded)).status, 200);
    assert.equal((await w.t.db.select().from(orders).where(eq(orders.id, order.id)))[0].financialStatus, "paid");
    assert.equal((await paidEvents(order)).length, 1);
    assert.equal((await deliver(w.app, w.shop.orgId, succeeded)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", succeeded.data.object as never))).status, 200);
    assert.equal((await paidEvents(order)).length, 1);
  });

  test("a delayed payment that fails never queues it", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { paid: false });
    const failed = stripeEvent("checkout.session.async_payment_failed", sessionObject({
      checkoutId: order.checkoutId!, orgId: w.shop.orgId, sessionId: order.stripeCheckoutSessionId!, amountTotal: Number(order.totalMinor), paymentStatus: "unpaid",
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, failed)).status, 200);
    assert.deepEqual(await paidEvents(order), []);
  });

  test("a draft order queues it when its payment link is paid, once", async () => {
    const { draftOrder: d } = await w.ok("POST", "/draft-orders", { email: "link@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }] }, 201);
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    const order = (await w.t.db.select().from(orders).where(eq(orders.id, done.order.id)))[0];
    assert.deepEqual(await paidEvents(order), [], "an order waiting for its link is not paid");
    const sessionId = [...w.stripe.sessions.keys()].at(-1)!;
    const paid = stripeEvent("checkout.session.completed", {
      id: sessionId, object: "checkout.session", metadata: { org_id: w.shop.orgId, draft_order_id: d.id, order_id: order.id }, payment_status: "paid", status: "complete",
      amount_total: Number(order.totalMinor), currency: "cad", payment_intent: "pi_test_paid_link",
    });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const events = await paidEvents(order);
    assert.equal(events.length, 1);
    assert.deepEqual(problems(EVENT_CATALOGUE["orders/paid"].payload, events[0]), []);
  });

  test("a draft order with nothing to pay is paid when it is made", async () => {
    const { draftOrder: d } = await w.ok("POST", "/draft-orders", { email: "free@example.com", lines: [{ title: "Sample", quantity: 1, priceMinor: 0 }] }, 201);
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    const order = (await w.t.db.select().from(orders).where(eq(orders.id, done.order.id)))[0];
    assert.equal(order.financialStatus, "paid");
    assert.equal((await paidEvents(order)).length, 1);
  });
});
