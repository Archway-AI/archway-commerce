// BASE0 unit 5: retry safety of the money actions that call a provider (Stripe). Test mode fakes only.
//
// The audit (see the lane report) found that a Stripe call that could not be confirmed (a timeout) was a final failure for a payment link and for a draft
// order's completion: the request ended `failed` while Stripe may hold the session, and asking again under a new key made a second live link. A retry that
// reused the same key would also have been refused by Stripe, because the order id and the expiry in the parameters changed on every run.
//
// What is fixed and proven here, through the real governed routes:
//   * a Stripe call that is not a plain refusal leaves the request `outcome_unknown`; the same Idempotency-Key runs it again
//   * the run after an unknown outcome looks for the session the earlier try made (by the governance request id in its metadata) before it asks Stripe
//   * the draft order's id is the request's, so the retry's parameters match the first try's
//   * an order edit's commit that cannot confirm its payment link looks the session up before it says "no link"
// Stripe's own idempotency rule (same key, same parameters, same object; same key, other parameters, an error) is in the fake.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { ACTIONS, actionDef } from "./actions.ts";
import type { ActionName } from "./actions.ts";
import { giftCards, govRequests, orderEdits, orders } from "../db/schema.ts";
import { createKey } from "./keys.ts";
import { ADMIN_TOKEN, orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";

describe("payment links and draft orders survive a Stripe call whose outcome is not known", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("b0money", { stockA: 50 }); });
  after(async () => { await w.done(); });

  const post = async (path: string, body: unknown, key: string): Promise<{ status: number; json: Json }> => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Json };
  };
  const request = async (key: string) => (await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.idempotencyKey, key))))[0];
  const openSessions = () => [...w.stripe.sessions.values()].filter((s) => s.status === "open");

  /** An order with an edit that leaves 2000 owed and no link yet. */
  const owingEdit = async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const started = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201);
    const id = started.calculatedOrder.id as string;
    await w.ok("POST", `/edit-sessions/${id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    return { order, sessionId: id };
  };
  const editRow = async (id: string) => (await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, id))))[0];

  describe("cm.order_edit.send_payment_link", () => {
    const setup = async () => {
      const { sessionId } = await owingEdit();
      const done = await w.ok("POST", `/edit-sessions/${sessionId}/commit`, { collectBalance: "later" }, 201);
      w.stripe.sessions.clear();
      w.stripe.sessionCalls.length = 0;
      return done.orderEdit.id as string;
    };

    test("a timeout after Stripe made the session leaves the request unknown; the same key finds that session and makes no second", async () => {
      const editId = await setup();
      const key = `link-${randomUUID()}`;
      w.stripe.sessionFault = "timeout_after";
      const first = await post(`/order-edits/${editId}/payment-link`, {}, key);
      assert.equal(first.status, 502, JSON.stringify(first.json));
      assert.match(JSON.stringify(first.json), /Idempotency-Key/);
      assert.equal((await request(key)).status, "outcome_unknown", "not failed: the session exists at Stripe");
      assert.equal((await editRow(editId)).paymentUrl, null);
      assert.equal(openSessions().length, 1);

      const second = await post(`/order-edits/${editId}/payment-link`, {}, key);
      assert.equal(second.status, 201, JSON.stringify(second.json));
      assert.equal(openSessions().length, 1, "one live link in all");
      assert.equal(w.stripe.sessionCalls.length, 1, "the retry looked first and did not ask Stripe to make another");
      assert.equal(second.json.paymentUrl, (await editRow(editId)).paymentUrl);
      assert.equal(second.json.paymentUrl, `https://checkout.stripe.test/c/pay/${openSessions().length ? [...w.stripe.sessions.keys()][0] : ""}`);
      assert.equal((await request(key)).status, "executed");
    });

    test("a timeout before Stripe made anything leaves it unknown too; the same key makes the one session", async () => {
      const editId = await setup();
      const key = `link-${randomUUID()}`;
      w.stripe.sessionFault = "timeout_before";
      assert.equal((await post(`/order-edits/${editId}/payment-link`, {}, key)).status, 502);
      assert.equal((await request(key)).status, "outcome_unknown");
      assert.equal(openSessions().length, 0);
      const second = await post(`/order-edits/${editId}/payment-link`, {}, key);
      assert.equal(second.status, 201, JSON.stringify(second.json));
      assert.equal(openSessions().length, 1);
      assert.deepEqual(w.stripe.sessionCalls.length, 2);
      assert.equal(new Set(w.stripe.sessionCalls).size, 1, "both tries carry the request's own key");
    });

    test("a retry whose lookup finds nothing, a few seconds later, still gets Stripe's one session: the parameters did not change with the clock", async () => {
      const editId = await setup();
      const key = `link-${randomUUID()}`;
      w.stripe.sessionFault = "timeout_after";
      assert.equal((await post(`/order-edits/${editId}/payment-link`, {}, key)).status, 502);
      w.stripe.blindListSessions = true;
      await new Promise((r) => setTimeout(r, 1100));
      const second = await post(`/order-edits/${editId}/payment-link`, {}, key);
      w.stripe.blindListSessions = false;
      assert.equal(second.status, 201, JSON.stringify(second.json));
      assert.equal(openSessions().length, 1);
      assert.equal((await request(key)).status, "executed");
    });

    test("Stripe refusing outright is final: failed, no session, and the same key does not try again", async () => {
      const editId = await setup();
      const key = `link-${randomUUID()}`;
      w.stripe.sessionFault = "rejected";
      assert.equal((await post(`/order-edits/${editId}/payment-link`, {}, key)).status, 502);
      assert.equal((await request(key)).status, "failed");
      assert.equal(openSessions().length, 0);
      assert.equal((await post(`/order-edits/${editId}/payment-link`, {}, key)).status, 409);
      assert.equal(w.stripe.sessionCalls.length, 1);
    });

    test("a lookup Stripe cannot answer keeps the request unknown rather than making a second link", async () => {
      const editId = await setup();
      const key = `link-${randomUUID()}`;
      w.stripe.sessionFault = "timeout_after";
      assert.equal((await post(`/order-edits/${editId}/payment-link`, {}, key)).status, 502);
      w.stripe.failListSessions = true;
      const second = await post(`/order-edits/${editId}/payment-link`, {}, key);
      w.stripe.failListSessions = false;
      assert.equal(second.status, 502);
      assert.equal((await request(key)).status, "outcome_unknown");
      assert.equal(openSessions().length, 1);
      assert.equal(w.stripe.sessionCalls.length, 1, "nothing was created while it could not be looked up");
    });
  });

  describe("cm.order_edit.commit with a payment link", () => {
    test("a link that Stripe made but could not confirm is found and kept, not left live and unrecorded", async () => {
      const { sessionId } = await owingEdit();
      w.stripe.sessions.clear();
      w.stripe.sessionFault = "timeout_after";
      const key = `commit-${randomUUID()}`;
      const done = await post(`/edit-sessions/${sessionId}/commit`, { collectBalance: "payment_link" }, key);
      assert.equal(done.status, 201, JSON.stringify(done.json));
      const [id] = [...w.stripe.sessions.keys()];
      assert.equal(openSessions().length, 1);
      assert.equal(done.json.paymentUrl, `https://checkout.stripe.test/c/pay/${id}`, "the one live link is the edit's link");
      assert.equal((await editRow(done.json.orderEdit.id)).paymentSessionId, id);
      assert.equal(done.json.paymentLinkError, undefined);
    });

    test("when Stripe made nothing the commit stands, says so, and leaves no live link", async () => {
      const { sessionId } = await owingEdit();
      w.stripe.sessions.clear();
      w.stripe.sessionFault = "timeout_before";
      const done = await post(`/edit-sessions/${sessionId}/commit`, { collectBalance: "payment_link" }, `commit-${randomUUID()}`);
      assert.equal(done.status, 201, JSON.stringify(done.json));
      assert.equal(done.json.paymentUrl, null);
      assert.ok(done.json.paymentLinkError);
      assert.equal(openSessions().length, 0);
    });
  });

  describe("cm.draft_order.complete", () => {
    const draft = async (extra: Record<string, unknown> = {}) => (await w.ok("POST", "/draft-orders", { email: "Buyer@Example.com", lines: [{ variantId: w.shop.B.id, quantity: 2 }], ...extra }, 201)).draftOrder as Json;
    const completeKey = () => `complete-${randomUUID()}`;
    const reset = () => { w.stripe.sessions.clear(); w.stripe.sessionCalls.length = 0; };

    test("a timeout after Stripe made the session: the same key gets that session, one order, one live link, and the order id the session names", async () => {
      reset();
      const d = await draft({ discountMinor: 300 });
      const key = completeKey();
      w.stripe.sessionFault = "timeout_after";
      const first = await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key);
      assert.equal(first.status, 502, JSON.stringify(first.json));
      assert.equal((await request(key)).status, "outcome_unknown");
      assert.equal((await w.admin("GET", `/draft-orders/${d.id}`)).json.draftOrder.status, "open", "the draft is still open");
      const couponsBefore = w.stripe.coupons.length;

      const second = await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key);
      assert.equal(second.status, 201, JSON.stringify(second.json));
      assert.equal(openSessions().length, 1, "one live link in all");
      assert.equal(w.stripe.sessionCalls.length, 1);
      assert.equal(w.stripe.coupons.length, couponsBefore, "no second coupon");
      const [id, session] = [...w.stripe.sessions][0];
      assert.equal(second.json.order.id, (session.params.metadata as Record<string, string>).order_id, "the order is the one the session was made for");
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, id)));
      assert.equal(order.id, second.json.order.id);
      assert.equal((await request(key)).status, "executed");
    });

    test("a timeout before Stripe made anything: the same key makes the one session", async () => {
      reset();
      const d = await draft();
      const key = completeKey();
      w.stripe.sessionFault = "timeout_before";
      assert.equal((await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key)).status, 502);
      assert.equal((await request(key)).status, "outcome_unknown");
      const second = await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key);
      assert.equal(second.status, 201, JSON.stringify(second.json));
      assert.equal(openSessions().length, 1);
      assert.equal(new Set(w.stripe.sessionCalls).size, 1, "both tries carry the request's own key");
    });

    test("a retry whose lookup finds nothing, a few seconds later, still gets Stripe's one session and one coupon", async () => {
      reset();
      const d = await draft({ discountMinor: 300 });
      const key = completeKey();
      w.stripe.sessionFault = "timeout_after";
      assert.equal((await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key)).status, 502);
      const coupons = w.stripe.coupons.length;
      w.stripe.blindListSessions = true;
      await new Promise((r) => setTimeout(r, 1100));
      const second = await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key);
      w.stripe.blindListSessions = false;
      assert.equal(second.status, 201, JSON.stringify(second.json));
      assert.equal(openSessions().length, 1);
      assert.equal(w.stripe.coupons.length, coupons, "the coupon's own key returned the first coupon");
    });

    test("Stripe refusing outright is final and leaves the draft open", async () => {
      reset();
      const d = await draft();
      const key = completeKey();
      w.stripe.sessionFault = "rejected";
      assert.equal((await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key)).status, 502);
      assert.equal((await request(key)).status, "failed");
      assert.equal((await w.admin("GET", `/draft-orders/${d.id}`)).json.draftOrder.status, "open");
      assert.equal(openSessions().length, 0);
    });
  });

  // BASE0B (VBASE0 MED 4): a process that dies after it claimed a request, and after Stripe made the session, leaves the request `approved` with its claim set.
  // Such a request is run again only when its action is `resumable`; the executor then looks for the session before it asks Stripe for another.
  describe("a crash while the request holds its claim", () => {
    /** What a crash leaves: Stripe made the session (an earlier try, timed out), and the request reads as approved and claimed long ago. */
    const diedWhileClaimed = async (key: string) => {
      await w.t.pool.query(
        "update base.cm__gov_requests set status = 'approved', outcome = null, claimed_at = now() - interval '2 days' where org_id = $1 and idempotency_key = $2", [w.shop.orgId, key]);
      assert.equal((await request(key)).status, "approved");
    };

    test("cm.order_edit.send_payment_link: the same key takes the stale claim over, finds the session and makes no second", async () => {
      const { sessionId } = await owingEdit();
      const editId = (await w.ok("POST", `/edit-sessions/${sessionId}/commit`, { collectBalance: "later" }, 201)).orderEdit.id as string;
      w.stripe.sessions.clear();
      w.stripe.sessionCalls.length = 0;
      const key = `link-${randomUUID()}`;
      w.stripe.sessionFault = "timeout_after";
      assert.equal((await post(`/order-edits/${editId}/payment-link`, {}, key)).status, 502);
      await diedWhileClaimed(key);
      const again = await post(`/order-edits/${editId}/payment-link`, {}, key);
      assert.equal(again.status, 201, JSON.stringify(again.json));
      assert.equal(openSessions().length, 1, "one live link in all");
      assert.equal(w.stripe.sessionCalls.length, 1, "the retry looked first and did not ask Stripe to make another");
      assert.equal(again.json.paymentUrl, (await editRow(editId)).paymentUrl);
      assert.equal((await request(key)).status, "executed");
    });

    test("cm.draft_order.complete: the same key takes the stale claim over, finds the session, and the draft becomes one order", async () => {
      w.stripe.sessions.clear();
      w.stripe.sessionCalls.length = 0;
      const d = (await w.ok("POST", "/draft-orders", { email: "Buyer@Example.com", lines: [{ variantId: w.shop.B.id, quantity: 2 }], discountMinor: 300 }, 201)).draftOrder as Json;
      const key = `complete-${randomUUID()}`;
      w.stripe.sessionFault = "timeout_after";
      assert.equal((await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key)).status, 502);
      const coupons = w.stripe.coupons.length;
      await diedWhileClaimed(key);
      const again = await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key);
      assert.equal(again.status, 201, JSON.stringify(again.json));
      assert.equal(openSessions().length, 1, "one live link in all");
      assert.equal(w.stripe.sessionCalls.length, 1);
      assert.equal(w.stripe.coupons.length, coupons, "no second coupon");
      assert.equal((await w.admin("GET", `/draft-orders/${d.id}`)).json.draftOrder.status, "completed");
      assert.equal((await request(key)).status, "executed");
    });

    test("a claim that is not stale is left alone: a second caller is told the request is running", async () => {
      w.stripe.sessions.clear();
      const d = (await w.ok("POST", "/draft-orders", { email: "Buyer@Example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }] }, 201)).draftOrder as Json;
      const key = `complete-${randomUUID()}`;
      w.stripe.sessionFault = "timeout_after";
      assert.equal((await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key)).status, 502);
      await w.t.pool.query("update base.cm__gov_requests set status = 'approved', outcome = null, claimed_at = now() where org_id = $1 and idempotency_key = $2", [w.shop.orgId, key]);
      const again = await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key);
      assert.equal(again.status, 409, JSON.stringify(again.json));
      assert.equal(again.json.error, "in_progress");
    });
  });

  // BASE0B (VBASE0 MED 2): the clock of a payment link is the request's first run.
  describe("the life of a payment link counts from the request's first run", () => {
    const secondsFromNow = (expiresAt: unknown) => Number(expiresAt) - Date.now() / 1000;
    const draftFor = async () => (await w.ok("POST", "/draft-orders", { email: "Buyer@Example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }] }, 201)).draftOrder as Json;
    const longAgo = (key: string, hours: number) => w.t.pool.query(
      "update base.cm__gov_requests set created_at = created_at - make_interval(secs => $3), first_run_at = first_run_at - make_interval(secs => $3) where org_id = $1 and idempotency_key = $2",
      [w.shop.orgId, key, hours * 3600]);

    test("a request approved 30 hours after it was made gets a link that lives a day, not half an hour", async () => {
      w.stripe.sessions.clear();
      const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
      const agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
      const d = await draftFor();
      const asked = await w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, agent);
      assert.equal(asked.status, 202, JSON.stringify(asked.json));
      await w.t.pool.query("update base.cm__gov_requests set created_at = now() - interval '30 hours' where org_id = $1 and id = $2", [w.shop.orgId, asked.json.requestId]);
      const approved = await w.admin("POST", `/approvals/${asked.json.requestId}/approve`, {});
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.equal(openSessions().length, 1);
      const life = secondsFromNow(openSessions()[0].params.expires_at);
      assert.ok(life > 23 * 3600, `the link lives ${Math.round(life / 60)} minutes`);
    });

    test("a retry 23.8 hours after the first run, whose lookup finds the session, adopts it", async () => {
      w.stripe.sessions.clear();
      w.stripe.sessionCalls.length = 0;
      const d = await draftFor();
      const key = `complete-${randomUUID()}`;
      w.stripe.sessionFault = "timeout_after";
      assert.equal((await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key)).status, 502);
      await longAgo(key, 23.8);
      const again = await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key);
      assert.equal(again.status, 201, JSON.stringify(again.json));
      assert.equal(openSessions().length, 1, "one live link in all");
      assert.equal((await request(key)).status, "executed");
    });

    test("a retry 23.8 hours after the first run, whose lookup finds nothing and which Stripe's key refuses, ends failed with a way forward, never stuck unknown", async () => {
      for (const [label, post_] of [
        ["draft", async (key: string) => { const d = await draftFor(); w.stripe.sessionFault = "timeout_after"; await post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key); await longAgo(key, 23.8); w.stripe.blindListSessions = true; return post(`/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, key); }],
        ["link", async (key: string) => {
          const { sessionId } = await owingEdit();
          const editId = (await w.ok("POST", `/edit-sessions/${sessionId}/commit`, { collectBalance: "later" }, 201)).orderEdit.id as string;
          w.stripe.sessions.clear();
          w.stripe.sessionFault = "timeout_after"; await post(`/order-edits/${editId}/payment-link`, {}, key); await longAgo(key, 23.8); w.stripe.blindListSessions = true;
          return post(`/order-edits/${editId}/payment-link`, {}, key);
        }],
      ] as const) {
        w.stripe.sessions.clear();
        const key = `late-${label}-${randomUUID()}`;
        const again = await post_(key);
        w.stripe.blindListSessions = false;
        assert.equal(again.status, 409, `${label}: ${JSON.stringify(again.json)}`);
        assert.match(JSON.stringify(again.json), /new request/i, `${label}: says what to do`);
        assert.equal((await request(key)).status, "failed", `${label}: a definite end, not outcome_unknown`);
        assert.equal(openSessions().length, 1, `${label}: no second link was made`);
      }
    });
  });

  test("a gift card import that is sent twice is one gift card: the second is unchanged", async () => {
    const currency = (await w.t.pool.query("select currency from base.cm__shops where org_id = $1", [w.shop.orgId])).rows[0].currency as string;
    const body = { kind: "giftCard", ref: "b0-gift", sourceId: `gid://shopify/GiftCard/${Date.now()}`, data: { codeSha256: null, lastCharacters: "B0B0", initialValueMinor: 1000, balanceMinor: 400, currency, expiresOn: "2029-01-01", enabled: true, note: null } };
    const first = await post("/imports/gift-cards", body, `import-${randomUUID()}`);
    const second = await post("/imports/gift-cards", body, `import-${randomUUID()}`);
    assert.deepEqual([first.status, second.status], [200, 200], JSON.stringify([first.json, second.json]));
    assert.equal((first.json as Json).action ?? (first.json as Json).result?.action, "create");
    assert.equal((second.json as Json).action ?? (second.json as Json).result?.action, "unchanged");
    const cards = await w.t.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.lastCharacters, "B0B0")));
    assert.equal(cards.length, 1);
    assert.equal(cards[0].balanceMinor, 400n);
  });

  test("every action that moves money has been audited for retry safety: a new one fails here until it is, and the audit is checked, not just listed", () => {
    // How each can be run twice, and what stops a second effect. `resumable` is what the action says in actions.ts and must be what the audit says:
    // a request whose claim went stale is taken over only when it is. `proof` names a test file and a phrase in it, so a proof that was renamed or removed fails here.
    type Audit = { resumable: boolean; how: string; proof: { file: string; phrase: string } };
    const audited: Record<string, Audit> = {
      "cm.payment.refund": { resumable: true, how: "Stripe: stable key (the leg id), lookup by metadata before a retry, outcome unknown on a timeout (refund.ts).", proof: { file: "src/governance/http.test.ts", phrase: "cm.payment.refund" } },
      "cm.payment.reconciliation_resolve": { resumable: true, how: "Provider operations and audit snapshots are keyed by operationKey/requestId, reversal writes use deterministic recon_* keys, and terminal operations reject re-execution with 409.", proof: { file: "src/payments/reconciliation-api.test.ts", phrase: "replays idempotently" } },
      "cm.orders.capture": { resumable: true, how: "The order lock reserves one provider operation. A retry reconciles the outstanding operation before dispatch.", proof: { file: "src/orders/manual-capture-admin.test.ts", phrase: "replays one payment operation, audit request and event" } },
      "cm.orders.void": { resumable: true, how: "Cancellation and void share the same authorization release and outstanding operation.", proof: { file: "src/orders/manual-capture-admin.test.ts", phrase: "replays one payment operation, audit request and event" } },
      "cm.order.collect_balance": { resumable: true, how: "Stripe: key = bal:<org>:<schedule>:<attempt>, and the attempt moves only when one fails, so a resumed run asks the same question; a paid schedule books nothing.", proof: { file: "src/subscriptions/preorder-deposits.test.ts", phrase: "the same Idempotency-Key replays it and charges once" } },
      "cm.order.mark_as_paid": { resumable: true, how: "no provider: the payment row is keyed by the request id, so a resumed run returns the recorded payment.", proof: { file: "src/orders/manual-payment.test.ts", phrase: "an idempotent retry returns the same receipt after payment" } },
      "cm.order_edit.send_payment_link": { resumable: true, how: "Stripe: key = request id, lookup by metadata before a retry, outcome unknown on a timeout.", proof: { file: "src/governance/money-retry.test.ts", phrase: "cm.order_edit.send_payment_link: the same key takes the stale claim over" } },
      "cm.order_edit.commit": { resumable: false, how: "no retry path (never unknown); its optional payment link: key = request id, looked up after a timeout, then adopted or reported.", proof: { file: "src/governance/money-retry.test.ts", phrase: "a link that Stripe made but could not confirm is found and kept" } },
      "cm.order_edit.mark_paid": { resumable: false, how: "no provider call that can be unknown; a second run owes nothing and is refused.", proof: { file: "src/orders/edit-session.test.ts", phrase: "mark as paid records who took the money" } },
      "cm.draft_order.complete": { resumable: true, how: "Stripe: key = request id (and `${id}:coupon`), order id = request id, lookup before a retry, outcome unknown on a timeout.", proof: { file: "src/governance/money-retry.test.ts", phrase: "cm.draft_order.complete: the same key takes the stale claim over" } },
      "cm.gift_card.issue": { resumable: false, how: "no provider: one issue ledger line per request id, and the stored result is replayed.", proof: { file: "src/giftcards/cart.test.ts", phrase: "a report that died after the commit is re-run and returns the stored result" } },
      "cm.return.settle_exchange": { resumable: true, how: "Stripe: keys made from the request id; a pending settlement row is written under the return lock before the call, a timeout leaves it pending, and the same request finishes that row with the same keys.", proof: { file: "src/returns/exchanges.test.ts", phrase: "a card call that times out is retried with the same key and never falls through to a payment link" } },
      // CUS: store credit rows carry the request id; a second run of the request finds them (under the customer's row lock) and answers with them.
      "cm.customer.store_credit_credit": { resumable: false, how: "no provider: the ledger rows are keyed by the request id, so a second run finds them and writes nothing.", proof: { file: "src/customer/admin-credit.test.ts", phrase: "the same Idempotency-Key answers as the first call and writes one row" } },
      "cm.customer.store_credit_debit": { resumable: false, how: "no provider: the debit rows are keyed by the request id, so a second run finds them and takes nothing more.", proof: { file: "src/customer/admin-credit.test.ts", phrase: "a debit sent again with the same Idempotency-Key answers as the first call and takes the money once" } },
      // CORE-SUB-2: the billing cycle is claimed under the contract's lock before Stripe is asked to pay its invoice; any later run for that cycle finds the claim and asks nothing.
      "cm.subscription.billing_attempt_create": { resumable: false, how: "Stripe: one claim per (contract, cycle) and per invoice, written before the pay call; key bill-cycle-<contract>-<index>; a second run answers with the claim and makes no call; an unknown outcome is left to Stripe's invoice events.", proof: { file: "src/admin-graphql/subscription-billing-attempt.test.ts", phrase: "two calls at once for the same cycle with different keys: one claim, one pay call" } },
      "cm.shipping_label.record_adjustment": { resumable: true, how: "no provider: the ledger entry is keyed by the label and the carrier reference (or the request id), so a second run finds it and records nothing more.", proof: { file: "src/fulfillment/cancellation-and-adjustments.test.ts", phrase: "a manual adjustment is one entry per request and per reference" } },
      "cm.gift_card.import": { resumable: false, how: "no provider: keyed by the Shopify source id, so a second run is unchanged.", proof: { file: "src/governance/money-retry.test.ts", phrase: "a gift card import that is sent twice is one gift card" } },
    };
    const money = (Object.keys(ACTIONS) as ActionName[]).filter((a) => ACTIONS[a].movesMoney).sort();
    assert.deepEqual(money, Object.keys(audited).sort(), "an action that moves money must be added to this table with how a second run is made safe");
    for (const name of money) {
      const entry = audited[name];
      assert.equal(Boolean(actionDef(name).resumable), entry.resumable, `${name}: the audit says resumable=${entry.resumable}, actions.ts says otherwise`);
      assert.ok(entry.how.length > 20, `${name}: says how a second run is made safe`);
      const text = readFileSync(new URL(`../../${entry.proof.file}`, import.meta.url), "utf8");
      assert.ok(text.includes(entry.proof.phrase), `${name}: ${entry.proof.file} no longer has the test "${entry.proof.phrase}"`);
    }
  });

  test("nothing here leaves the books out of balance", async () => {
    assert.deepEqual(await w.violations(), []);
  });
});
