// Authoritative pre-fulfillment eligibility endpoint (`GET /orders/:ref/fulfillment-eligibility`) and
// commit-time risk/eligibility fields on `archway_v1` `commerce.order.paid` snapshots:
//   - Stripe Radar timing (`awaiting_stripe_risk` before charge arrives; clears on normal `charge.succeeded`)
//   - High-risk Radar arriving BEFORE checkout completion sets `risk_level: "HIGH"`, `hold_reason`,
//     `fulfillment_eligible: false`, `fulfillment_blockers` on the `commerce.order.paid` snapshot;
//     staff hold release restores `eligible: true`
//   - Active fulfillment holds, open/lost disputes, active fraud gates, active DDP landed-cost gates,
//     and cancelled orders block fulfillment cleanly
//   - Explicit refund quantity breakdown (`CANCEL` vs `NO_RESTOCK` vs full refund)
//   - App scope enforcement (`read_orders`) and PII redaction of `holdReason` and fulfillment hold `handle`
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import {
  disputes,
  fraudAccounts,
  fraudEvaluations,
  fulfillmentHolds,
  fulfillmentOrders,
  orderLines,
  orders,
} from "../db/schema.ts";
import { erase } from "../customer/erasure-test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { deliverWebhooks, settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";
import { evaluateOrderFulfillmentEligibility } from "./fulfillment-eligibility.ts";

const WEBHOOK_KEY = "test-eligibility-webhook-key";

