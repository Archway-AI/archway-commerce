import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { applyDispute } from "../checkout/disputes.ts";
import { agentHarness } from "../checkout/agent-harness.ts";
import { ATTEMPT_ABANDON_MS, reconcileAgentPayments } from "../checkout/agent-payments.ts";
import { signPayload } from "../checkout/stripe.ts";
import { beginCheckout, chargeObject, deliver, levelOf, usedCount, sessionObject, stripeEvent, WEBHOOK_SECRET } from "../checkout/test-support.ts";
import { erase } from "../customer/erasure-test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { agentPaymentAttempts, checkouts, disputes, orders, paymentSnapshots, paymentTransactions, providerEvents, refundPlans, refunds, shops } from "../db/schema.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { logger } from "../ops/log.ts";
import { drainProviderEvents } from "../ops/provider-replay-worker.ts";
import { drainStripeEvents } from "../ops/stripe-replay-worker.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { resolveCheckoutHandleShop } from "../shop/resolve.ts";
import { receiveEvent } from "../webhooks/stripe.ts";
import { normalizeStripeEvent } from "./events.ts";
import { registerMerchantAccount, registerPaymentAccount, retirePaymentAccount } from "./accounts.ts";

async function primary(w: Pick<OrderWorld, "db" | "shop">, paymentProvider: "stripe" | "adyen" | "braintree", merchantRef = `acct_${paymentProvider}`) {
  const { orgId } = w.shop;
  const account = await registerPaymentAccount(w.db, orgId, { paymentProvider, merchantRef, accepting: true, live: false });
  const merchant = await registerMerchantAccount(w.db, orgId, { providerAccountId: account.id, externalRef: merchantRef });
  await w.db.update(shops).set({ defaultPaymentProvider: paymentProvider, defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
  return { providerAccountId: account.id, merchantAccountId: merchant.id };
}

function post(w: OrderWorld, provider: string, body: string, signature = signPayload(body, WEBHOOK_SECRET)) {
  return withOrg(w.shop.orgId, () => w.app.request(`/webhooks/payments/${provider}/${w.shop.orgId}`, {
    method: "POST", body, headers: { "content-type": "application/json", ...(signature && { "stripe-signature": signature }) },
  }));
}

test("provider ingress refuses invalid requests without storing receipts", async t => {
  const w = await orderWorld("paymentsrefused");
  t.after(w.done);
  await primary(w, "stripe");
  const event = stripeEvent("charge.succeeded", { id: "ch_other", object: "charge" });
  const body = JSON.stringify(event);
  const signature = signPayload(body, WEBHOOK_SECRET);
  assert.equal((await post(w, "unknown", body)).status, 404);
  for (const provider of ["braintree", "adyen"]) assert.equal((await post(w, provider, body)).status, 503);
  assert.equal((await post(w, "stripe", body, "")).status, 400);
  assert.equal((await post(w, "stripe", "{")).status, 400);
  assert.equal((await post(w, "stripe", body, `${signature},${signature}`)).status, 400);
  assert.equal((await post(w, "stripe", body, signPayload(body, "different-test-key"))).status, 401);
  assert.equal((await post(w, "stripe", JSON.stringify({ ...event, account: "acct_foreign" }))).status, 401);
  assert.equal((await post(w, "stripe", JSON.stringify({ ...event, livemode: true }))).status, 401);
  assert.equal((await post(w, "stripe", "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1))).status, 413);
  assert.deepEqual(await w.db.select().from(providerEvents), []);
});

test("a checkout keeps its merchant across primary switches, duplicate delivery, refund, dispute and erasure", async t => {
  const w = await orderWorld("paymentsswitch");
  t.after(w.done);
  const { db, shop, app, stripe } = w;
  const { orgId } = shop;
  const route = await primary(w, "stripe");
  const checkRoute = (row: { paymentProvider?: string | null; provider?: string; providerAccountId: string | null; merchantAccountId: string | null }) =>
    assert.deepEqual([row.paymentProvider ?? row.provider, row.providerAccountId, row.merchantAccountId], ["stripe", route.providerAccountId, route.merchantAccountId]);
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  checkRoute(checkout);
  assert.match(checkout.checkoutHandle!, /^[a-f0-9]{64}$/);
  assert.equal(await resolveCheckoutHandleShop(db, checkout.checkoutHandle!), orgId);
  assert.equal(await resolveCheckoutHandleShop(db, checkout.checkoutHandle!, randomUUIDv7()), null);
  assert.equal(checkout.providerSessionId, sessionId);

  await primary(w, "adyen");
  const payment = "pi_test_original";
  const charge = "ch_original";
  const completed = stripeEvent("checkout.session.completed", {
    ...sessionObject({ checkoutId: checkout.id, sessionId, orgId, amountTotal: Number(checkout.totalMinor) }),
    payment_intent: { id: payment, latest_charge: charge }, invoice: "in_original",
  });
  assert.equal((await post(w, "stripe", JSON.stringify(completed))).status, 200);
  assert.deepEqual(await (await deliver(app, orgId, completed)).json(), { received: true, receipt: "duplicate" });
  const receipts = await db.select().from(providerEvents).where(eq(providerEvents.eventId, completed.id));
  assert.equal(receipts.length, 1);
  const [receipt] = receipts;
  checkRoute(receipt);
  assert.ok(receipt.processedAt);
  assert.deepEqual([receipt.envelopeVersion, receipt.providerPaymentId, receipt.providerChargeId], [1, payment, charge]);
  assert.deepEqual(receipt.payload, completed);
  const placed = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.equal(placed.length, 1);
  const [order] = placed;
  checkRoute(order);
  assert.equal(order.financialStatus, "paid");
  assert.deepEqual([order.providerSessionId, order.providerPaymentId, order.providerChargeId, order.providerInvoiceId, order.providerAmountTotalMinor],
    [sessionId, payment, charge, "in_original", order.stripeAmountTotalMinor]);
  assert.deepEqual([order.stripeCheckoutSessionId, order.stripePaymentIntentId, order.stripeChargeId, order.stripeInvoiceId], [sessionId, payment, charge, "in_original"]);

  await primary(w, "braintree");
  await w.ok("POST", `/orders/${order.number}/refunds`, { amountMinor: 500, reason: "Price adjustment" }, 201);
  assert.deepEqual(stripe.refundCalls.map(c => c.params.payment_intent), [payment]);
  const refundId = stripe.refundCalls[0].id;
  const [plan] = await db.select().from(refundPlans).where(eq(refundPlans.orderId, order.id));
  checkRoute(plan);
  assert.deepEqual([plan.stripeMinor, plan.providerMinor], [500n, 500n]);
  const [refund] = await db.select().from(refunds).where(eq(refunds.orderId, order.id));
  checkRoute(refund);
  assert.deepEqual([refund.stripeRefundId, refund.providerRefundId, refund.providerPaymentId], [refundId, refundId, payment]);
  const transactions = await db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id));
  assert.equal(transactions.length, 2);
  for (const tx of transactions) {
    checkRoute(tx);
    assert.equal(tx.providerObjectId, tx.stripeObjectId);
    assert.equal(tx.providerChargeId, charge);
    assert.equal(tx.providerObjectId, tx.kind === "sale" ? payment : refundId);
    if (tx.kind === "sale") assert.deepEqual([tx.providerSessionId, tx.stripeSessionId], [sessionId, sessionId]);
  }
  const disputeId = "dp_original";
  const event = stripeEvent("charge.dispute.created", {
    id: disputeId, object: "dispute", amount: 1000, currency: "cad", charge, payment_intent: payment,
    reason: "fraudulent", status: "needs_response", created: completed.created, metadata: {},
  });
  assert.equal((await post(w, "stripe", JSON.stringify(event))).status, 200);
  const [dispute] = await db.select().from(disputes).where(eq(disputes.orderId, order.id));
  checkRoute(dispute);
  assert.deepEqual([dispute.providerDisputeId, dispute.providerPaymentId, dispute.providerChargeId], [disputeId, payment, charge]);
  assert.deepEqual([dispute.stripeDisputeId, dispute.paymentIntent, dispute.stripeChargeId], [disputeId, payment, charge]);

  // Each stored payload is opaque and has exactly one typed match. Only the
  // reference column links it to this customer.
  const otherId = randomUUIDv7();
  await db.insert(paymentSnapshots).values([checkout.id, otherId].map(id => ({
    orgId, id, currency: "CAD", money: {}, lines: [], tax: {}, customerDetailsCiphertext: Buffer.from("fixture"),
  })));
  const refs = [{ providerPaymentId: payment }, { providerChargeId: charge }, { providerRefundId: refundId }, { providerDisputeId: disputeId }];
  const typed = [...refs, { providerPaymentId: "pi_unrelated" }].map((ref, i) => ({
    orgId, provider: "stripe", ...route, eventId: `typed_${i}`, type: "example", processedAt: new Date(),
    payload: { data: { object: { customer_name: "EraseFixture" } } }, lastError: "EraseFixture", ...ref,
  }));
  await db.insert(providerEvents).values(typed);
  await erase(w, order.customerId!);
  for (const [i, source] of typed.entries()) {
    const [row] = await db.select().from(providerEvents).where(eq(providerEvents.eventId, source.eventId));
    checkRoute(row);
    assert.equal(row.orgId, orgId);
    assert.equal(JSON.stringify(row.payload).includes("EraseFixture"), i === refs.length);
    assert.equal(row.lastError === source.lastError, i === refs.length);
  }
  const snapshots = await db.select().from(paymentSnapshots).where(eq(paymentSnapshots.orgId, orgId));
  assert.equal(snapshots.find(s => s.id === checkout.id)!.customerDetailsCiphertext, null);
  assert.ok(snapshots.find(s => s.id === checkout.id)!.erasedAt);
  assert.ok(snapshots.find(s => s.id === otherId)!.customerDetailsCiphertext);
  assert.deepEqual(await (await deliver(app, orgId, completed)).json(), { received: true, receipt: "duplicate" });
});

test("failed receipts respect due time and lease fences and dead-letter after four retries", async t => {
  const w = await orderWorld("paymentsreplay");
  t.after(w.done);
  const { db, stripe, shop: { orgId } } = w;
  const event = stripeEvent("charge.refunded", chargeObject({ orgId, paymentIntent: "pi_missing", amountRefunded: 400 }));
  const key = eq(providerEvents.eventId, event.id);
  await db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: event.id, type: event.type, payload: event });
  const run = () => drainProviderEvents(db, { stripe }, orgId);
  // Replace the lease during a provider read, before the worker can lock the receipt.
  stripe.listRefunds = async function* () {
    await db.update(providerEvents).set({ leaseUntil: sql`now() + interval '10 minutes'` }).where(key);
  };
  assert.equal((await run()).skipped, 1);
  assert.equal((await run()).skipped, 1);
  const [stolen] = await db.select().from(providerEvents).where(key);
  assert.ok(stolen.leaseUntil && !stolen.processedAt && !stolen.lastError);
  assert.equal(stolen.attemptCount, 0);
  stripe.listRefunds = async function* () { throw new Error("private@example.com"); };
  for (const [index, minutes] of [1, 5, 30, 120, null].entries()) {
    await db.update(providerEvents).set({ nextAttemptAt: null, leaseUntil: sql`now() - interval '1 second'` }).where(key);
    const result = await run();
    assert.equal(result.failed, 1);
    assert.equal(result.deadLettered, minutes === null ? 1 : 0);
    const [row] = await db.select().from(providerEvents).where(key);
    assert.equal(row.lastError, "replay_failed");
    assert.equal(row.attemptCount, index + 1);
    assert.equal(row.leaseUntil, null);
    assert.equal(row.terminalDisposition, minutes === null ? "dead_letter" : null);
    if (minutes === null) assert.equal(row.nextAttemptAt, null);
    else assert.ok(Math.abs(row.nextAttemptAt!.getTime() - Date.now() - minutes * 60_000) < 5000);
    assert.equal((await drainStripeEvents(db, { stripe }, orgId)).skipped, 1);
  }
  const ignored = stripeEvent("unknown.event", { id: "irrelevant" });
  await db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: ignored.id, type: ignored.type, payload: ignored });
  await run();
  const [row] = await db.select().from(providerEvents).where(eq(providerEvents.eventId, ignored.id));
  assert.ok(row.processedAt);
  assert.equal(row.terminalDisposition, "ignored");
});

