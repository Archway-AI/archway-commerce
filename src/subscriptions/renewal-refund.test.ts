// REV-01: a charge of a subscription's invoice carries no org metadata (the shop identity is on the subscription), so a refund of it
// must be matched to its order through the payment intent, and another shop's order must never take it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { stripeEvent, STRIPE_CREATED } from "../checkout/test-support.ts";
import { orders, refunds } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import { sellingPlans } from "../db/schema.ts";

describe("a refund of a renewal's charge (REV-01)", () => {
  let w: Awaited<ReturnType<typeof world>>;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subrefund");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  const charge = (over: Record<string, unknown>) => ({ id: "ch_renewal", object: "charge", amount_refunded: 200, currency: "cad", payment_intent: "pi_renewal_refund",
    refunds: { object: "list", data: [{ id: "re_renewal_1", amount: 200, status: "succeeded", created: STRIPE_CREATED }] }, ...over });

  test("an untagged charge refund lands on the order of its payment intent, once", async () => {
    const [plan] = await w.t.db.select().from(sellingPlans);
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }]);
    const started = await startCheckout(w, cart);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
    const renewal = invoiceObject(w, started.checkout.id, { id: "in_renewal_refund", total: 810, intent: "pi_renewal_refund" });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewal))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, "in_renewal_refund"));
    assert.equal(order.capturedMinor, 810n);

    const event = stripeEvent("charge.refunded", charge({}));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [after] = await w.t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(after.refundedMinor, 200n);
    assert.equal((await w.t.db.select().from(refunds).where(eq(refunds.orderId, order.id))).length, 1);
  });

  test("a charge that names another org is still not ours, even with this org's payment intent", async () => {
    const event = stripeEvent("charge.refunded", charge({ id: "ch_other", metadata: { org_id: "00000000-0000-4000-8000-000000000000" }, refunds: { object: "list", data: [{ id: "re_other", amount: 200, status: "succeeded" }] } }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [row] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, "in_renewal_refund"));
    assert.equal(row.refundedMinor, 200n);
  });
});