describe("order fulfillment eligibility and commit-time paid snapshot risk state", () => {
  let w: OrderWorld;
  let eventsConfig: EventsConfig;
  let delivered: { url: string; body: Json }[];
  let seq = 0;

  before(async () => {
    delivered = [];
    eventsConfig = {
      key: WEBHOOK_KEY,
      allowInsecure: true,
      inline: false,
      fetch: async (input, init) => {
        delivered.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response("ok", { status: 200 });
      },
    };
    w = await orderWorld("fulfillelig", { stockA: 100, events: eventsConfig });
    await w.ok("POST", "/webhooks", {
      topic: "orders/paid",
      webhookSubscription: { callbackUrl: "http://receiver.test/archway-v1/paid", payloadFormat: "archway_v1" },
    }, 201);
  });

  after(async () => {
    await settleWebhookDeliveries();
    await settleBackgroundEmails();
    await w.done();
  });

  const eligibility = (ref: string | number) => w.ok("GET", `/orders/${ref}/fulfillment-eligibility`, undefined);

  const chargeEvent = (paymentIntent: string, riskLevel: "normal" | "highest" = "normal") => stripeEvent("charge.succeeded", {
    id: `ch_elig_${++seq}`,
    object: "charge",
    payment_intent: paymentIntent,
    amount: 2500,
    currency: "cad",
    amount_refunded: 0,
    created: 1_800_000_000 + seq,
    metadata: { org_id: w.shop.orgId },
    outcome: {
      risk_level: riskLevel,
      risk_score: riskLevel === "highest" ? 97 : 10,
      type: "authorized",
    },
    payment_method_details: {
      card: {
        checks: { cvc_check: "pass", address_postal_code_check: "pass", address_line1_check: "pass" },
        fingerprint: `fp_elig_${seq}`,
        country: "CA",
      },
    },
    billing_details: { address: { country: "CA" } },
  });

  const lineOf = async (orderId: string) => {
    const [row] = await w.t.db.select({ id: orderLines.id }).from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, orderId)));
    assert.ok(row);
    return row.id;
  };

  test("paid Stripe order reports awaiting_stripe_risk on snapshot and eligibility endpoint until normal charge.succeeded arrives", async () => {
    delivered.length = 0;
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { email: "radar-wait@example.com" });

    // Commit-time archway_v1 commerce.order.paid snapshot carries risk & blocker fields.
    await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(Date.now() + 5_000) });
    const paidHook = delivered.find((d) => d.body?.data?.order_id === order.id);
    assert.ok(paidHook, "expected archway_v1 commerce.order.paid delivery");
    assert.equal(paidHook.body.data.risk_level, "LOW");
    assert.equal(paidHook.body.data.hold_reason, null);
    assert.equal(paidHook.body.data.fulfillment_eligible, false);
    assert.deepEqual(paidHook.body.data.fulfillment_blockers, ["awaiting_stripe_risk"]);

    // Live eligibility endpoint agrees before Stripe Radar arrives.
    const before = await eligibility(order.number);
    assert.equal(before.eligible, false);
    assert.equal(before.isHeld, false);
    assert.equal(before.gates.stripeRiskReady, false);
    assert.equal(before.gates.holdHighRiskOrders, true);
    assert.deepEqual(before.blockers.map((b: Json) => b.code), ["awaiting_stripe_risk"]);
    assert.equal(before.lines[0].remainingQuantity, 2);
    assert.equal(before.lines[0].eligibleQuantity, 0);

    // Once normal charge.succeeded arrives, eligibility unlocks cleanly.
    assert.equal((await deliver(w.app, w.shop.orgId, chargeEvent(order.stripePaymentIntentId!, "normal"))).status, 200);
    const afterCharge = await eligibility(order.id);
    assert.equal(afterCharge.eligible, true);
    assert.equal(afterCharge.gates.stripeRiskReady, true);
    assert.deepEqual(afterCharge.blockers, []);
    assert.equal(afterCharge.lines[0].orderedQuantity, 2);
    assert.equal(afterCharge.lines[0].remainingQuantity, 2);
    assert.equal(afterCharge.lines[0].eligibleQuantity, 2);
  });

  test("high-risk Radar charge arriving before checkout completion holds order before commerce.order.paid fires; staff release restores eligibility", async () => {
    delivered.length = 0;
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], "radar-high@example.com");
    const pi = `pi_elig_high_${++seq}`;

    // Deliver HIGH-risk charge BEFORE checkout.session.completed.
    assert.equal((await deliver(w.app, w.shop.orgId, chargeEvent(pi, "highest"))).status, 200);
    const completed = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id,
      orgId: w.shop.orgId,
      sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor),
      email: "radar-high@example.com",
      paymentIntent: pi,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, completed)).status, 200);

    const [order] = await w.t.db.select().from(orders)
      .where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    assert.ok(order);

    // commerce.order.paid snapshot ALREADY reflects HIGH risk, hold_reason, and fulfillment_eligible=false.
    await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(Date.now() + 5_000) });
    const paidHook = delivered.find((d) => d.body?.data?.order_id === order.id);
    assert.ok(paidHook);
    assert.equal(paidHook.body.data.risk_level, "HIGH");
    assert.match(paidHook.body.data.hold_reason ?? "", /highest risk/);
    assert.equal(paidHook.body.data.fulfillment_eligible, false);
    assert.ok(paidHook.body.data.fulfillment_blockers.includes("order_on_hold"));

    const held = await eligibility(order.number);
    assert.equal(held.eligible, false);
    assert.equal(held.isHeld, true);
    assert.equal(held.riskLevel, "HIGH");
    assert.match(held.holdReason ?? "", /highest risk/);
    const codes = held.blockers.map((b: Json) => b.code);
    assert.ok(codes.includes("order_on_hold"));
    assert.ok(codes.includes("high_risk_order"));
    assert.equal(held.lines[0].eligibleQuantity, 0);

    // Releasing the hold clears both order_on_hold and high_risk_order blockers.
    await w.ok("POST", `/orders/${order.number}/hold`, {
      resolution: "released",
      by: "Fraud lead",
      note: "Verified buyer",
    });
    const released = await eligibility(order.number);
    assert.equal(released.eligible, true);
    assert.equal(released.isHeld, false);
    assert.equal(released.holdReason, null);
    assert.equal(released.holdResolution, "released");
    assert.deepEqual(released.blockers, []);
    assert.equal(released.lines[0].eligibleQuantity, 1);
  });

  test("fulfillment hold, open dispute, fraud gate, DDP landed-cost gate, and order cancellation block eligibility", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }], { email: "gates@example.com" });
    assert.equal((await deliver(w.app, w.shop.orgId, chargeEvent(order.stripePaymentIntentId!, "normal"))).status, 200);
    assert.equal((await eligibility(order.number)).eligible, true);

    // 1) Active fulfillment hold.
    const [fo] = await w.t.db.select().from(fulfillmentOrders)
      .where(and(eq(fulfillmentOrders.orgId, w.shop.orgId), eq(fulfillmentOrders.orderId, order.id)));
    assert.ok(fo);
    const holdId = randomUUIDv7();
    await w.t.db.insert(fulfillmentHolds).values({
      orgId: w.shop.orgId,
      id: holdId,
      legacyId: BigInt(900_000 + ++seq),
      orderId: order.id,
      fulfillmentOrderId: fo.id,
      handle: "qa-hold-handle",
      reason: "awaiting_payment",
      heldBy: "Ops",
    });
    const withHold = await eligibility(order.number);
    assert.equal(withHold.eligible, false);
    assert.deepEqual(withHold.blockers.map((b: Json) => b.code), ["fulfillment_order_on_hold"]);
    assert.equal(withHold.gates.activeFulfillmentHolds.length, 1);
    assert.equal(withHold.gates.activeFulfillmentHolds[0].handle, "qa-hold-handle");
    await w.t.db.update(fulfillmentHolds).set({ releasedAt: new Date(), releasedBy: "Ops" })
      .where(and(eq(fulfillmentHolds.orgId, w.shop.orgId), eq(fulfillmentHolds.id, holdId)));
    assert.equal((await eligibility(order.number)).eligible, true);

    // 2) Open chargeback dispute (clears on "won" OR non-Stripe status="closed" + outcome="won").
    const disputeId = randomUUIDv7();
    await w.t.db.insert(disputes).values({
      orgId: w.shop.orgId,
      id: disputeId,
      orderId: order.id,
      stripeDisputeId: `dp_elig_${++seq}`,
      stripeChargeId: `ch_dp_${seq}`,
      kind: "chargeback",
      amountMinor: 2000n,
      currency: "CAD",
      reason: "fraudulent",
      status: "needs_response",
      openedAt: new Date(),
    });
    const withDispute = await eligibility(order.number);
    assert.equal(withDispute.eligible, false);
    assert.deepEqual(withDispute.blockers.map((b: Json) => b.code), ["open_dispute"]);
    assert.equal(withDispute.gates.openDisputes.length, 1);
    await w.t.db.update(disputes).set({ status: "closed", outcome: "won", closedAt: new Date() })
      .where(and(eq(disputes.orgId, w.shop.orgId), eq(disputes.id, disputeId)));
    assert.equal((await eligibility(order.number)).eligible, true);

    // 2b) Scheduled and submitted fulfillment orders block until open/accepted.
    const future = new Date(Date.now() + 3_600_000);
    await w.t.db.update(fulfillmentOrders).set({ status: "scheduled", fulfillAt: future })
      .where(and(eq(fulfillmentOrders.orgId, w.shop.orgId), eq(fulfillmentOrders.id, fo.id)));
    const withScheduled = await eligibility(order.number);
    assert.equal(withScheduled.eligible, false);
    assert.deepEqual(withScheduled.blockers.map((b: Json) => b.code), ["fulfillment_order_scheduled"]);
    assert.equal(withScheduled.gates.scheduledFulfillmentOrders.length, 1);
    await w.t.db.update(fulfillmentOrders).set({ status: "open", fulfillAt: null, requestStatus: "submitted" })
      .where(and(eq(fulfillmentOrders.orgId, w.shop.orgId), eq(fulfillmentOrders.id, fo.id)));
    const withSubmitted = await eligibility(order.number);
    assert.equal(withSubmitted.eligible, false);
    assert.deepEqual(withSubmitted.blockers.map((b: Json) => b.code), ["fulfillment_order_submitted"]);
    assert.equal(withSubmitted.gates.submittedFulfillmentOrders.length, 1);
    await w.t.db.update(fulfillmentOrders).set({ requestStatus: "unsubmitted" })
      .where(and(eq(fulfillmentOrders.orgId, w.shop.orgId), eq(fulfillmentOrders.id, fo.id)));
    assert.equal((await eligibility(order.number)).eligible, true);

    // 3) Active third-party fraud gate.
    const accountId = randomUUIDv7();
    const evalId = randomUUIDv7();
    await w.t.db.insert(fraudAccounts).values({
      orgId: w.shop.orgId,
      id: accountId,
      fraudProvider: "signifyd",
      accountRef: "test-signifyd-1",
      live: false,
    });
    await w.t.db.insert(fraudEvaluations).values({
      orgId: w.shop.orgId,
      id: evalId,
      fraudProvider: "signifyd",
      fraudAccountId: accountId,
      orderId: order.id,
      mode: "post_auth",
      state: "submitted",
      idempotencyKey: `fraud_elig_${++seq}`,
      holdUntilDecision: true,
    });
    const withFraud = await eligibility(order.number);
    assert.equal(withFraud.eligible, false);
    assert.deepEqual(withFraud.blockers.map((b: Json) => b.code), ["fraud_gate_active"]);
    assert.equal(withFraud.gates.fraud.status, "active");
    await w.t.db.update(fraudEvaluations).set({ state: "decided", decision: "approve", decidedAt: new Date(), revision: 1 })
      .where(and(eq(fraudEvaluations.orgId, w.shop.orgId), eq(fraudEvaluations.id, evalId)));
    assert.equal((await eligibility(order.number)).eligible, true);

    // 4) Active DDP landed-cost gate (ddp mode without confirmed operation) on its own order (landed_cost_mode is immutable once set).
    const ddpOrder = await w.place([{ variant: w.shop.A, quantity: 1 }], { email: "ddp-gate@example.com" });
    assert.equal((await deliver(w.app, w.shop.orgId, chargeEvent(ddpOrder.stripePaymentIntentId!, "normal"))).status, 200);
    await w.t.db.update(orders).set({ landedCostMode: "ddp", dutyMinor: 300n, totalMinor: ddpOrder.totalMinor + 300n })
      .where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, ddpOrder.id)));
    const withDdp = await eligibility(ddpOrder.number);
    assert.equal(withDdp.eligible, false);
    assert.deepEqual(withDdp.blockers.map((b: Json) => b.code), ["landed_cost_gate_active"]);
    assert.equal(withDdp.gates.landedCost, "active");

    // 5) Order cancellation zeros remaining & eligible quantities.
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "Staff" });
    const cancelled = await eligibility(order.number);
    assert.equal(cancelled.eligible, false);
    assert.ok(cancelled.blockers.some((b: Json) => b.code === "order_cancelled"));
    assert.equal(cancelled.lines[0].remainingQuantity, 0);
    assert.equal(cancelled.lines[0].eligibleQuantity, 0);
  });

  test("refund quantity breakdown distinguishes CANCEL vs NO_RESTOCK vs full refund", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 3 }], { email: "refund-qty@example.com" });
    assert.equal((await deliver(w.app, w.shop.orgId, chargeEvent(order.stripePaymentIntentId!, "normal"))).status, 200);
    const lineId = await lineOf(order.id);

    // Partial CANCEL of 1 lowers both remainingQuantity and eligibleQuantity from 3 -> 2.
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "CANCEL" }],
    }, 201);
    const afterCancel = await eligibility(order.number);
    assert.equal(afterCancel.eligible, true);
    assert.deepEqual(afterCancel.lines[0], {
      lineItemId: lineId,
      sku: afterCancel.lines[0].sku,
      orderedQuantity: 3,
      fulfilledQuantity: 0,
      confirmedCancelledQuantity: 1,
      pendingCancelledQuantity: 0,
      returnedQuantity: 0,
      noRestockRefundedQuantity: 0,
      currentQuantity: 2,
      remainingQuantity: 2,
      refundableQuantity: 2,
      eligibleQuantity: 2,
    });

    // Partial NO_RESTOCK goodwill refund of 1 drops currentQuantity -> 1 while exposing noRestockRefundedQuantity=1
    // and keeping remainingQuantity=2 / eligibleQuantity=2 so merchants can apply custom goodwill-hold rules.
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }],
    }, 201);
    const afterGoodwill = await eligibility(order.number);
    assert.equal(afterGoodwill.eligible, true);
    assert.equal(afterGoodwill.lines[0].confirmedCancelledQuantity, 1);
    assert.equal(afterGoodwill.lines[0].noRestockRefundedQuantity, 1);
    assert.equal(afterGoodwill.lines[0].currentQuantity, 1);
    assert.equal(afterGoodwill.lines[0].remainingQuantity, 2);
    assert.equal(afterGoodwill.lines[0].eligibleQuantity, 2);

    // A separate order fully refunded (NO_RESTOCK 2/2 -> financialStatus === "refunded") is blocked with payment_refunded.
    const fullRefundOrder = await w.place([{ variant: w.shop.A, quantity: 2 }], { email: "full-norestock@example.com" });
    assert.equal((await deliver(w.app, w.shop.orgId, chargeEvent(fullRefundOrder.stripePaymentIntentId!, "normal"))).status, 200);
    const fullLineId = await lineOf(fullRefundOrder.id);
    await w.ok("POST", `/orders/${fullRefundOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: fullLineId, quantity: 2, restockType: "NO_RESTOCK" }],
      shipping: { fullRefund: true },
    }, 201);
    const blocked = await eligibility(fullRefundOrder.number);
    assert.equal(blocked.eligible, false);
    assert.ok(blocked.blockers.some((b: Json) => b.code === "payment_refunded"));
    assert.equal(blocked.lines[0].currentQuantity, 0);
    assert.equal(blocked.lines[0].noRestockRefundedQuantity, 2);
    assert.equal(blocked.lines[0].eligibleQuantity, 0);
  });

  test("manual_on_fulfill authorized orders are eligible until authorization expires, whereas manual capture requires capture first", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }], { email: "auth-fulfill@example.com" });
    assert.equal((await deliver(w.app, w.shop.orgId, chargeEvent(order.stripePaymentIntentId!, "normal"))).status, 200);
    const future = new Date(Date.now() + 86_400_000);
    const past = new Date(Date.now() - 60_000);

    // manual_on_fulfill with live authorization covering the full total is eligible so workers can capture-and-ship.
    const liveAuth = await evaluateOrderFulfillmentEligibility(w.t.db, {
      ...order,
      financialStatus: "authorized",
      captureMethod: "manual_on_fulfill",
      capturedMinor: 0n,
      authorizedMinor: order.totalMinor,
      authorizationExpiresAt: future,
    });
    assert.equal(liveAuth.eligible, true);
    assert.deepEqual(liveAuth.blockers, []);
    assert.equal(liveAuth.lines[0].eligibleQuantity, 1);

    // Expired manual_on_fulfill authorization blocks with authorization_expired.
    const expiredAuth = await evaluateOrderFulfillmentEligibility(w.t.db, {
      ...order,
      financialStatus: "authorized",
      captureMethod: "manual_on_fulfill",
      capturedMinor: 0n,
      authorizedMinor: order.totalMinor,
      authorizationExpiresAt: past,
    });
    assert.equal(expiredAuth.eligible, false);
    assert.deepEqual(expiredAuth.blockers.map((b) => b.code), ["authorization_expired"]);

    // Plain manual capture (not manual_on_fulfill) blocks with payment_not_captured.
    const manualAuth = await evaluateOrderFulfillmentEligibility(w.t.db, {
      ...order,
      financialStatus: "authorized",
      captureMethod: "manual",
      capturedMinor: 0n,
      authorizedMinor: order.totalMinor,
      authorizationExpiresAt: future,
    });
    assert.equal(manualAuth.eligible, false);
    assert.deepEqual(manualAuth.blockers.map((b) => b.code), ["payment_not_captured"]);
  });

  test("cm.order.mark_as_paid emits fulfillment_eligible and detects pre-existing fulfillment holds on archway_v1 snapshot", async () => {
    delivered.length = 0;
    const created = await w.ok("POST", "/draft-orders", {
      email: "manual-paid@example.com",
      lines: [{ variantId: w.shop.B.id, quantity: 1 }],
    }, 201);
    const completed = await w.ok("POST", `/draft-orders/${created.draftOrder.id}/complete`, {
      expectedVersion: created.draftOrder.version,
      paymentPending: true,
    }, 201);
    const orderId = completed.order.id as string;
    const [fo] = await w.t.db.select().from(fulfillmentOrders)
      .where(and(eq(fulfillmentOrders.orgId, w.shop.orgId), eq(fulfillmentOrders.orderId, orderId)));
    assert.ok(fo);
    await w.t.db.insert(fulfillmentHolds).values({
      orgId: w.shop.orgId,
      id: randomUUIDv7(),
      legacyId: BigInt(920_000 + ++seq),
      orderId,
      fulfillmentOrderId: fo.id,
      handle: "manual-hold",
      reason: "other",
      heldBy: "Ops",
    });

    await w.ok("POST", `/orders/${completed.order.number}/mark-as-paid`, {});
    await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(Date.now() + 5_000) });
    const paidHook = delivered.find((d) => d.body?.data?.order_id === orderId);
    assert.ok(paidHook, "expected archway_v1 commerce.order.paid for mark-as-paid order");
    assert.equal(paidHook.body.data.fulfillment_eligible, false);
    assert.deepEqual(paidHook.body.data.fulfillment_blockers, ["fulfillment_order_on_hold"]);
  });

  test("enforces staff read_orders scope, redacts personal hold fields for non-PII agents, and scrubs hold PII on GDPR erasure", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "secret-buyer@example.com" });
    assert.equal((await deliver(w.app, w.shop.orgId, chargeEvent(order.stripePaymentIntentId!, "normal"))).status, 200);

    // Plant an order hold carrying customer email and a fulfillment hold carrying customer name in handle.
    await w.t.db.update(orders).set({
      holdReason: "Discount ONCE1 is once per customer and secret-buyer@example.com has used it before",
      attentionReason: "Discount ONCE1 is once per customer and secret-buyer@example.com has used it before",
    }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    const [fo] = await w.t.db.select().from(fulfillmentOrders)
      .where(and(eq(fulfillmentOrders.orgId, w.shop.orgId), eq(fulfillmentOrders.orderId, order.id)));
    await w.t.db.insert(fulfillmentHolds).values([
      {
        orgId: w.shop.orgId,
        id: randomUUIDv7(),
        legacyId: BigInt(910_000 + ++seq),
        orderId: order.id,
        fulfillmentOrderId: fo.id,
        handle: "Ada Lovelace VIP hold",
        externalId: "ext-ada-lovelace",
        reason: "other",
        heldBy: "Staff",
      },
      {
        orgId: w.shop.orgId,
        id: randomUUIDv7(),
        legacyId: BigInt(910_000 + ++seq),
        orderId: order.id,
        fulfillmentOrderId: fo.id,
        handle: "fraud:signifyd",
        reason: "high_risk_of_fraud",
        heldBy: "system:gate",
      },
    ]);

    // Non-PII agent key gets 200 with zero PII leaked, holdReason=null, handle=null, isHeld=true, blockers preserved.
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
    const catalogOnlyStaff = await createKey(w.t.db, {
      orgId: w.shop.orgId,
      kind: "person",
      role: "staff",
      display: "CatalogStaff",
      access: { permissionMode: "scoped", scopes: ["read_products"] },
    });
    const ordersOnlyStaff = await createKey(w.t.db, {
      orgId: w.shop.orgId,
      kind: "person",
      role: "staff",
      display: "OrdersStaff",
      access: { permissionMode: "scoped", scopes: ["read_orders"] },
    });
    const agent = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "FulfillBot", onBehalfOf: staff.id });
    const agentRes = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/fulfillment-eligibility`, {
      headers: { authorization: `Bearer ${agent.key}` },
    });
    assert.equal(agentRes.status, 200);
    const agentText = await agentRes.text();
    assert.doesNotMatch(agentText, /secret-buyer@example\.com|Ada Lovelace/i);
    const agentJson = JSON.parse(agentText) as Json;
    assert.equal(agentJson.eligible, false);
    assert.equal(agentJson.isHeld, true);
    assert.equal(agentJson.holdReason, null);
    assert.equal(agentJson.gates.activeFulfillmentHolds[0].handle, null);
    assert.deepEqual(agentJson.blockers.map((b: Json) => b.code).sort(), ["fulfillment_order_on_hold", "order_on_hold"]);

    // Unauthenticated / invalid bearer token gets 401; scoped staff key lacking read_orders gets 403; scoped read_orders key gets 200.
    const unauthRes = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/fulfillment-eligibility`, {
      headers: { authorization: "Bearer invalid-token" },
    });
    assert.equal(unauthRes.status, 401);
    const deniedStaffRes = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/fulfillment-eligibility`, {
      headers: { authorization: `Bearer ${catalogOnlyStaff.key}` },
    });
    assert.equal(deniedStaffRes.status, 403);
    const allowedStaffRes = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/fulfillment-eligibility`, {
      headers: { authorization: `Bearer ${ordersOnlyStaff.key}` },
    });
    assert.equal(allowedStaffRes.status, 200);

    // Staff key sees full holdReason and fulfillment hold handle unredacted prior to erasure.
    const staffRes = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/fulfillment-eligibility`, {
      headers: { authorization: `Bearer ${staff.key}` },
    });
    assert.equal(staffRes.status, 200);
    const staffJson = (await staffRes.json()) as Json;
    assert.equal(staffJson.isHeld, true);
    assert.equal(staffJson.eligible, false);
    assert.match(staffJson.holdReason ?? "", /secret-buyer@example\.com/);
    assert.ok(staffJson.gates.activeFulfillmentHolds.some((h: Json) => h.handle === "Ada Lovelace VIP hold"));
    assert.ok(staffJson.gates.activeFulfillmentHolds.some((h: Json) => h.handle === "fraud:signifyd"));

    // GDPR erasure scrubs customer email from holdReason/attentionReason, scrubs caller-typed hold handle + externalId,
    // and preserves managed gate hold handles (`fraud:*` / `landed_cost:*`) so releaseGateHolds still works.
    await erase(w, order.customerId!);
    const afterEraseRes = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/fulfillment-eligibility`, {
      headers: { authorization: `Bearer ${staff.key}` },
    });
    assert.equal(afterEraseRes.status, 200);
    const afterEraseText = await afterEraseRes.text();
    assert.doesNotMatch(afterEraseText, /secret-buyer@example\.com|Ada Lovelace|ext-ada-lovelace/i);
    const afterEraseJson = JSON.parse(afterEraseText) as Json;
    assert.ok(afterEraseJson.gates.activeFulfillmentHolds.some((h: Json) => h.handle === "fraud:signifyd"));
    const holdRows = await w.t.db.select().from(fulfillmentHolds)
      .where(and(eq(fulfillmentHolds.orgId, w.shop.orgId), eq(fulfillmentHolds.orderId, order.id)));
    assert.ok(holdRows.every((h) => h.externalId === null));
  });
});