test("a locked receipt cannot starve the next payment and losing the lease prevents settlement", async t => {
  const w = await orderWorld("paymentsfence");
  t.after(w.done);
  const { db, stripe, shop, app } = w;
  const { orgId } = shop;
  const route = await primary(w, "stripe");
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const session = sessionObject({ orgId, checkoutId: checkout.id, sessionId, amountTotal: Number(checkout.totalMinor) });
  const paid = stripeEvent("checkout.session.completed", session);
  const unsupported = stripeEvent("unknown.event", { id: "unused" });
  await db.insert(providerEvents).values([paid, unsupported].map((event, i) => ({
    ...route, orgId, provider: "stripe", type: event.type, eventId: event.id, payload: event, receivedAt: new Date(i),
  })));
  await db.transaction(async tx => {
    await tx.select().from(providerEvents).where(eq(providerEvents.eventId, paid.id)).for("update");
    const result = await drainProviderEvents(db, { stripe }, orgId, undefined, 1);
    assert.equal(result.skipped, 1);
    const [other] = await tx.select().from(providerEvents).where(eq(providerEvents.eventId, unsupported.id));
    assert.equal(other.terminalDisposition, "ignored");
  });
  const key = eq(providerEvents.eventId, paid.id);
  await db.update(providerEvents).set({ leaseUntil: sql`now() + interval '2 minutes'` }).where(key);
  await assert.rejects(receiveEvent(db, orgId, paid, { replay: true, leaseToken: new Date().toISOString() }), /lease lost/);
  assert.deepEqual(await db.select().from(orders), []);
  await db.update(providerEvents).set({ leaseUntil: null }).where(key);
  assert.equal((await drainStripeEvents(db, { stripe }, orgId)).processed, 1);
  assert.equal((await db.select().from(orders)).length, 1);
  assert.deepEqual(await (await post(w, "stripe", JSON.stringify(paid))).json(), { received: true, receipt: "duplicate" });
});

