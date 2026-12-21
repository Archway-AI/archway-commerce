import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import { setup } from "../checkout/manual-capture-test-support.ts";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { govRequests, orders, outbox, paymentTransactions } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";

for (const scenario of ["capture", "void", "lost capture"] as const) {
  const verb = scenario === "void" ? "void" : "capture";
  test(`V-W4-CAP2 governed ${scenario} replays one payment operation, audit request and event`, async t => {
    const { app, db, deps, orgId, shop, stripe } = await setup(t);
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }]);
    const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: 2500, paymentStatus: "unpaid" });
    stripe.authorize(session);
    assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
    const [order] = await db.select().from(orders);
    stripe.cancelPaymentIntent = async (id, key) => {
      assert.ok(key);
      assert.equal(id, session.payment_intent);
      assert.equal(stripe.status, "requires_capture");
      stripe.canceledIntents.push(id);
      stripe.status = "canceled";
      stripe.capturable = 0;
      return { id, status: "canceled", amount: session.amount_total, currency: session.currency, livemode: false, metadata: session.metadata };
    };
    const runtime = runtimeFor(db, standaloneGovernance(db), { stripe, checkout: deps });
    const admin = adminRoutes(db, { runtime });
    const { key } = await createKey(db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const headers = { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID() };
    const path = `/admin/v1/orgs/${orgId}/orders/${order.id}`;
    const detail = await (await admin.request(path, { headers })).json();
    assert.equal(detail.order.authorizedMinor, "2500");
    assert.equal(detail.order.authorizationExpiresAt, order.authorizationExpiresAt?.toISOString());
    assert.equal(detail.order.captureMethod, "manual");
    const post = (body: object) => admin.request(`${path}/${verb}`, { method: "POST", headers, body: JSON.stringify(body) });
    const body = verb === "capture" ? { amountMinor: 2500 } : {};
    if (scenario === "lost capture") {
      stripe.loseResponse = true;
      const lost = await post(body);
      assert.ok(lost.status >= 400);
      assert.equal((await db.select().from(govRequests).where(eq(govRequests.action, "cm.orders.capture")))[0].status, "outcome_unknown");
    }
    const first = await post(body);
    const result = await first.json();
    assert.equal(first.status, 200, JSON.stringify(result));
    assert.equal(result.order.financialStatus, verb === "capture" ? "paid" : "voided");
    const replay = await post(body);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), result);
    if (verb === "capture") assert.equal((await post({})).status, 409);
    const requests = await db.select().from(govRequests).where(eq(govRequests.action, `cm.orders.${verb}`));
    assert.deepEqual(requests.map(row => row.status), ["executed"]);
    assert.equal(first.headers.get("x-governance-request"), requests[0].id);
    assert.equal(replay.headers.get("x-governance-request"), requests[0].id);
    assert.equal((await db.select().from(paymentTransactions).where(eq(paymentTransactions.kind, verb))).length, 1);
    assert.equal((await db.select().from(outbox).where(eq(outbox.topic, verb === "capture" ? "orders/paid" : "orders/cancelled"))).length, 1);
    assert.deepEqual(stripe.captured, verb === "capture" ? [2500] : []);
    assert.deepEqual(stripe.canceledIntents, verb === "void" ? [order.providerPaymentId] : []);
  });
}
