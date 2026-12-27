import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, orderPaymentSchedules, orders, products } from "../db/schema.ts";
import { deliverEmails, MAX_ATTEMPTS, settleBackgroundEmails } from "../email/deliver.ts";
import { queueNotice } from "../email/notice-queue.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { planCart, registerBillingRoute } from "../subscriptions/test-support.ts";

describe("Admin payment reminders", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("schedule-reminder"); });
  after(async () => { await w.done(); });

  async function call(query: string, id: string, { key = randomUUID(), token = ADMIN_TOKEN, approval = false, denied = false }:
    { key?: string; token?: string; approval?: boolean; denied?: boolean } = {}) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: {
        "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key,
        ...(approval && { "x-archway-approval": "required" }),
      },
      body: JSON.stringify({ query, variables: { id } }),
    });
    const body = await response.json() as Json;
    if (denied) {
      assert.equal(body.errors[0].extensions.code, "ACCESS_DENIED");
      return;
    }
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }
  const remind = `mutation($id:ID!) {
    result:paymentReminderSend(paymentScheduleId:$id) { success userErrors { code field message } }
  }`;
  const create = `mutation($id:ID!) {
    result:paymentTermsCreate(referenceId:$id,paymentTermsAttributes:{
      paymentTermsTemplateId:"gid://shopify/PaymentTermsTemplate/7", paymentSchedules:[{dueAt:"2024-05-07T00:00:00Z"}]
    }) { paymentTerms { id paymentSchedules(first:1) { nodes { id } } } userErrors { message } }
  }`;
  const success = { success: true, userErrors: [] };
  const failure = "PAYMENT_REMINDER_SEND_UNSUCCESSFUL";
  const topic = "orders/payment_reminder";
  async function invoice(email: string) {
    const draft = (await w.ok("POST", "/draft-orders", {
      email, lines: [{ title: "Goods", quantity: 1, priceMinor: 1950 }],
    }, 201)).draftOrder;
    const { order } = await w.ok("POST", `/draft-orders/${draft.id}/complete`, {
      expectedVersion: draft.version, paymentPending: true,
    }, 201);
    const terms = await call(create, "gid://shopify/Order/" + order.id);
    assert.deepEqual(terms.userErrors, []);
    return { order, termsId: terms.paymentTerms.id as string, scheduleId: terms.paymentTerms.paymentSchedules.nodes[0].id as string };
  }
  const drain = async () => {
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
  };

  test("edited overdue invoice sends one current amount, replays after settlement and rejects new attempts", async () => {
    const email = "edited@example.test";
    const { order, scheduleId } = await invoice(email);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "owner", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] }, 201);
    const key = randomUUID();
    assert.deepEqual(await call(remind, scheduleId, { key }), success);
    await drain();
    const sent = w.mailbox.sent.filter(m => m.to === email && /Overdue payment/.test(m.subject));
    assert.equal(sent.length, 1);
    assert.match(sent[0].html, /29\.50/);
    assert.match(sent[0].html, /2024-05-07/);
    await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    assert.deepEqual(await call(remind, scheduleId, { key }), success);
    const rejected = await call(remind, scheduleId);
    assert.equal(rejected.success, null);
    assert.equal(rejected.userErrors[0].code, failure);
    assert.equal(rejected.userErrors[0].field, null);
    assert.equal(rejected.userErrors[0].message, "Payment schedule is already completed");
    const other = await invoice("second@example.test");
    assert.equal((await call(remind, other.scheduleId, { key })).userErrors[0].code, failure);
    assert.equal((await w.events(topic)).length, 1);
  });

  test("distinct keys contend for one reminder per order in a rolling 24-hour window", async () => {
    const email = "once@example.test";
    const { order, scheduleId, termsId } = await invoice(email);
    const keys = [randomUUID(), randomUUID()];
    const outcomes = await Promise.all(keys.map(key => call(remind, scheduleId, { key })));
    const sent = outcomes.findIndex(result => result.success);
    assert.ok(sent >= 0);
    const duplicate = outcomes[1 - sent];
    assert.equal(duplicate.success, null);
    assert.equal(duplicate.userErrors[0].field, null);
    assert.equal(duplicate.userErrors[0].code, failure);
    assert.match(duplicate.userErrors[0].message, /24/);
    assert.deepEqual(await call(remind, scheduleId, { key: keys[sent] }), success);
    await drain();
    assert.equal(w.mailbox.sent.filter(m => m.to === email && /Overdue payment/.test(m.subject)).length, 1);

    await call(`mutation($id:ID!) { result:paymentTermsDelete(input:{paymentTermsId:$id}) { deletedId } }`, termsId);
    const replacement = await call(create, "gid://shopify/Order/" + order.id);
    const next = replacement.paymentTerms.paymentSchedules.nodes[0].id;
    assert.notEqual(next, scheduleId);
    assert.equal((await call(remind, next)).userErrors[0].code, failure);
    const old = [w.shop.orgId, topic, scheduleId.split("/").at(-1)];
    await w.t.pool.query(`update base.cm__outbox set created_at=now()-interval '25 hours'
      where org_id=$1 and topic=$2 and payload->>'payment_schedule_id'=$3`, old);
    assert.equal((await call(remind, next)).userErrors[0].code, failure);
    await w.t.pool.query(`update base.cm__outbox set delivered_at=now()-interval '24 hours'
      where org_id=$1 and topic=$2 and payload->>'payment_schedule_id'=$3`, old);
    assert.deepEqual(await call(remind, next), success);
  });

  test("only a live final attempt blocks a fresh reminder after failed delivery", async () => {
    const { scheduleId } = await invoice("retry@example.test");
    assert.deepEqual(await call(remind, scheduleId), success);
    await drain();
    const args = [w.shop.orgId, topic, scheduleId.split("/").at(-1), MAX_ATTEMPTS];
    const update = `update base.cm__outbox set attempts=$4, delivered_at=null, created_at=now()-interval '25 hours',
      last_error='delivery failed', next_attempt_at=now()+$5::interval
      where org_id=$1 and topic=$2 and payload->>'payment_schedule_id'=$3`;
    assert.equal((await w.t.pool.query(update, [...args, "1 minute"])).rowCount, 1);
    assert.equal((await call(remind, scheduleId)).userErrors[0].code, failure);
    await w.t.pool.query(`update base.cm__outbox set created_at=now()-interval '7 days 10 seconds', next_attempt_at=now()+interval '40 seconds'
      where org_id=$1 and topic=$2 and payload->>'payment_schedule_id'=$3`, args.slice(0, 3));
    assert.equal((await call(remind, scheduleId)).userErrors[0].code, failure);
    await w.t.pool.query(update, [...args, "-1 minute"]);
    assert.deepEqual(await call(remind, scheduleId), success);
  });

  test("backoff cannot extend a failed reminder past its last eligible delivery", async t => {
    const { order, scheduleId } = await invoice("backoff@example.test");
    await drain();
    const orgId = w.shop.orgId;
    const id = scheduleId.split("/").at(-1)!;
    const [row] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    await withTx(w.db, tx => queueNotice(tx, orgId, topic, {
      id: String(row.legacyId), order_id: String(row.legacyId), payment_schedule_id: id,
    }), { orgId });
    // Deliver one minute before expiry. The next attempt would fall outside the seven-day window.
    const queued = await w.t.pool.query(`update base.cm__outbox set attempts=7,
      created_at=now()-interval '7 days 1 minute', next_attempt_at=now()-interval '3 minutes'
      where org_id=$1 and topic=$2 and payload->>'payment_schedule_id'=$3`, [orgId, topic, id]);
    assert.equal(queued.rowCount, 1);
    w.mailbox.failNext = true;
    const result = await deliverEmails(w.db, w.email, { now: new Date(Date.now() - 120_000) });
    assert.equal(result.failed, 1);
    assert.equal(w.mailbox.failNext, false);
    // A slow worker still sees the old row as eligible locally. The database deadline has passed.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 120_000 });
    try {
      assert.equal((await deliverEmails(w.db, w.email)).claimed, 0);
    } finally {
      t.mock.timers.reset();
    }
    assert.deepEqual(await call(remind, scheduleId), success);
  });

  test("wrong ID types, another tenant, read-only tokens and stale approvals cannot enqueue a reminder", async () => {
    const { order, termsId, scheduleId } = await invoice("guarded@example.test");
    const orgId = w.shop.orgId;
    const count = (await w.events(topic)).length;
    const other = await orderWorld("other-schedule", { shared: w.t });
    const otherKey = await createKey(w.db, { orgId: other.shop.orgId, kind: "person", role: "owner", display: "Other" });
    assert.equal((await call(remind, termsId)).userErrors[0].code, failure);
    assert.equal((await call(remind, scheduleId, { token: otherKey.key })).userErrors[0].code, failure);
    await other.done();
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const appFor = (scope: string) => withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title: scope, kind: "custom", scopes: [scope] }, "test");
      const grant = await installApp(tx, orgId, app.id, [scope], { display: "Owner", keyId: owner.id }, { merge: false });
      return { appId: app.id, token: grant.token!.token };
    });
    await call(remind, scheduleId, { token: (await appFor("read_orders")).token, denied: true });
    const { appId, token } = await appFor("write_orders");
    for (const scenario of ["orderEdited", "approved", "grantNarrowed"]) {
      const key = randomUUID();
      const res = await call(remind, scheduleId, { token, key, approval: true });
      assert.equal(res.success, false);
      assert.equal(res.userErrors[0].code, "PENDING_APPROVAL");
      const [pending] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [orgId, key])).rows;
      if (scenario === "orderEdited") {
        await w.ok("POST", `/orders/${order.number}/edits`, { by: "owner", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] }, 201);
      } else if (scenario === "grantNarrowed") {
        await w.t.pool.query("update base.cm__app_installations set granted_scopes=array['read_orders'] where org_id=$1 and app_id=$2", [orgId, appId]);
      }
      const decision = await w.admin("POST", `/approvals/${pending.id}/approve`, {});
      assert.equal(decision.json.approval.status, scenario === "approved" ? "executed" : "failed");
      if (scenario === "approved") {
        assert.deepEqual(await call(remind, scheduleId, { token, key, approval: true }), success);
        assert.equal((await w.events(topic)).length, count + 1);
      }
    }
    assert.equal((await w.events(topic)).length, count + 1);
  });

  test("a delayed notice never asks for payment against replacement terms", async () => {
    const email = "changed@example.test";
    const { order, termsId, scheduleId } = await invoice(email);
    await call(`mutation($id:ID!) { result:paymentTermsDelete(input:{paymentTermsId:$id}) { deletedId } }`, termsId);
    const replacement = await call(create, "gid://shopify/Order/" + order.id);
    assert.deepEqual(replacement.userErrors, []);
    await drain();
    const [row] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    await withTx(w.db, tx => queueNotice(tx, w.shop.orgId, topic, {
      id: String(row.legacyId), order_id: String(row.legacyId), payment_schedule_id: scheduleId.split("/").at(-1),
    }), { orgId: w.shop.orgId });
    assert.equal((await deliverEmails(w.db, w.email)).skipped, 1);
    assert.equal(w.mailbox.sent.some(m => m.to === email && /Overdue payment/.test(m.subject)), false);
  });

  test("a deferred order uses only its remaining balance and suppresses reminders during collection", async () => {
    const email = "deposit@example.test";
    const orgId = w.shop.orgId;
    await registerBillingRoute(w.db, orgId);
    const [product] = await w.db.select().from(products).where(eq(products.orgId, orgId));
    const { plans } = await w.ok("POST", "/selling-plan-groups", {
      name: "Deposit", options: ["Release"], productIds: [product.id],
      plans: [{
        name: "Reservation", category: "PRE_ORDER", options: ["April"],
        billing: { checkoutCharge: { type: "PERCENTAGE", value: 5000 }, remainingBalanceChargeTrigger: "EXACT_TIME", remainingBalanceChargeExactTime: "2099-04-07T00:00:00Z" },
        delivery: { fulfillmentTrigger: "ASAP" },
      }],
    }, 201);
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: plans[0].gid }], email);
    const started = await withOrg(orgId, () => w.app.request(`/checkout/${cart.token}?key=${cart.key}`));
    assert.ok(started.status === 200 || started.status === 303);
    const [checkout] = await w.db.select().from(checkouts).where(eq(checkouts.cartId, cart.id));
    const paymentIntent = "pi_test_deposit";
    w.stripe.savedPaymentMethods.set(paymentIntent, { customer: "cus_test", payment_method: "pm_test" });
    const event = stripeEvent("checkout.session.completed", {
      ...sessionObject({ checkoutId: checkout.id, orgId, sessionId: checkout.stripeSessionId!, amountTotal: 1000, paymentIntent, shipping: { amount: 500 }, email }),
      customer: "cus_test",
    });
    assert.equal((await deliver(w.app, orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(eq(orders.checkoutId, checkout.id));
    assert.equal(order.financialStatus, "partially_paid");
    const collect = () => withOrg(orgId, () => w.ok("POST", `/orders/${order.id}/collect-balance`, {}));
    w.stripe.failPaymentIntent = true;
    const { paymentUrl, schedule } = await collect();
    w.stripe.failPaymentIntent = false;
    assert.ok(paymentUrl);
    const scheduleId = "gid://shopify/PaymentSchedule/" + schedule.id;
    assert.deepEqual(await call(remind, scheduleId), success);
    await drain();
    const sent = w.mailbox.sent.find(m => m.to === email && /Payment reminder/.test(m.subject));
    assert.ok(sent);
    assert.match(sent.html, /5\.00/);
    assert.match(sent.html, /2099-04-07/);
    assert.ok(sent.html.includes(paymentUrl));
    const [stored] = await w.db.select().from(orderPaymentSchedules).where(eq(orderPaymentSchedules.id, schedule.id));
    const link = w.stripe.sessions.get(stored.paymentSessionId!)!;
    const expiresAt = new Date(link.params.expires_at! * 1000);
    assert.deepEqual(stored.paymentSessionExpiresAt, expiresAt);
    const queueDelayed = async (now?: Date) => {
      await settleBackgroundEmails();
      await withTx(w.db, tx => queueNotice(tx, orgId, topic, {
        id: String(order.legacyId), order_id: String(order.legacyId), payment_schedule_id: schedule.id,
      }), { orgId });
      const before = w.mailbox.sent.length;
      await deliverEmails(w.db, w.email, { now });
      return w.mailbox.sent.slice(before).find(m => m.to === email && /Payment reminder/.test(m.subject));
    };
    const delayed = await queueDelayed(expiresAt);
    assert.ok(delayed);
    assert.ok(!delayed.html.includes(paymentUrl));
    assert.match(delayed.html, /\/orders\/status\//);
    await w.db.update(orderPaymentSchedules).set({ paymentSessionExpiresAt: null }).where(eq(orderPaymentSchedules.id, schedule.id));
    const unknown = await queueDelayed();
    assert.ok(unknown && !unknown.html.includes(paymentUrl));
    assert.match(unknown.html, /\/orders\/status\//);
    await w.db.update(orderPaymentSchedules).set({ paymentSessionExpiresAt: expiresAt }).where(eq(orderPaymentSchedules.id, schedule.id));
    const expired = () => stripeEvent("checkout.session.expired", {
      id: stored.paymentSessionId!, client_reference_id: null, metadata: link.params.metadata,
    });
    assert.equal((await deliver(w.app, orgId, expired())).status, 200);
    const [retired] = await w.db.select().from(orderPaymentSchedules).where(eq(orderPaymentSchedules.id, schedule.id));
    assert.equal(retired.paymentUrl, null);
    assert.equal(retired.status, "pending");
    const afterExpiry = await queueDelayed();
    assert.ok(afterExpiry && !afterExpiry.html.includes(paymentUrl));
    assert.match(afterExpiry.html, /\/orders\/status\//);

    await w.db.update(orderPaymentSchedules).set({ dueAt: null }).where(eq(orderPaymentSchedules.id, schedule.id));
    assert.equal(await queueDelayed(), undefined);
    const undated = await call(remind, scheduleId);
    assert.equal(undated.userErrors[0].code, failure);
    assert.match(undated.userErrors[0].message, /due date/);
    await w.db.update(orderPaymentSchedules).set({ dueAt: stored.dueAt }).where(eq(orderPaymentSchedules.id, schedule.id));
    w.stripe.failPaymentIntent = true;
    const replacement = await collect();
    w.stripe.failPaymentIntent = false;
    assert.notEqual(replacement.paymentUrl, paymentUrl);
    assert.equal((await deliver(w.app, orgId, expired())).status, 200);
    assert.ok((await queueDelayed())?.html.includes(replacement.paymentUrl));
    const [second] = await w.db.select().from(orderPaymentSchedules).where(eq(orderPaymentSchedules.id, schedule.id));
    const pending = {
      id: second.paymentSessionId!, client_reference_id: null, metadata: link.params.metadata,
      payment_status: "unpaid", payment_intent: "pi_async_buyer",
    };
    assert.equal((await deliver(w.app, orgId, stripeEvent("checkout.session.completed", pending))).status, 200);
    assert.equal(await queueDelayed(), undefined);
    assert.equal((await collect()).outcome, "processing");
    assert.equal((await deliver(w.app, orgId, stripeEvent("checkout.session.async_payment_failed", pending))).status, 200);
    const [failed] = await w.db.select().from(orderPaymentSchedules).where(eq(orderPaymentSchedules.id, schedule.id));
    assert.equal(failed.paymentSessionId, null);
    assert.ok((await queueDelayed())?.html.includes("/orders/status/"));
    w.stripe.paymentIntentStatus = "processing";
    assert.equal((await collect()).outcome, "processing");
    assert.equal((await call(remind, scheduleId)).userErrors[0].code, failure);
    assert.deepEqual(await w.violations(), []);
  });
});
