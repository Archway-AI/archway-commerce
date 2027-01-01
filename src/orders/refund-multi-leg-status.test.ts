import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import type { RefundLegSummary } from "./refund.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "./test-support.ts";

type RefundStep = { status?: "succeeded" | "pending"; reject4xx?: boolean };

describe("multi-leg refund settlement identities and aggregate status", () => {
  let w: OrderWorld;
  let queue: RefundStep[] = [];
  let recordedCalls: { id: string; amount: number; paymentIntent: string; status: string }[] = [];
  let editSeq = 0;

  before(async () => {
    w = await orderWorld("mlstat1", { stockA: 50 });
    const orig = w.stripe.createRefund.bind(w.stripe);
    w.stripe.createRefund = (async (params: Parameters<typeof orig>[0], key: string, ...rest: unknown[]) => {
      const step = queue.shift() ?? {};
      if (step.reject4xx) {
        throw Object.assign(new Error("Stripe refused refund request"), {
          type: "StripeInvalidRequestError",
          statusCode: 400,
        });
      }
      const created = await (orig as (...a: unknown[]) => Promise<{ id: string; status: string; amount: number }>)(params, key, ...rest);
      const out = step.status ? { ...created, status: step.status } : created;
      recordedCalls.push({
        id: out.id,
        amount: Number(params.amount),
        paymentIntent: String(params.payment_intent),
        status: out.status,
      });
      return out;
    }) as typeof w.stripe.createRefund;
  });

  after(async () => {
    await w.done();
  });

  function script(steps: RefundStep[]) {
    queue = [...steps];
    recordedCalls = [];
  }

  async function lineIdOf(orderId: string, variantId: string): Promise<string> {
    const row = (
      await w.t.pool.query(
        "select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3 and added_by_edit_id is null",
        [w.shop.orgId, orderId, variantId],
      )
    ).rows[0];
    return String(row.id);
  }

  /** Creates an order paid across two Stripe PaymentIntents (initial checkout + order edit payment link). */
  async function placeTwoPaymentOrder() {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const lineId = await lineIdOf(order.id, w.shop.B.id);
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity: 4 });
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link", by: "owner" }, 201);
    const link = [...w.stripe.sessions.entries()].find(
      ([, s]) => (s.params.metadata as Json | undefined)?.order_edit_id === committed.orderEdit.id,
    );
    assert.ok(link, "payment link session must exist");
    const completed = await deliver(
      w.app,
      w.shop.orgId,
      stripeEvent("checkout.session.completed", {
        id: link[0],
        object: "checkout.session",
        metadata: link[1].params.metadata,
        payment_status: "paid",
        status: "complete",
        amount_total: 2000,
        currency: "cad",
        payment_intent: `pi_multileg_edit_${++editSeq}`,
      }),
    );
    assert.equal(completed.status, 200);
    return order;
  }

  async function postRefundWithKey(orderRef: string | number, body: Record<string, unknown>, idempotencyKey: string) {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${orderRef}/refunds`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  }

  test("split Stripe sales: leg 1 succeeds and leg 2 remains pending -> returns both leg IDs, individual statuses, and aggregate pending", async () => {
    const order = await placeTwoPaymentOrder();
    script([{ status: "succeeded" }, { status: "pending" }]);

    const res = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 3000, reason: "split leg test" });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(recordedCalls.length, 2);

    const [leg1, leg2] = recordedCalls;
    assert.equal(leg1.status, "succeeded");
    assert.equal(leg2.status, "pending");

    // Backward-compatible primary refund.id remains leg 1 while aggregate status stays "pending".
    assert.equal(res.json.refund.id, leg1.id);
    assert.equal(res.json.refund.status, "pending");

    // Complete leg identities and per-leg statuses are exposed on both refund and top-level response.
    const expectedIds = [leg1.id, leg2.id];
    const expectedLegs: RefundLegSummary[] = [
      { refundId: leg1.id, provider: "stripe", status: "succeeded", amountMinor: String(leg1.amount) },
      { refundId: leg2.id, provider: "stripe", status: "pending", amountMinor: String(leg2.amount) },
    ];
    assert.deepEqual(res.json.refundIds, expectedIds);
    assert.deepEqual(res.json.refund.refundIds, expectedIds);
    assert.deepEqual(res.json.legs, expectedLegs);
    assert.deepEqual(res.json.refund.legs, expectedLegs);

    // GET /orders/:id reflects both underlying legs AND authoritative refundPlans without leaking note/reason free text.
    const detailBefore = await w.admin("GET", `/orders/${order.id}`);
    assert.equal(detailBefore.status, 200);
    const byProviderIdBefore = new Map(
      (detailBefore.json.refunds as Array<{ stripeRefundId: string | null; status: string }>).map((r) => [r.stripeRefundId, r.status]),
    );
    assert.equal(byProviderIdBefore.get(leg1.id), "succeeded");
    assert.equal(byProviderIdBefore.get(leg2.id), "pending");
    const plansBefore = detailBefore.json.refundPlans as Array<{
      requestId: string;
      refundIds: string[];
      legs: RefundLegSummary[];
      replacementGiftCardId: string | null;
      createdAt: string;
    }>;
    assert.equal(plansBefore.length, 1);
    assert.deepEqual(plansBefore[0].refundIds, expectedIds);
    assert.deepEqual(plansBefore[0].legs, expectedLegs);
    assert.equal(plansBefore[0].replacementGiftCardId, null);
    assert.ok(plansBefore[0].requestId.length > 0);
    assert.ok(plansBefore[0].createdAt.length > 0);
    assert.equal(JSON.stringify(plansBefore).includes("split leg test"), false, "refundPlans must not leak free-text reason");

    // Delivering Stripe refund.updated (succeeded) for leg 2 settles the remaining leg.
    const leg2Meta = (w.stripe.refundCalls.find((c) => c.id === leg2.id)?.params.metadata ?? {}) as Json;
    const settledWebhook = await deliver(
      w.app,
      w.shop.orgId,
      stripeEvent("refund.updated", {
        id: leg2.id,
        object: "refund",
        amount: leg2.amount,
        currency: "cad",
        status: "succeeded",
        payment_intent: leg2.paymentIntent,
        metadata: leg2Meta,
      }),
    );
    assert.equal(settledWebhook.status, 200);

    const detailAfter = await w.admin("GET", `/orders/${order.id}`);
    assert.equal(detailAfter.status, 200);
    const byProviderIdAfter = new Map(
      (detailAfter.json.refunds as Array<{ stripeRefundId: string | null; status: string }>).map((r) => [r.stripeRefundId, r.status]),
    );
    assert.equal(byProviderIdAfter.get(leg1.id), "succeeded");
    assert.equal(byProviderIdAfter.get(leg2.id), "succeeded");
    assert.deepEqual(await w.violations(), []);
  });

  test("mixed tender (gift card succeeded + Stripe pending) returns both legs, individual statuses, and aggregate pending", async () => {
    const gcCode = "MULTILEGCARD0001";
    await withTx(w.t.db, (tx) =>
      issueGiftCard(
        tx,
        w.shop.orgId,
        {
          initialMinor: 1000,
          currency: "CAD",
          codeSha256: codeHash(gcCode),
          lastCharacters: "0001",
          expiresAt: null,
          note: null,
        },
        "test",
        randomUUIDv7(),
      ),
    );

    const { cart, userErrors } = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
        giftCardCodes: [gcCode],
        buyerIdentity: { email: "mixed-tender@example.com" },
      },
    });
    assert.ok(cart, JSON.stringify(userErrors));
    const start = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.ok([200, 303].includes(start.status));
    const session = w.stripe.last();
    const [ck] = (await w.t.pool.query("select id, total_minor, gift_card_minor from base.cm__checkouts where id = $1", [session.key])).rows;
    const due = Number(BigInt(ck.total_minor) - BigInt(ck.gift_card_minor));
    assert.equal(due, 500, "1000 gift card + 500 Stripe share");
    const completed = await deliver(
      w.app,
      w.shop.orgId,
      stripeEvent(
        "checkout.session.completed",
        sessionObject({
          checkoutId: ck.id,
          orgId: w.shop.orgId,
          sessionId: session.id,
          amountTotal: due,
          paymentIntent: "pi_multileg_gc_1",
          paymentStatus: "paid",
          email: "mixed-tender@example.com",
        }),
      ),
    );
    assert.equal(completed.status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, ck.id)));
    assert.ok(order);
    script([{ status: "pending" }]);

    const idemKey = `multi-leg-gc-stripe-${randomUUID()}`;
    const res = await postRefundWithKey(
      order.number,
      { amountMinor: 1500, reason: "gift card plus stripe pending" },
      idemKey,
    );
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(recordedCalls.length, 1);
    const stripeLeg = recordedCalls[0];

    // Backward-compatible primary refund.id stays the provider refund ID; aggregate status stays "pending".
    assert.equal(res.json.refund.id, stripeLeg.id);
    assert.equal(res.json.refund.status, "pending");

    const legs = res.json.legs as RefundLegSummary[];
    assert.equal(legs.length, 2);
    assert.equal(legs[0].provider, "gift_card");
    assert.equal(legs[0].status, "succeeded");
    assert.equal(legs[0].amountMinor, "1000");
    assert.ok(legs[0].refundId.length > 0);
    assert.deepEqual(legs[1], {
      refundId: stripeLeg.id,
      provider: "stripe",
      status: "pending",
      amountMinor: "500",
    });
    assert.deepEqual(res.json.refundIds, [legs[0].refundId, stripeLeg.id]);
    assert.deepEqual(res.json.refund.refundIds, [legs[0].refundId, stripeLeg.id]);
    assert.deepEqual(res.json.refund.legs, legs);

    // Idempotent replay with the same Idempotency-Key returns the identical multi-leg payload without creating another refund.
    const replay = await postRefundWithKey(
      order.number,
      { amountMinor: 1500, reason: "gift card plus stripe pending" },
      idemKey,
    );
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.json, res.json);
    assert.equal(recordedCalls.length, 1);

    // Order detail exposes both underlying refund rows AND authoritative refundPlans with matching IDs.
    const detail = await w.admin("GET", `/orders/${order.id}`);
    assert.equal(detail.status, 200);
    const refundRows = detail.json.refunds as Array<{ id: string; stripeRefundId: string | null; status: string }>;
    const gcRow = refundRows.find((r) => r.id === legs[0].refundId);
    const stRow = refundRows.find((r) => r.stripeRefundId === stripeLeg.id);
    assert.equal(gcRow?.status, "succeeded");
    assert.equal(stRow?.status, "pending");
    const plans = detail.json.refundPlans as Array<{
      requestId: string;
      refundIds: string[];
      legs: RefundLegSummary[];
      replacementGiftCardId: string | null;
      createdAt: string;
    }>;
    assert.equal(plans.length, 1);
    assert.deepEqual(plans[0].refundIds, [legs[0].refundId, stripeLeg.id]);
    assert.deepEqual(plans[0].legs, legs);
    assert.equal(JSON.stringify(plans).includes("gift card plus stripe pending"), false);
    assert.deepEqual(await w.violations(), []);
  });

  test("split Stripe sales: both legs succeed -> returns both leg IDs and aggregate succeeded", async () => {
    const order = await placeTwoPaymentOrder();
    script([{ status: "succeeded" }, { status: "succeeded" }]);

    const res = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 3000, reason: "all succeeded" });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(recordedCalls.length, 2);
    const [leg1, leg2] = recordedCalls;

    assert.equal(res.json.refund.id, leg1.id);
    assert.equal(res.json.refund.status, "succeeded");
    assert.deepEqual(res.json.refundIds, [leg1.id, leg2.id]);
    assert.deepEqual(res.json.legs, [
      { refundId: leg1.id, provider: "stripe", status: "succeeded", amountMinor: String(leg1.amount) },
      { refundId: leg2.id, provider: "stripe", status: "succeeded", amountMinor: String(leg2.amount) },
    ]);
    assert.deepEqual(await w.violations(), []);
  });

  test("excludes terminal failed/rejected/expired/closed governance plans from GET /orders/:id refundPlans (R2 Low #8)", async () => {
    const gcCode = "MULTILEGCARD0002";
    await withTx(w.t.db, (tx) =>
      issueGiftCard(
        tx,
        w.shop.orgId,
        {
          initialMinor: 1000,
          currency: "CAD",
          codeSha256: codeHash(gcCode),
          lastCharacters: "0002",
          expiresAt: null,
          note: null,
        },
        "test",
        randomUUIDv7(),
      ),
    );

    const { cart, userErrors } = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
        giftCardCodes: [gcCode],
        buyerIdentity: { email: "mixed-reject@example.com" },
      },
    });
    assert.ok(cart, JSON.stringify(userErrors));
    const start = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.ok([200, 303].includes(start.status));
    const session = w.stripe.last();
    const [ck] = (await w.t.pool.query("select id, total_minor, gift_card_minor from base.cm__checkouts where id = $1", [session.key])).rows;
    const due = Number(BigInt(ck.total_minor) - BigInt(ck.gift_card_minor));
    assert.equal(due, 500);
    const completed = await deliver(
      w.app,
      w.shop.orgId,
      stripeEvent(
        "checkout.session.completed",
        sessionObject({
          checkoutId: ck.id,
          orgId: w.shop.orgId,
          sessionId: session.id,
          amountTotal: due,
          paymentIntent: "pi_multileg_gc_reject",
          paymentStatus: "paid",
          email: "mixed-reject@example.com",
        }),
      ),
    );
    assert.equal(completed.status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, ck.id)));
    assert.ok(order);

    // Stripe rejects its leg with 4xx: pending Stripe refund row is deleted while gift card stays succeeded and gov_request transitions to 'failed'.
    script([{ reject4xx: true }]);
    const rejected = await postRefundWithKey(
      order.number,
      { amountMinor: 1500, reason: "mixed tender stripe 4xx refusal" },
      `mixed-reject-${randomUUID()}`,
    );
    assert.equal(rejected.status, 409, JSON.stringify(rejected.json));

    const detail = await w.admin("GET", `/orders/${order.id}`);
    assert.equal(detail.status, 200);
    const refundRows = detail.json.refunds as Array<{ id: string; status: string }>;
    assert.equal(refundRows.length, 1, "only the succeeded gift-card refund row remains after Stripe leg deletion");
    assert.equal(refundRows[0].status, "succeeded");
    assert.deepEqual(
      detail.json.refundPlans,
      [],
      "failed governance request plan with deleted unsent Stripe leg must be excluded from refundPlans",
    );

    // Verify rejected, expired, and closed governance requests are also excluded while outcome_unknown stays included.
    const requester = JSON.stringify({ kind: "person", id: "staff-1", display: "Staff", role: "staff", orgId: w.shop.orgId });
    const futureExpiry = new Date(Date.now() + 7 * 86_400_000);
    const statuses = ["rejected", "expired", "closed", "outcome_unknown"] as const;
    const insertedByStatus = new Map<string, string>();
    for (const st of statuses) {
      const reqId = randomUUIDv7();
      insertedByStatus.set(st, reqId);
      await w.t.pool.query(
        `insert into base.cm__gov_requests
          (org_id, id, action, params, params_sha256, moves_money, level, requester, requester_id, idempotency_key, status, executor, reason, expires_at, created_at, updated_at)
         values ($1, $2, 'cm.payment.refund', $3::jsonb, $4, true, 1, $5::jsonb, 'staff-1', $6, $7, 'commerce', 'test plan filter', $8, now(), now())`,
        [w.shop.orgId, reqId, JSON.stringify({ idOrNumber: order.id, amountMinor: 100 }), randomUUID(), requester, `k-${reqId}`, st, futureExpiry],
      );
      await w.t.pool.query(
        `insert into base.cm__refund_plans (org_id, request_id, order_id, committed_minor, stripe_minor, provider_minor, payment_provider, provider_account_id, merchant_account_id, result)
         values ($1, $2, $3, 0, 100, 100, $4, $5, $6, $7::jsonb)`,
        [
          w.shop.orgId,
          reqId,
          order.id,
          order.paymentProvider,
          order.providerAccountId,
          order.merchantAccountId,
          JSON.stringify({ refundIds: [reqId], legs: [{ refundId: reqId, provider: "stripe", status: "pending", amountMinor: "100" }] }),
        ],
      );
    }

    const detailAfter = await w.admin("GET", `/orders/${order.id}`);
    assert.equal(detailAfter.status, 200);
    assert.deepEqual(
      (detailAfter.json.refundPlans as Array<{ requestId: string }>).map((p) => p.requestId),
      [insertedByStatus.get("outcome_unknown")],
      "only non-terminal outcome_unknown plan remains visible; rejected/expired/closed/failed are excluded",
    );
    assert.deepEqual(await w.violations(), []);
  });
});