test("Stripe normalization keeps source objects intact and separates payment, billing and risk signals", () => {
  const route = { orgId: "shop", paymentProvider: "stripe", live: false, accountId: "parent", merchantAccountId: "merchant" } as const;
  const wire = { id: "cs_test", amount_total: 1250, currency: "cad", payment_status: "unpaid",
    metadata: { checkout_id: "checkout" }, payment_intent: { id: "pi_test", latest_charge: { id: "ch_test" } } };
  const raw = stripeEvent("checkout.session.completed", wire);
  const source = structuredClone(raw);
  const event = normalizeStripeEvent(route, raw);
  assert.equal(event.kind, "payment");
  assert.deepEqual(event.payment, { state: "processing", amount: { minor: 1250n, currency: "CAD" },
    sessionId: wire.id, paymentId: "pi_test", chargeId: "ch_test", checkoutId: "checkout" });
  assert.deepEqual(raw, source);
  for (const [type, kind] of Object.entries({
    "refund.updated": "refund", "charge.dispute.created": "dispute", "payment_method.detached": "method",
    "invoice.paid": "billing", "charge.succeeded": "risk", "payout.updated": "finance", "unsupported": "ignored",
  })) {
    const normalized = normalizeStripeEvent(route, stripeEvent(type, { id: "object", payment_intent: "pi_test", amount: 100, currency: "cad" }));
    assert.deepEqual([normalized.kind, normalized.version, normalized.route], [kind, 1, route]);
  }
});

