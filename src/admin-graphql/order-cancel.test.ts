import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { setup } from "../checkout/manual-capture-test-support.ts";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { seedKey } from "../governance/test-support.ts";
import { adminGraphqlRoutes } from "./routes.ts";
import { createApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const cancel = `mutation($id: ID!, $restock: Boolean!, $notify: Boolean, $note: String, $refund: OrderCancelRefundMethodInput) {
  result: orderCancel(orderId: $id, reason: STAFF, restock: $restock,
    staffNote: $note, notifyCustomer: $notify, refundMethod: $refund) {
      job { id done }
      jobResult { id status done errors { code } order { id cancelReason cancelledAt note } }
      orderCancelUserErrors { code field message }
  }
}`;

describe("Admin order cancellation", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("admincancel", { stockA: 22 }); });
  after(async () => { await w.done(); });

  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key: string = randomUUID(), approval = false) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: {
        "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key,
        ...(approval && { "x-archway-approval": "required" }),
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }

  test("cancellation releases stock once, stores a staff-only comment and returns durable results", async () => {
    const { A } = w.shop;
    const order = await w.place([{ variant: A, quantity: 2 }], { email: "quiet@example.test" });
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
    const sent = w.mailbox.sent.length;
    const stock = await w.level(A.id);
    const key = randomUUID();
    const args = { id: "gid://shopify/Order/" + order.legacyId, restock: true, note: "internal only" };
    const result = await call(cancel, args, ADMIN_TOKEN, key);
    assert.deepEqual(result.orderCancelUserErrors, []);
    assert.equal(result.job.done, true);
    const { jobResult } = result;
    assert.equal(jobResult.status, "SUCCEEDED");
    assert.equal(jobResult.order.cancelReason, "STAFF");
    assert.equal(jobResult.order.note, order.note);
    assert.ok(jobResult.order.cancelledAt);
    assert.deepEqual(await call(cancel, args, ADMIN_TOKEN, key), result);
    assert.equal((await call(cancel, { ...args, restock: false }, ADMIN_TOKEN, key)).job, null);
    const job = await call("query($id:ID!){result:job(id:$id){id done}}", result.job);
    assert.deepEqual(job, result.job);
    const node = await call(`query($id:ID!){result:node(id:$id){...on OrderCancelJobResult{status order{id}}}}`, jobResult);
    assert.deepEqual(node, { status: "SUCCEEDED", order: { id: jobResult.order.id } });
    const comments = await w.t.pool.query("select message from base.cm__order_comments where org_id=$1 and order_id=$2", [order.orgId, order.id]);
    assert.deepEqual(comments.rows, [{ message: args.note }]);
    assert.deepEqual(await w.level(A.id), { ...stock, committed: stock.committed - 2 });
    assert.equal((await w.events("orders/cancelled")).length, 1);
    const [event] = await w.rendered("orders/cancelled");
    assert.equal(event.body.cancel_reason, "staff");
    assert.ok(!JSON.stringify(event).includes(args.note));
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
    assert.equal(w.mailbox.sent.length, sent);
    assert.equal(w.stripe.refundCalls.length, 0);
  });

  test("a refused refund request leaves the order intact and explicit notice accompanies a write-off", async () => {
    const { A } = w.shop;
    const order = await w.place([{ variant: A, quantity: 1 }], { email: "notice@example.test" });
    const args = { id: "gid://shopify/Order/" + order.id, restock: false, notify: true };
    const stock = await w.level(A.id);
    for (const extra of [{ refund: { originalPaymentMethodsRefund: true } }, { refund: { storeCreditRefund: {} } }, { note: "x".repeat(256) }]) {
      const denied = await call(cancel, { ...args, ...extra });
      assert.equal(denied.jobResult, null);
      assert.equal(denied.orderCancelUserErrors[0].code, "INVALID");
    }
    assert.deepEqual(await w.level(A.id), stock);
    assert.equal((await call(cancel, { ...args, id: "gid://shopify/Order/" + randomUUID() })).orderCancelUserErrors[0].code, "NOT_FOUND");
    assert.deepEqual((await call(cancel, args)).orderCancelUserErrors, []);
    assert.deepEqual(await w.level(A.id), { ...stock, on_hand: stock.on_hand - 1, committed: stock.committed - 1 });
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
    assert.equal(w.mailbox.sent.filter(m => m.to === "notice@example.test" && /cancel/i.test(m.subject)).length, 1);
    assert.equal(w.stripe.refundCalls.length, 0);
  });

  for (const scenario of ["callback first", "lost response", "lost response then confirmed", "callback during reconciliation"]) {
    test(`authorization settlement keeps the original cancellation after ${scenario}`, async t => {
      const { app, db, pool, shop, orgId, stripe, deps } = await setup(t);
      await seedKey(db, orgId, ADMIN_TOKEN);
      const runtime = runtimeFor(db, standaloneGovernance(db), { stripe, checkout: deps });
      const admin = adminGraphqlRoutes(db, { runtime });
      const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: 2500, paymentStatus: "unpaid" });
      stripe.authorize(session);
      const intent = await stripe.retrievePaymentIntent(session.payment_intent!);
      const created = stripeEvent("payment_intent.amount_capturable_updated", intent);
      assert.equal((await deliver(app, orgId, created)).status, 200);
      const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
      assert.equal(order.financialStatus, "authorized");
      const payload = { ...intent, status: "canceled", amount_capturable: 0 };
      const event = stripeEvent("payment_intent.canceled", payload);
      stripe.cancelPaymentIntent = async id => {
        assert.equal(id, intent.id);
        stripe.canceledIntents.push(id);
        if (scenario !== "callback first") throw new Error("response lost");
        assert.equal((await deliver(app, orgId, event)).status, 200);
        return payload;
      };
      const send = async (key: string, restock: boolean) => {
        const response = await admin.request("/admin/api/2026-10/graphql.json", {
          method: "POST", headers: {
            "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, "idempotency-key": key,
          },
          body: JSON.stringify({ query: cancel, variables: {
            id: "gid://shopify/Order/" + order.id, restock, notify: restock, note: restock ? "different request" : "hold for review",
          } }),
        });
        const result = await response.json() as Json;
        assert.equal(result.errors, undefined);
        return result.data.result;
      };
      const key = randomUUID();
      const first = await send(key, false);
      if (scenario === "callback first") {
        assert.deepEqual(first.orderCancelUserErrors, []);
      } else {
        assert.equal(first.job, null);
        if (scenario === "lost response then confirmed") stripe.status = "canceled";
        const conflict = await send(randomUUID(), true);
        assert.equal(conflict.job, null);
        assert.equal(conflict.orderCancelUserErrors.length, 1);
        if (scenario === "callback during reconciliation") {
          stripe.retrievePaymentIntent = async id => {
            assert.equal(id, intent.id);
            assert.equal((await deliver(app, orgId, event)).status, 200);
            return intent;
          };
        } else {
          assert.equal((await deliver(app, orgId, event)).status, 200);
        }
        const replay = await send(key, false);
        assert.deepEqual(replay.orderCancelUserErrors, []);
        assert.equal(replay.job.done, true);
        assert.deepEqual(await send(key, false), replay);
      }
      assert.deepEqual(stripe.canceledIntents, [intent.id]);
      assert.equal((await deliver(app, orgId, event)).status, 200);
      const [settled] = await db.select().from(orders).where(eq(orders.orgId, orgId));
      assert.equal(settled.financialStatus, "voided");
      assert.equal(settled.cancelReason, "staff");
      assert.equal(settled.cancelRestock, false);
      const messages = await pool.query("select message from base.cm__order_comments where org_id=$1 and order_id=$2", [orgId, order.id]);
      assert.deepEqual(messages.rows, [{ message: "hold for review" }]);
      const events = await pool.query("select payload from base.cm__outbox where org_id=$1 and topic='orders/cancelled'", [orgId]);
      assert.equal(events.rows.length, 1);
      assert.equal(events.rows[0].payload.notify_customer, false);
    });
  }

  test("approval rechecks the order version and installation grant before touching stock", async () => {
    const { orgId, A } = w.shop;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const { appId, token } = await withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title: "Cancellation", kind: "custom", scopes: ["write_orders"] }, "test");
      const grant = await installApp(tx, orgId, app.id, ["write_orders"], { display: "Owner", keyId: owner.id }, { merge: false });
      return { appId: app.id, token: grant.token!.token };
    });
    const order = await w.place([{ variant: A, quantity: 1 }]);
    const args = { id: "gid://shopify/Order/" + order.id, restock: true };
    const stock = await w.level(A.id);
    for (const scenario of ["edit", "revoke"]) {
      const key = randomUUID();
      const pending = await call(cancel, args, token, key, true);
      assert.equal(pending.orderCancelUserErrors[0]?.code, "PENDING_APPROVAL");
      const [request] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [orgId, key])).rows;
      if (scenario === "edit") {
        await w.ok("PATCH", `/orders/${order.number}`, { note: "Do not cancel" });
      } else {
        await w.t.pool.query("update base.cm__app_installations set granted_scopes=array['read_orders'] where org_id=$1 and app_id=$2", [orgId, appId]);
      }
      const decision = await w.admin("POST", `/approvals/${request.id}/approve`, {});
      assert.equal(decision.json.approval.status, "failed");
      assert.deepEqual(await w.level(A.id), stock);
    }
  });
});
