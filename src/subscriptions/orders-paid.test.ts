// orders/paid for a subscription: the first order when the checkout's payment clears, and one for each renewal invoice that is paid, once however
// often Stripe says so.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN } from "../customer/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { orders, outbox, providerEvents, sellingPlans } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

describe("orders/paid for a subscription", () => {
  let w: World;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subpaid", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  test("the first order and each paid renewal queue one, and a repeated invoice queues none", async () => {
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const cart = await planCart(w.shop, [
      { variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` },
      { variant: w.shop.A, quantity: 1 },
    ]);
    const started = await startCheckout(w, cart);
    const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
    const paidIds = async () => (await w.t.db.select().from(outbox).where(eq(outbox.topic, "orders/paid")).orderBy(asc(outbox.createdAt))).map((r) => r.payload as Json);

    assert.equal((await post(subscriptionSessionEvent(w, started))).status, 200);
    const [first] = await w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId));
    assert.deepEqual((await paidIds()).map((p) => p.id), [Number(first.legacyId)]);

    // Stripe's invoice for the same first payment is the same order: still one.
    const firstInvoice = invoiceObject(w, started.checkout.id, { id: "in_test_1", reason: "subscription_create", total: Number(first.totalMinor), intent: "pi_first" });
    assert.equal((await post(stripeEvent("invoice.paid", firstInvoice))).status, 200);
    assert.equal((await paidIds()).length, 1);

    const renewal = invoiceObject(w, started.checkout.id, { id: "in_renewal_paid", total: 810, periodEnd: NEXT_PERIOD_END + 14 * 86400, intent: "pi_renewal_paid" });
    assert.equal((await post(stripeEvent("charge.succeeded", {
      id: "ch_renewal_paid", object: "charge", payment_intent: "pi_renewal_paid", amount: 810, amount_refunded: 0,
      currency: "cad", metadata: { org_id: w.shop.orgId }, outcome: { risk_level: "highest", risk_score: 97 },
    }))).status, 200);
    assert.equal((await post(stripeEvent("invoice.paid", renewal))).status, 200);
    assert.equal((await post(stripeEvent("invoice.paid", renewal))).status, 200);
    const [renewed] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, "in_renewal_paid"));
    const events = await paidIds();
    assert.deepEqual(events.map((p) => p.id), [Number(first.legacyId), Number(renewed.legacyId)]);
    assert.deepEqual(problems(EVENT_CATALOGUE["orders/paid"].payload, events[1]), []);
    assert.equal(events[1].financial_status, "paid");
    for (const [index, event] of events.entries()) {
      for (const topic of ["orders/create", "orders/paid", "orders/updated", "orders/cancelled", "orders/fulfilled", "orders/partially_fulfilled"]) {
        const body = await withOrg(w.shop.orgId, () => renderPayload({
          db: w.t.db, orgId: w.shop.orgId, topic, shopDomain: "subscription.test", metafieldNamespaces: [], at: new Date(),
        }, event)) as { cart_token: string | null; line_items: { selling_plan_id: number | null; variant_id: number }[] };
        const byVariant = new Map(body.line_items.map((l) => [l.variant_id, l.selling_plan_id]));
        assert.equal(byVariant.get(Number(w.shop.B.gid.split("/").at(-1))), Number(plan.legacyId), topic);
        if (!index) {
          assert.equal(byVariant.get(Number(w.shop.A.gid.split("/").at(-1))), null, topic);
          assert.equal(typeof body.cart_token, "string", "the signup still has a cart token after its invoice");
        } else {
          assert.equal(byVariant.size, 1);
          assert.equal(body.cart_token, null, "the renewal has no cart token");
        }
        if (topic === "orders/paid") {
          const res = await w.app.request("/admin/api/2026-10/graphql.json", {
            method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
            body: JSON.stringify({ query: "query($id: ID!) { order(id: $id) { cartToken checkoutToken } }", variables: { id: `gid://shopify/Order/${event.id}` } }),
          });
          const result = await res.json() as Json;
          assert.equal(result.errors, undefined);
          assert.deepEqual(result.data.order, { cartToken: body.cart_token, checkoutToken: body.cart_token });
        }
      }
    }
    assert.equal(renewed.riskLevel, "HIGH");
    assert.ok(renewed.holdReason);
  });

  for (const riskLevel of ["normal", "unknown", "not_assessed", undefined] as const) {
    test(`an invoice recovers a succeeded charge with ${riskLevel ?? "no outcome"} when the earlier webhook carried no shop metadata`, async () => {
      const suffix = riskLevel ?? "no_outcome";
      const email = `radar-${suffix}@example.com`;
      const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], email);
      const started = await startCheckout(w, cart);
      const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
      const subscription = `sub_radar_renewal_${suffix}`;
      assert.equal((await post(subscriptionSessionEvent(w, started, { subscription, email, invoice: `in_radar_origin_${suffix}` }))).status, 200);
      assert.equal((await w.admin("/checkout-settings", { autoFulfill: "ALL" }, "PATCH")).status, 200);

      const intent = `pi_renewal_radar_${suffix}`;
      const charge = {
        id: `ch_renewal_radar_${suffix}`, object: "charge", payment_intent: intent, metadata: {},
        ...(riskLevel ? { outcome: { risk_level: riskLevel } } : {}),
        created: Math.floor(Date.now() / 1000) - 60, status: "succeeded", livemode: false,
      };
      w.stripe.listedCharges = [charge];
      const chargeEvent = stripeEvent("charge.succeeded", charge);
      const early = await post(chargeEvent);
      assert.equal(early.status, 200);
      assert.equal((await early.json() as { receipt: string }).receipt, "ignored");
      const [kept] = await w.t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, w.shop.orgId), eq(providerEvents.eventId, chargeEvent.id)));
      assert.equal((kept.payload as Json).body_not_stored, true);

      const invoice = invoiceObject(w, started.checkout.id, { id: `in_renewal_radar_${suffix}`, total: 900, intent });
      invoice.parent.subscription_details.subscription = subscription;
      const paid = stripeEvent("invoice.paid", invoice);
      assert.equal((await post(paid)).status, 200);
      const [renewed] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, invoice.id)));
      assert.deepEqual([renewed.financialStatus, renewed.holdReason, renewed.fulfillmentStatus], ["paid", null, "fulfilled"]);
      assert.equal((await post(paid)).status, 200);
      const events = (await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "fulfillments/create"))))
        .filter((r) => (r.payload as Json).order_id === Number(renewed.legacyId));
      assert.equal(events.length, 1);
    });
  }

});