test("Stripe rotation keeps existing obligations on A and accepts new checkouts on B", async t => {
  const w = await orderWorld("rotation");
  t.after(w.done);
  const { app, db, shop, stripe } = w;
  const { orgId } = shop;
  const a = await primary(w, "stripe");
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  const paid = stripeEvent("checkout.session.completed", sessionObject({ orgId, checkoutId: checkout.id, sessionId,
    amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_old" }));
  assert.equal((await deliver(app, orgId, paid)).status, 200);
  const [order] = await db.select().from(orders);
  const stale = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  assert.equal((await levelOf(db, orgId, shop.B.id)).reserved, 1);
  await retirePaymentAccount(db, orgId, a.providerAccountId);
  const b = await primary(w, "stripe", "acct_replacement");
  const incoming = stripeEvent("unknown.event", { id: "obj_current" });
  assert.equal((await post(w, "stripe", JSON.stringify(incoming))).status, 200);
  const [receipt] = await db.select().from(providerEvents).where(eq(providerEvents.eventId, incoming.id));
  assert.equal(receipt.providerAccountId, b.providerAccountId);
  const fresh = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  assert.equal(fresh.checkout.providerAccountId, b.providerAccountId);
  const expired = stripeEvent("checkout.session.expired", { id: stale.sessionId, metadata: { org_id: orgId, checkout_id: stale.checkout.id },
    client_reference_id: stale.checkout.id });
  assert.equal((await deliver(app, orgId, expired)).status, 200);
  assert.equal((await levelOf(db, orgId, shop.B.id)).reserved, 0);
  const current = stripeEvent("checkout.session.completed", sessionObject({ orgId, checkoutId: fresh.checkout.id,
    sessionId: fresh.sessionId, amountTotal: Number(fresh.checkout.totalMinor), paymentIntent: "pi_new" }));
  assert.equal((await post(w, "stripe", JSON.stringify(current))).status, 200);
  assert.equal((await deliver(app, orgId, current)).status, 200);
  await w.ok("POST", `/orders/${order.number}/refunds`, { amountMinor: 500, reason: "Price adjustment" }, 201);
  assert.equal(stripe.refundCalls[0].params.payment_intent, "pi_old");
  const [refund] = await db.select().from(refunds).where(eq(refunds.orderId, order.id));
  assert.deepEqual([refund.providerAccountId, refund.merchantAccountId], [a.providerAccountId, a.merchantAccountId]);
  const dispute = stripeEvent("charge.dispute.created", { id: "dp_old", object: "dispute", amount: 100, currency: "cad",
    payment_intent: "pi_old", charge: "ch_old", status: "needs_response" });
  assert.equal((await post(w, "stripe", JSON.stringify(dispute))).status, 200);
  assert.equal((await db.select().from(disputes))[0].providerAccountId, a.providerAccountId);
  const closed = stripeEvent("charge.dispute.closed", { id: "dp_old", object: "dispute", amount: 100, currency: "cad",
    payment_intent: "pi_old", charge: "ch_old", status: "won" });
  await db.insert(providerEvents).values({ ...a, orgId, provider: "stripe", eventId: closed.id, type: closed.type, payload: closed });
  assert.equal((await drainProviderEvents(db, { stripe }, orgId)).processed, 1);
  assert.equal((await db.select().from(disputes))[0].outcome, "won");
});

test("routed foreign disputes retain only a processed stub", async t => {
  const w = await orderWorld("foreigndispute");
  t.after(w.done);
  await primary(w, "stripe");
  const event = stripeEvent("charge.dispute.created", { id: "dp_foreign", object: "dispute", payment_intent: "pi_foreign",
    charge: "ch_foreign", metadata: { customer: "PrivateFixture" } });
  assert.equal((await (await post(w, "stripe", JSON.stringify(event))).json()).receipt, "ignored");
  const [row] = await w.db.select().from(providerEvents);
  assert.ok(row.processedAt);
  assert.equal(row.terminalDisposition, "ignored");
  assert.equal(JSON.stringify(row.payload).includes("PrivateFixture"), false);
  assert.equal((await drainProviderEvents(w.db, { stripe: w.stripe }, w.shop.orgId)).failed, 0);
});

test("signed redelivery settles an owned dead-letter dispute once the order exists", async t => {
  const w = await orderWorld("disputeretry");
  t.after(w.done);
  const { app, db, shop, stripe } = w;
  const { orgId } = shop;
  await primary(w, "stripe");
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  const event = stripeEvent("charge.dispute.created", { id: "dp_retry", object: "dispute", amount: 100, currency: "cad",
    payment_intent: "pi_retry", charge: "ch_retry", status: "needs_response", metadata: { org_id: orgId } });
  const send = () => post(w, "stripe", JSON.stringify(event));
  const key = eq(providerEvents.eventId, event.id);
  const receipt = async () => (await db.select().from(providerEvents).where(key))[0];
  assert.ok((await send()).status >= 400);
  const exhaustRetries = async () => {
    for (let i = 0; i < 5; i++) {
      await db.update(providerEvents).set({ nextAttemptAt: null }).where(key);
      assert.equal((await drainProviderEvents(db, { stripe }, orgId)).failed, 1);
    }
    assert.equal((await receipt()).terminalDisposition, "dead_letter");
  };
  await exhaustRetries();
  assert.ok((await send()).status >= 400);
  const reopened = await receipt();
  assert.equal(reopened.terminalDisposition, null);
  assert.equal(reopened.processedAt, null);
  await exhaustRetries();
  const paid = stripeEvent("checkout.session.completed", sessionObject({ orgId, checkoutId: checkout.id, sessionId,
    amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_retry" }));
  assert.equal((await deliver(app, orgId, paid)).status, 200);
  const result = await send();
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { received: true, receipt: "processed" });
  const row = await receipt();
  assert.ok(row.processedAt);
  assert.equal(row.terminalDisposition, null);
  assert.equal(row.attemptCount, 0);
  assert.equal((await db.select().from(disputes))[0].stripeDisputeId, "dp_retry");
});

test("a routed agent payment that never reached Stripe releases stock and its single-use code after the search window", async t => {
  const h = await agentHarness("paymentsagent");
  t.after(h.close);
  const { db } = h.t;
  const { orgId, A } = h.shop;
  const route = await primary({ db, shop: h.shop }, "stripe");
  const discount = { discounts: { codes: ["FIVEOFF"] } };
  const { id } = (await h.ucpCreate(discount)).out;
  h.stripe.confirmFault = "timeout_before";
  await h.ucpComplete(id, randomUUIDv7());
  const [attempt] = await db.select().from(agentPaymentAttempts);
  const [checkout] = await db.select().from(checkouts).where(eq(checkouts.id, attempt.checkoutId));
  assert.equal(checkout.providerAccountId, route.providerAccountId);
  assert.equal(checkout.merchantAccountId, route.merchantAccountId);
  const sweep = (age: number) => reconcileAgentPayments(db, { stripe: h.stripe }, { now: new Date(attempt.createdAt.getTime() + age) });
  assert.equal((await sweep(ATTEMPT_ABANDON_MS - 1)).released, 0);
  assert.equal((await levelOf(db, orgId, A.id)).reserved, 1);
  assert.equal(await usedCount(db, orgId, "FIVEOFF"), 1);

  assert.equal((await sweep(ATTEMPT_ABANDON_MS)).released, 1);
  assert.equal((await db.select().from(agentPaymentAttempts))[0].status, "abandoned");
  assert.equal((await levelOf(db, orgId, A.id)).reserved, 0);
  assert.equal(await usedCount(db, orgId, "FIVEOFF"), 0);
  assert.equal((await h.ucp("cancel_checkout", { id }, { idempotencyKey: randomUUIDv7() })).out.status, "canceled");
  h.stripe.confirmFault = null;
  const next = (await h.ucpCreate(discount)).out;
  assert.equal((await h.ucpComplete(next.id, randomUUIDv7())).out.status, "completed");
  assert.equal(await usedCount(db, orgId, "FIVEOFF"), 1);
});

for (const mismatch of ["session", "payment"]) {
  test(`a paid checkout with a mismatched ${mismatch} is held for review`, async t => {
    const w = await orderWorld(`mismatch${mismatch}`);
    t.after(w.done);
    const { app, shop, stripe, db } = w;
    const { orgId } = shop;
    await primary(w, "stripe");
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    if (mismatch === "payment") {
      await db.update(checkouts).set({ providerPaymentId: "pi_expected" }).where(eq(checkouts.id, checkout.id));
    }
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_settled",
      sessionId: mismatch === "session" ? "cs_settled" : sessionId,
    }));
    assert.deepEqual(await (await deliver(app, orgId, event)).json(), { received: true, receipt: "processed" });
    const [order] = await db.select().from(orders).where(eq(orders.checkoutId, checkout.id));
    assert.equal(order.financialStatus, "paid");
    assert.match(order.holdReason ?? "", new RegExp(mismatch, "i"));
    assert.equal(order.attentionReason, order.holdReason);
    assert.equal(order.providerPaymentId, "pi_settled");
    const [saved] = await db.select().from(checkouts).where(eq(checkouts.id, checkout.id));
    assert.equal(saved.providerSessionId, sessionId);
    if (mismatch === "payment") assert.equal(saved.providerPaymentId, "pi_expected");
  });
}

async function disputeFixture(w: OrderWorld) {
  const { app, shop, stripe, db } = w;
  const { orgId } = shop;
  await primary(w, "stripe");
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  const paid = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id, sessionId, orgId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_corrected",
  }));
  assert.equal((await deliver(app, orgId, paid)).status, 200);
  const dispute = { id: "dp_corrected", object: "dispute", amount: 500, currency: "cad", payment_intent: "pi_corrected" };
  const close = async (status: string, offset = 0) => {
    const event = stripeEvent("charge.dispute.closed", { ...dispute, status });
    assert.equal((await deliver(app, orgId, { ...event, created: paid.created + offset })).status, 200);
    const [row] = await db.select().from(disputes).where(eq(disputes.orgId, orgId));
    const [order] = await db.select().from(orders).where(eq(orders.id, row.orderId));
    const losses = await db.select().from(paymentTransactions).where(eq(paymentTransactions.kind, "dispute"));
    return { outcome: row.outcome, closedAt: row.closedAt, attention: order.attentionReason, losses: losses.length };
  };
  return { close, dispute, baseTime: paid.created };
}

test("a corrected dispute closure updates the outcome and records one loss", async t => {
  const w = await orderWorld("disputecorrection");
  t.after(w.done);
  const { close } = await disputeFixture(w);
  for (const status of ["won", "lost", "lost"]) {
    const row = await close(status);
    assert.equal(row.outcome, status);
    assert.equal(row.losses, status === "lost" ? 1 : 0);
  }
});

test("a loss reversal keeps the order flagged and a second loss never books twice", async t => {
  const w = await orderWorld("disputereversal");
  t.after(w.done);
  const { close } = await disputeFixture(w);
  const first = await close("lost");
  assert.equal(first.losses, 1);
  assert.match(first.attention ?? "", /Dispute dp_corrected lost/);
  const won = await close("won");
  assert.equal(won.outcome, "won");
  assert.equal(won.losses, 1);
  assert.match(won.attention ?? "", /Dispute dp_corrected .*won.*loss was booked.*review.*reverse/);
  const last = await close("lost", 1);
  assert.equal(last.outcome, "lost");
  assert.equal(last.losses, 1);
  assert.doesNotMatch(last.attention ?? "", /reverse/);
  const inquiry = await close("warning_closed", 2);
  assert.equal(inquiry.outcome, "closed");
  assert.match(inquiry.attention ?? "", /Dispute dp_corrected .*closed.*loss was booked.*review.*reverse/);
});

test("an older dispute closure cannot replace a newer win", async t => {
  const w = await orderWorld("disputeolder");
  t.after(w.done);
  const { close, dispute, baseTime } = await disputeFixture(w);
  const won = await close("won", 100);
  assert.equal(won.outcome, "won");
  assert.equal(won.losses, 0);
  assert.equal(won.closedAt?.getTime(), (baseTime + 100) * 1000);
  assert.deepEqual(await close("lost", 50), won);
  const newer = await close("won", 200);
  assert.equal(newer.closedAt?.getTime(), (baseTime + 200) * 1000);
  const eventCreatedAt = new Date((baseTime + 150) * 1000);
  assert.equal(await w.db.transaction(tx => applyDispute(tx, {
    orgId: w.shop.orgId, eventId: "evt_stale", now: new Date(), eventCreatedAt,
  }, "charge.dispute.closed", { ...dispute, status: "lost" })), "unchanged");
  assert.deepEqual(await close("lost", 150), newer);
});

test("replay renews the receipt during provider I/O and counts a failure against the renewed lease", async t => {
  const w = await orderWorld("paymentsheartbeat");
  t.after(w.done);
  const { db, stripe, shop: { orgId } } = w;
  const event = stripeEvent("charge.refunded", chargeObject({ orgId, paymentIntent: "pi_slow", amountRefunded: 400 }));
  await db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: event.id, type: event.type, payload: event });
  const read = async () => (await db.select().from(providerEvents).where(eq(providerEvents.eventId, event.id)))[0];
  const warnings = t.mock.method(logger, "warn", () => {});
  t.mock.timers.enable({ apis: ["setInterval"] });
  let renewed = false;
  stripe.listRefunds = async function* () {
    const first = (await read()).leaseUntil!;
    await new Promise(resolve => setTimeout(resolve, 5));
    t.mock.timers.tick(30_000);
    for (let i = 0; i < 50; i++) {
      if ((await read()).leaseUntil! > first) { renewed = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("private@example.com");
  };
  const result = await drainProviderEvents(db, { stripe }, orgId);
  assert.ok(renewed);
  assert.equal(result.failed, 1);
  assert.equal((await read()).attemptCount, 1);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments).filter(([name]) => name === "provider.replay.failed"), [["provider.replay.failed", {
    orgId, provider: "stripe", eventId: event.id, reasonCode: "replay_failed", attemptCount: 1,
  }]]);
});
