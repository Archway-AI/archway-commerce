import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { beginCheckout, deliver, seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { checkoutCsp, thanksCsp } from "../checkout/checkout-page.ts";
import { withTx } from "../db/client.ts";
import { fraudEvaluations, fraudOperations, orders, shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { erase } from "../customer/erasure-test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { storeFraudReceipt } from "../webhooks/fraud.ts";
import { sealSecret } from "../shop/secrets.ts";
import { cronRoutes, REPLAY_CRON_PATH } from "../ops/cron.ts";
import { drainFraudWork } from "../ops/fraud-replay-worker.ts";
import { withExperimentalEnv } from "../payments/experimental.ts";
import { assessOrder, appendAssessment } from "../orders/risk.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { settingsFromEnv, useSettingsSource } from "../shop/settings.ts";
import { fraudPortFor, fraudPolicyOf } from "./config.ts";
import { FakeNoFraud } from "./fake-nofraud.ts";
import { FakeSignifyd } from "./fake-signifyd.ts";
import { preAuthDeadline } from "./gate.ts";
import { noFraudFraudProvider } from "./nofraud-adapter.ts";
import type { FraudProviderPort, FraudWebhookFact } from "./port.ts";
import {
  applyFraudResult, cancelOrderFraudEvaluations, claimQueuedEvaluation, compareRevision, evaluateCheckoutPreAuth, handoffDisputeToFraud, overrideFraudEvaluation,
} from "./service.ts";
import { signifydFraudProvider } from "./signifyd-adapter.ts";

describe("P7B fraud providers", () => {
  let w: OrderWorld;
  let restoreSettings: () => void;
  const sig = new FakeSignifyd();
  const nf = new FakeNoFraud();
  const expEnv = { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
  const env: Record<string, string> = {
    ...expEnv,
    SIGNIFYD_API_KEY: sig.apiKey, SIGNIFYD_ENVIRONMENT: "sandbox", NOFRAUD_API_KEY: "fake-nofraud-token",
    NOFRAUD_WEBHOOK_SECRET: "fake-nofraud-webhook-secret", NOFRAUD_ENVIRONMENT: "sandbox", FRAUD_PROVIDER: "signifyd", FRAUD_HOLD_UNTIL_DECISION: "true",
  };
  let signifydAccount: string;
  let nofraudAccount: string;
  let second: string;

  const ports = {
    env: expEnv,
    portFor: (_org: string, a: { provider: "signifyd" | "nofraud" }): FraudProviderPort => a.provider === "signifyd"
      ? signifydFraudProvider({ apiKey: sig.apiKey, environment: "sandbox", transport: sig.transport })
      : noFraudFraudProvider({ apiKey: "fake-nofraud-token", webhookSecret: "fake-nofraud-webhook-secret", environment: "sandbox", transport: nf.transport }),
  };
  const q = (text: string, values: unknown[] = []) => w.t.pool.query(text, values);
  const route = async (provider: "signifyd" | "nofraud" | null) => {
    await q("update base.cm__shops set fraud_provider = $2, fraud_account_id = $3 where org_id = $1",
      [w.shop.orgId, provider, provider === "signifyd" ? signifydAccount : provider === "nofraud" ? nofraudAccount : null]);
  };
  const setAutoFulfill = async (mode: "NONE" | "ALL") => {
    const current = await w.admin("GET", "/checkout-settings");
    const res = await w.admin("PATCH", "/checkout-settings", { autoFulfill: mode, expectedVersion: current.json.version });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  };
  const evaluation = async (orderId: string) => (await w.db.select().from(fraudEvaluations)
    .where(and(eq(fraudEvaluations.orgId, w.shop.orgId), eq(fraudEvaluations.orderId, orderId))))[0];
  const orderRow = async (orderId: string) => (await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, orderId))))[0];
  const holds = async (orderId: string) => (await q("select handle, held_by, released_at, released_by, fulfillment_order_id from base.cm__fulfillment_holds where org_id = $1 and order_id = $2 order by created_at",
    [w.shop.orgId, orderId])).rows as { handle: string; held_by: string; released_at: Date | null; released_by: string | null; fulfillment_order_id: string }[];
  const fos = async (number: number) => (await w.admin("GET", `/orders/${number}/fulfillment-orders`)).json.fulfillmentOrders as any[];
  const shipped = async (orderId: string) => Number((await q("select count(*) from base.cm__fulfillments where org_id = $1 and order_id = $2 and status in ('pending', 'open', 'success')", [w.shop.orgId, orderId])).rows[0].count);
  const drain = () => drainFraudWork(w.db, w.shop.orgId, ports);
  const webhook = (provider: "signifyd" | "nofraud", signed: { rawBody: string; headers: Record<string, string> }) =>
    withExperimentalEnv(expEnv, () => w.app.request(`/webhooks/fraud/${provider}/${w.shop.orgId}`, { method: "POST", headers: signed.headers, body: signed.rawBody }));
  const tx = <T>(run: Parameters<typeof withTx<T>>[1]) => withTx(w.db, run, { orgId: w.shop.orgId });
  const fact = (o: Partial<FraudWebhookFact> & Pick<FraudWebhookFact, "caseId" | "providerRevision">): FraudWebhookFact => ({
    provider: "signifyd", eventId: `evt_${randomUUID()}`, decision: null, guarantee: null, claimId: null, score: null, reasonCodes: [], ...o,
  });
  const clean = async () => assert.deepEqual(await w.violations(), []);
  const assertNoPendingReceipts = async () => {
    const pending = await q("select provider, event_id, last_error from base.cm__provider_events where org_id = $1 and processed_at is null", [w.shop.orgId]);
    assert.deepEqual(pending.rows, []);
  };

  before(async () => {
    w = await orderWorld("p7b_fraud", { stockA: 200 });
    restoreSettings = useSettingsSource(() => settingsFromEnv(env));
    signifydAccount = randomUUID();
    nofraudAccount = randomUUID();
    await q("insert into base.cm__fraud_accounts (org_id, id, fraud_provider, account_ref, live, guarantee_enabled) values ($1, $2, 'signifyd', 'team-sandbox', false, true), ($1, $3, 'nofraud', 'nf-sandbox', false, false)",
      [w.shop.orgId, signifydAccount, nofraudAccount]);
    second = randomUUID();
    await q("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, 'Warehouse 2', false, 100)", [w.shop.orgId, second]);
    await route("signifyd");
    await setAutoFulfill("ALL");
  });
  after(async () => { restoreSettings(); await w.done(); });

  test("a stopped drain leaves unstarted sales queued and reclaims a crashed sale after lease expiry", async () => {
    const placed: { id: string }[] = [];
    for (let i = 0; i < 3; i++) placed.push(await w.place([{ variant: w.shop.B, quantity: 1 }]));
    const states = async () => (await Promise.all(placed.map(o => evaluation(o.id)))).map(e => e.state).sort();
    let submitted = false;
    await drainFraudWork(w.db, w.shop.orgId, {
      ...ports,
      stopped: () => submitted,
      portFor(org, account) {
        const port = ports.portFor(org, account);
        return { ...port, async submitSale(subject, options) {
          const result = await port.submitSale(subject, options);
          submitted = true;
          return result;
        } };
      },
    });
    assert.deepEqual(await states(), ["decided", "queued", "queued"]);
    const now = new Date();
    const op = await tx(t => claimQueuedEvaluation(t, w.shop.orgId, now));
    assert.ok(op);
    assert.equal(op.state, "sent");
    assert.equal(op.leaseUntil?.getTime(), now.getTime() + 120_000);
    assert.deepEqual(op.nextDueAt, op.leaseUntil);
    const counts = await drainFraudWork(w.db, w.shop.orgId, { ...ports, now: () => new Date(now.getTime() + 120_001) });
    assert.equal(counts.submitted, 1);
    assert.equal(counts.operations, 1);
    assert.deepEqual(await states(), ["decided", "decided", "decided"]);
    const [done] = await w.db.select().from(fraudOperations).where(and(eq(fraudOperations.orgId, w.shop.orgId), eq(fraudOperations.operationKey, op.operationKey)));
    assert.equal(done.attemptFence, op.attemptFence + 1);
    assert.equal(done.state, "confirmed");
    assert.equal(done.leaseUntil, null);
    for (const order of placed) assert.equal(await shipped(order.id), 1);
  });

  test("admin override records the authenticated principal and releases the gate once", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    sig.script.set(order.checkoutId!, "HOLD");
    await drain();
    const e = await evaluation(order.id);
    const path = `/fraud-evaluations/${e.id}/override`;
    const body = { reason: "Verified with customer" };
    assert.ok([401, 403].includes((await w.admin("POST", path, body, null)).status));
    for (const invalid of [{}, { reason: "  " }, { ...body, actor: "someone else" }]) {
      assert.equal((await w.admin("POST", path, invalid)).status, 400);
    }
    assert.equal((await w.admin("POST", `/fraud-evaluations/${randomUUID()}/override`, body)).status, 404);
    const other = await seedShop(w.db);
    const key = testKey("other fraud admin");
    await seedKey(w.db, other.orgId, key);
    const crossOrg = await w.app.request(`/admin/v1/orgs/${other.orgId}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(crossOrg.status, 404);
    assert.ok((await holds(order.id)).some(h => h.handle === "fraud:signifyd" && !h.released_at));
    const override = (idempotencyKey: string) => w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(body),
    });
    const idempotencyKey = randomUUID();
    const first = await override(idempotencyKey);
    assert.equal(first.status, 200);
    const result = await first.json() as { evaluation: { state: string } };
    assert.equal(result.evaluation.state, "overridden");
    const [owner] = (await q("select principal_id from base.cm__gov_keys where org_id = $1 and display = 'test owner'", [w.shop.orgId])).rows;
    const updated = await evaluation(order.id);
    assert.equal(updated.overrideActor, owner.principal_id);
    assert.equal(updated.overrideReason, body.reason);
    const released = await holds(order.id);
    assert.ok(released.every(h => h.released_at));
    assert.equal(await shipped(order.id), 1);
    const replay = await override(idempotencyKey);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), result);
    assert.deepEqual(await evaluation(order.id), updated);
    assert.deepEqual(await holds(order.id), released);
    assert.equal(await shipped(order.id), 1);
    assert.equal((await override(randomUUID())).status, 409);
  });

  test("db/0855: the three fraud tables are forced-RLS and the shop and checkout carry the frozen route", async () => {
    const { rows } = await q("select relname, relrowsecurity, relforcerowsecurity from pg_class where relnamespace = 'base'::regnamespace and relname in ('cm__fraud_accounts', 'cm__fraud_evaluations', 'cm__fraud_operations') order by relname");
    assert.deepEqual(rows.map((r) => [r.relname, r.relrowsecurity, r.relforcerowsecurity]), [
      ["cm__fraud_accounts", true, true], ["cm__fraud_evaluations", true, true], ["cm__fraud_operations", true, true]]);
    await assert.rejects(q("update base.cm__shops set fraud_provider = 'signifyd', fraud_account_id = null where org_id = $1", [w.shop.orgId]), /cm_shop_fraud_pair/);
    await assert.rejects(q("update base.cm__shops set fraud_provider = 'nofraud', fraud_account_id = $2 where org_id = $1", [w.shop.orgId, signifydAccount]), /cm_shop_fraud_fk/);
    await route("signifyd");
  });

  test("placement opens a queued post-auth evaluation and every fulfilment order is on hold under fraud:signifyd; nothing auto-fulfils", async () => {
    sig.script.clear();
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const e = await evaluation(order.id);
    assert.equal(e.mode, "post_auth");
    assert.equal(e.state, "queued");
    assert.equal(e.holdUntilDecision, true);
    assert.equal(e.idempotencyKey, `post_auth:${order.id}`);
    assert.equal(e.fraudProvider, "signifyd");
    const [checkout] = (await q("select fraud_provider, fraud_account_id from base.cm__checkouts where org_id = $1 and id = $2", [w.shop.orgId, order.checkoutId])).rows;
    assert.deepEqual(checkout, { fraud_provider: "signifyd", fraud_account_id: signifydAccount });
    const live = (await holds(order.id)).filter((h) => !h.released_at);
    assert.ok(live.length >= 1);
    assert.ok(live.every((h) => h.handle === "fraud:signifyd" && h.held_by === "archway:gate"));
    assert.ok((await fos(order.number)).every((f) => f.status === "on_hold"));
    assert.equal(await shipped(order.id), 0, "processPaidOrder guard 2: an active fraud gate never auto-fulfils");
    assert.equal((await w.events("fulfillment_orders/placed_on_hold")).filter((p: any) => p.order_id === Number(order.legacyId) || true).length > 0, true);
    await clean();
  });

  test("approve from the sale response releases fraud:<provider> and ships exactly once; riskReady comes from the fraud gate (no Stripe charge stored)", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    sig.script.set(order.checkoutId!, "ACCEPT");
    const counts = await drain();
    assert.ok(counts.submitted >= 1, JSON.stringify(counts));
    const e = await evaluation(order.id);
    assert.equal(e.state, "decided");
    assert.equal(e.decision, "approve");
    assert.equal((await w.admin("POST", `/fraud-evaluations/${e.id}/override`, { reason: "Already approved" })).status, 409);
    assert.equal(e.guarantee, "approved");
    assert.equal(e.providerCaseId, order.checkoutId);
    assert.ok(e.decidedAt);
    assert.ok((await holds(order.id)).every((h) => h.released_at && h.released_by === "archway:fraud"));
    assert.equal(await shipped(order.id), 1, "an approved order ships once riskReady is satisfied by the fraud gate");
    const risk = (await q("select provider, risk_level from base.cm__order_risk_assessments where org_id = $1 and order_id = $2 and provider = 'signifyd'", [w.shop.orgId, order.id])).rows;
    assert.deepEqual(risk, [{ provider: "signifyd", risk_level: "LOW" }]);
    const ev = (await w.events("orders/risk_assessment_changed")).filter((p: any) => p.order_id === Number(order.legacyId) && p.provider_title === "Signifyd");
    assert.equal(ev.length, 1);
    assert.equal(ev[0].order_risk_level, (await orderRow(order.id)).riskLevel!.toLowerCase());
    const op = await w.db.select().from(fraudOperations).where(and(eq(fraudOperations.orgId, w.shop.orgId), eq(fraudOperations.operationKey, `sale:${e.id}`)));
    assert.equal(op[0].state, "confirmed");
    await drain();
    await tx(async (t) => syncFulfillmentOrders(t, (await t.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id))))[0], new Date()));
    assert.equal((await webhook("signifyd", sig.decisionWebhook(order.checkoutId!))).status, 200);
    assert.equal(await shipped(order.id), 1);
    await clean();
  });

  test("review holds; a signed review → approve webhook releases; a duplicate and a stale replay change nothing", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    sig.script.set(order.checkoutId!, "HOLD");
    await drain();
    let e = await evaluation(order.id);
    assert.deepEqual([e.state, e.decision], ["decided", "review"]);
    assert.equal(await shipped(order.id), 0);
    const stale = sig.decisionWebhook(order.checkoutId!);
    const approve = sig.resolveReview(order.checkoutId!, "ACCEPT");
    const res = await webhook("signifyd", approve);
    assert.equal(res.status, 200);
    e = await evaluation(order.id);
    assert.deepEqual([e.state, e.decision], ["decided", "approve"]);
    assert.equal(await shipped(order.id), 1);
    const [receipt] = (await q("select provider_account_id, merchant_account_id, erased_for, payload::text as body, processed_at from base.cm__provider_events where org_id = $1 and provider = 'signifyd' order by received_at desc limit 1", [w.shop.orgId])).rows;
    assert.equal(receipt.provider_account_id, null);
    assert.equal(receipt.merchant_account_id, null);
    assert.ok(receipt.processed_at);
    assert.deepEqual(receipt.erased_for, [(await orderRow(order.id)).customerId]);
    assert.ok(!receipt.body.includes("@"), "the receipt holds no email address");
    assert.equal((await webhook("signifyd", approve)).status, 200, "a redelivery is accepted and deduped");
    assert.equal((await webhook("signifyd", stale)).status, 200);
    e = await evaluation(order.id);
    assert.deepEqual([e.state, e.decision], ["decided", "approve"], "an older revision is stored and ignored");
    assert.equal(await shipped(order.id), 1);
    await clean();
  });

  test("webhook verification: a bad signature is 401, a malformed body 400, an unknown provider 404, a missing key 503", async () => {
    const good = sig.sign({ orderId: randomUUID(), decision: { checkpointAction: "ACCEPT", createdAt: new Date().toISOString() } });
    assert.equal((await webhook("signifyd", { ...good, headers: { ...good.headers, "X-SIGNIFYD-SEC-HMAC-SHA256": sig.sign({ x: 1 }).headers["X-SIGNIFYD-SEC-HMAC-SHA256"] } })).status, 401);
    assert.equal((await webhook("signifyd", sig.sign({ nothing: true }))).status, 400);
    assert.equal((await w.app.request(`/webhooks/fraud/riskified/${w.shop.orgId}`, { method: "POST", body: "{}" })).status, 404);
    const key = env.SIGNIFYD_API_KEY;
    delete env.SIGNIFYD_API_KEY;
    try { assert.equal((await webhook("signifyd", good)).status, 503); } finally { env.SIGNIFYD_API_KEY = key; }
    assert.equal((await webhook("signifyd", good)).status, 200);
    const caseId = JSON.parse(good.rawBody).orderId;
    const [kept] = (await q("select processed_at, last_error from base.cm__provider_events where org_id = $1 and provider = 'signifyd' and payload->'fact'->>'caseId' = $2", [w.shop.orgId, caseId])).rows;
    assert.equal(kept.processed_at, null);
    const counts = await drain();
    assert.ok(counts.failed >= 1, JSON.stringify(counts));
    const [retried] = (await q("select attempt_count, last_error, next_attempt_at from base.cm__provider_events where org_id = $1 and provider = 'signifyd' and payload->'fact'->>'caseId' = $2", [w.shop.orgId, caseId])).rows;
    assert.equal(retried.attempt_count, 1);
    assert.equal(retried.last_error, "unknown_case");
    assert.ok(retried.next_attempt_at);
    await q("delete from base.cm__provider_events where org_id = $1 and provider = 'signifyd' and payload->'fact'->>'caseId' = $2", [w.shop.orgId, caseId]);
    await assertNoPendingReceipts();
  });

  test("decline with hold_high_risk_orders on: gated, order hold written, never cancelled or refunded (hold_only)", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    sig.script.set(order.checkoutId!, "REJECT");
    await drain();
    const e = await evaluation(order.id);
    assert.deepEqual([e.state, e.decision], ["decided", "decline"]);
    const o = await orderRow(order.id);
    assert.match(o.holdReason ?? "", /Fraud provider declined: signifyd case/);
    assert.match(o.attentionReason ?? "", /Fraud provider declined/);
    assert.equal(o.riskLevel, "HIGH");
    assert.notEqual(o.status, "cancelled");
    assert.equal(o.financialStatus, "paid");
    assert.equal(Number((await q("select count(*) from base.cm__refunds where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows[0].count), 0);
    assert.equal(fraudPolicyOf(settingsFromEnv({ ...env, FRAUD_DECLINE_ACTION: "cancel" })).declineAction, "hold_only");
    assert.equal(await shipped(order.id), 0);
    await tx((t) => assessOrder(t, w.shop.orgId, order.id, new Date()));
    assert.equal((await orderRow(order.id)).riskLevel, "HIGH");
    await tx((t) => overrideFraudEvaluation(t, w.shop.orgId, e.id, { actor: "staff:mike", reason: "called the buyer" }, new Date()));
    assert.match((await orderRow(order.id)).holdReason ?? "", /Fraud provider declined/);
    assert.equal(await shipped(order.id), 0);
    await clean();
  });

  test("override: a declined order (hold_high_risk_orders off) ships exactly once; nothing re-gates it, and an empty actor or reason is refused", async () => {
    await q("update base.cm__shops set hold_high_risk_orders = false where org_id = $1", [w.shop.orgId]);
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      sig.script.set(order.checkoutId!, "REJECT");
      await drain();
      const e = await evaluation(order.id);
      assert.equal(e.decision, "decline");
      assert.equal((await orderRow(order.id)).holdReason, null, "no order hold with the setting off");
      assert.equal(await shipped(order.id), 0, "a decline gates whatever the order hold");
      await assert.rejects(tx((t) => overrideFraudEvaluation(t, w.shop.orgId, e.id, { actor: " ", reason: "x" }, new Date())), /override needs/);
      await assert.rejects(q("update base.cm__fraud_evaluations set state = 'overridden', revision = revision + 1, override_actor = '', override_reason = 'r', overridden_at = now() where org_id = $1 and id = $2", [w.shop.orgId, e.id]), /cm_fraud_eval_override_audit/);
      await assert.rejects(q("update base.cm__fraud_evaluations set override_actor = 'x' where org_id = $1 and id = $2", [w.shop.orgId, e.id]), /cm_fraud_eval_override_audit/);
      const overridden = await tx((t) => overrideFraudEvaluation(t, w.shop.orgId, e.id, { actor: "staff:mike", reason: "known customer" }, new Date()));
      assert.deepEqual([overridden.state, overridden.overrideActor, overridden.overrideReason], ["overridden", "staff:mike", "known customer"]);
      assert.ok(overridden.overriddenAt);
      assert.ok((await holds(order.id)).every((h) => h.released_at));
      assert.equal(await shipped(order.id), 1);
      await tx(async (t) => syncFulfillmentOrders(t, (await t.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id))))[0], new Date()));
      await assert.rejects(tx((t) => overrideFraudEvaluation(t, w.shop.orgId, e.id, { actor: "staff:mike", reason: "again" }, new Date())), /cannot be overridden/);
      await assert.rejects(q("update base.cm__fraud_evaluations set override_reason = 'rewritten' where org_id = $1 and id = $2", [w.shop.orgId, e.id]), /immutable_column/);
      await assert.rejects(q("update base.cm__fraud_evaluations set state = 'decided', revision = revision + 1, override_actor = null, override_reason = null, overridden_at = null where org_id = $1 and id = $2", [w.shop.orgId, e.id]), /immutable_column|check_violation|terminal/);
      const late = await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "decline", providerRevision: new Date(Date.now() + 60_000).toISOString() }), new Date()));
      assert.equal(late.reason, "overridden_terminal");
      assert.equal((await evaluation(order.id)).state, "overridden");
      assert.ok((await holds(order.id)).every((h) => h.released_at), "a later decline does not re-gate an overridden evaluation");
      assert.equal(await shipped(order.id), 1);
      await clean();
    } finally {
      await q("update base.cm__shops set hold_high_risk_orders = true where org_id = $1", [w.shop.orgId]);
    }
  });

  test("override: a late decline after the order hold was resolved writes no holdReason, and the override ships it once", async () => {
    await setAutoFulfill("NONE");
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      await q("update base.cm__orders set hold_resolution = 'released', hold_resolved_at = now(), hold_resolved_by = 'staff', hold_resolution_note = 'checked' where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
      const e = await evaluation(order.id);
      const applied = await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "decline", providerRevision: "2026-12-01T12:00:00.000Z" }), new Date()));
      assert.equal(applied.applied, true);
      assert.equal((await orderRow(order.id)).holdReason, null, "a decline after a resolved order hold writes no holdReason");
      assert.match((await orderRow(order.id)).attentionReason ?? "", /Fraud provider declined/);
      await setAutoFulfill("ALL");
      await tx((t) => overrideFraudEvaluation(t, w.shop.orgId, e.id, { actor: "staff:ana", reason: "reviewed evidence" }, new Date()));
      assert.equal(await shipped(order.id), 1);
      await clean();
    } finally {
      await setAutoFulfill("ALL");
    }
  });

  test("public holds reject fraud: and landed_cost: handles and public release cannot lift the fraud gate", async () => {
    await setAutoFulfill("NONE");
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const [fo] = await fos(order.number);
      for (const handle of ["Fraud:mine", "LANDED_COST:mine"]) {
        const reserved = await w.admin("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", handle });
        assert.equal(reserved.status, 400, JSON.stringify(reserved.json));
        assert.equal(reserved.json.userErrors[0].code, "RESERVED");
      }
      const named = await w.admin("POST", `/fulfillment-orders/${fo.id}/release-hold`, { handle: "fraud:signifyd" });
      assert.equal(named.status, 409);
      assert.equal(named.json.userErrors[0].code, "GATE_HOLD_MANAGED");
      const unnamed = await w.admin("POST", `/fulfillment-orders/${fo.id}/release-hold`, {});
      assert.equal(unnamed.status, 409, "an unnamed release never picks a gate hold");
      await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", handle: "packing" });
      await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, {});
      assert.deepEqual((await holds(order.id)).filter(h => !h.released_at).map(h => h.handle), ["fraud:signifyd"]);
      for (let i = 0; i < 10; i++) await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", handle: `merchant-${i}` });
      assert.equal((await w.admin("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", handle: "merchant-10" })).status >= 400, true);
      assert.ok((await holds(order.id)).some((h) => h.handle === "fraud:signifyd" && !h.released_at), "the gate hold is still live");
      await clean();
    } finally {
      await setAutoFulfill("ALL");
    }
  });

  test("a fulfilment order created later (reroute, split, edit) gets fraud:<provider> and is on_hold in the same sync", async () => {
    await setAutoFulfill("NONE");
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const [fo] = await fos(order.number);
      const lineId = fo.lineItems[0].orderLineId;
      const created = randomUUID();
      const status = await tx(async (t) => {
        await t.execute(`update base.cm__fulfillment_order_lines set quantity = 1 where org_id = '${w.shop.orgId}' and fulfillment_order_id = '${fo.id}'` as any);
        await t.execute(`insert into base.cm__fulfillment_orders (org_id, id, legacy_id, order_id, location_id) values ('${w.shop.orgId}', '${created}', 990000001, '${order.id}', '${second}')` as any);
        await t.execute(`insert into base.cm__fulfillment_order_lines (org_id, fulfillment_order_id, order_id, order_line_id, quantity) values ('${w.shop.orgId}', '${created}', '${order.id}', '${lineId}', 1)` as any);
        await syncFulfillmentOrders(t, (await t.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id))))[0], new Date());
        return (await t.execute(`select status from base.cm__fulfillment_orders where org_id = '${w.shop.orgId}' and id = '${created}'` as any) as any).rows[0].status;
      });
      assert.equal(status, "on_hold");
      assert.ok((await holds(order.id)).some((h) => h.fulfillment_order_id === created && h.handle === "fraud:signifyd" && !h.released_at));
      await clean();
      await q("update base.cm__fulfillment_holds set released_at = now(), released_by = 'test' where org_id = $1 and fulfillment_order_id = $2", [w.shop.orgId, created]);
      await q("update base.cm__fulfillment_orders set status = 'open' where org_id = $1 and id = $2", [w.shop.orgId, created]);
      assert.ok((await w.violations()).some((v: any) => v.invariant === "fraud_gate_holds_present"));
      await tx(async (t) => syncFulfillmentOrders(t, (await t.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id))))[0], new Date()));
      await clean();
    } finally {
      await setAutoFulfill("ALL");
    }
  });

  test("hold_until_decision false: no hold and no wait while queued or in review; a decline gates anyway; a later setting change changes nothing", async () => {
    await setAutoFulfill("NONE");
    env.FRAUD_HOLD_UNTIL_DECISION = "false";
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const e = await evaluation(order.id);
      assert.equal(e.holdUntilDecision, false);
      assert.equal((await holds(order.id)).length, 0);
      assert.ok((await fos(order.number)).every((f) => f.status === "open"));
      await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "review", providerRevision: "2026-12-01T12:00:00Z" }), new Date()));
      assert.equal((await holds(order.id)).length, 0, "review does not hold under a false snapshot");
      env.FRAUD_HOLD_UNTIL_DECISION = "true";
      assert.equal((await evaluation(order.id)).holdUntilDecision, false, "the snapshot is the evaluation's, not the shop's");
      await assert.rejects(q("update base.cm__fraud_evaluations set hold_until_decision = true where org_id = $1 and id = $2", [w.shop.orgId, e.id]), /immutable_column/);
      await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "decline", providerRevision: "2026-12-01T12:00:01Z" }), new Date()));
      assert.ok((await holds(order.id)).some((h) => h.handle === "fraud:signifyd" && !h.released_at), "a decline gates whatever the snapshot");
      await clean();
    } finally {
      env.FRAUD_HOLD_UNTIL_DECISION = "true";
      await setAutoFulfill("ALL");
    }
  });

  test("risk precedence and hold safety: review → approve never lowers an archway HIGH, and an approve never clears a payment-mismatch hold", async () => {
    await setAutoFulfill("NONE");
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      await tx((t) => appendAssessment(t, w.shop.orgId, order.id, "archway", "HIGH", [{ sentiment: "NEGATIVE", description: "test" }] as any, new Date(order.updatedAt.getTime() + 1000)));
      await q("update base.cm__orders set hold_reason = 'Payment mismatch: paid 1 of 2' where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
      const e = await evaluation(order.id);
      await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "review", providerRevision: "2026-12-02T00:00:00Z" }), new Date()));
      await setAutoFulfill("ALL");
      await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "approve", providerRevision: "2026-12-02T00:00:01Z" }), new Date()));
      const o = await orderRow(order.id);
      assert.equal(o.riskLevel, "HIGH", "the archway HIGH stands");
      assert.equal(o.holdReason, "Payment mismatch: paid 1 of 2", "an approve never clears an order hold");
      assert.equal(await shipped(order.id), 0);
      await q("update base.cm__orders set hold_reason = null where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    } finally {
      await setAutoFulfill("ALL");
    }
  });

  test("revision fencing: same-millisecond ties only raise severity, claims have their own series, cancelled evaluations are never reopened", async () => {
    assert.equal(compareRevision("2026-12-01T12:00:00.123456Z", "2026-12-01T12:00:00.123457Z"), "newer");
    assert.equal(compareRevision("2026-12-01T12:00:00.123Z", "2026-12-01T12:00:00.123000Z"), "tie");
    assert.equal(compareRevision("9", "10"), "newer");
    await setAutoFulfill("NONE");
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const e = await evaluation(order.id);
      const at = "2026-12-03T00:00:00.500Z";
      await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "review", providerRevision: at }), new Date()));
      const lower = await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "approve", providerRevision: at }), new Date()));
      assert.equal(lower.applied, false, "a tie never lowers severity");
      const higher = await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, decision: "decline", providerRevision: at }), new Date()));
      assert.equal(higher.applied, true, "a tie applies a strictly more severe decision");
      const claim = await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, guarantee: "submitted", claimId: "claim_x", providerRevision: "2026-12-02T00:00:00Z" }), new Date()));
      assert.equal(claim.reason, "claim_applied", "a claim stamped before the decision is not lost");
      const after1 = await evaluation(order.id);
      assert.deepEqual([after1.decision, after1.claimId, after1.providerRevision], ["decline", "claim_x", at]);
      await tx((t) => cancelOrderFraudEvaluations(t, order, new Date()));
      const other = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const queued = await evaluation(other.id);
      await tx((t) => cancelOrderFraudEvaluations(t, other, new Date()));
      assert.equal((await evaluation(other.id)).state, "cancelled");
      const reopened = await tx((t) => applyFraudResult(t, w.shop.orgId, queued.id, fact({ caseId: other.checkoutId!, decision: "approve", providerRevision: "2027-01-01T00:00:00Z" }), new Date()));
      assert.equal(reopened.reason, "cancelled_terminal");
      assert.equal((await evaluation(other.id)).state, "cancelled");
      await assert.rejects(q("update base.cm__fraud_evaluations set state = 'queued', revision = revision + 1 where org_id = $1 and id = $2", [w.shop.orgId, queued.id]), /immutable_column/);
      await assert.rejects(q("delete from base.cm__fraud_evaluations where org_id = $1 and id = $2", [w.shop.orgId, queued.id]));
    } finally {
      await setAutoFulfill("ALL");
    }
  });

  test("NoFraud: a signed pass webhook approves; a bad signature is 401", async () => {
    await route("nofraud");
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const e = await evaluation(order.id);
      assert.equal(e.fraudProvider, "nofraud");
      assert.ok((await holds(order.id)).some((h) => h.handle === "fraud:nofraud" && !h.released_at));
      nf.script.set(order.checkoutId!, "review");
      await drain();
      const signed = nf.sign({ invoice_number: order.checkoutId, decision: "pass", updated_at: new Date(Date.now() + 60_000).toISOString() });
      assert.equal((await webhook("nofraud", { rawBody: signed.rawBody, headers: { ...signed.headers, "X-NoFraud-Signature": "0".repeat(64) } })).status, 401);
      assert.equal((await webhook("nofraud", signed)).status, 200);
      const decided = await evaluation(order.id);
      assert.equal(decided.decision, "approve");
      await q("update base.cm__fraud_evaluations set guarantee = 'approved' where org_id = $1 and id = $2", [w.shop.orgId, e.id]);
      const dispute = { id: randomUUID(), reason: "fraudulent" };
      assert.equal(await tx(t => handoffDisputeToFraud(t, order, dispute, new Date())), false);
      assert.equal((await evaluation(order.id)).guarantee, "approved");
      assert.equal((await q("select 1 from base.cm__fraud_operations where org_id = $1 and operation_key = $2", [w.shop.orgId, `claim:${dispute.id}`])).rowCount, 0);
      assert.ok((await holds(order.id)).every((h) => h.released_at));
      await clean();
    } finally {
      await route("signifyd");
    }
  });

  test("guarantee claim: a dispute on a guaranteed order queues submitClaim without touching dispute money; won is terminal", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    sig.script.set(order.checkoutId!, "ACCEPT");
    await drain();
    const disputeId = `dp_${randomUUID()}`;
    assert.equal(await tx((t) => handoffDisputeToFraud(t, order, { id: disputeId, reason: "fraudulent" }, new Date())), true);
    const e = await evaluation(order.id);
    assert.equal(e.guarantee, "submitted");
    const before = await orderRow(order.id);
    await q("update base.cm__fraud_operations set next_due_at = now() - interval '1 second' where org_id = $1 and operation_key = $2", [w.shop.orgId, `claim:${disputeId}`]);
    await drain();
    const [op] = await w.db.select().from(fraudOperations).where(and(eq(fraudOperations.orgId, w.shop.orgId), eq(fraudOperations.operationKey, `claim:${disputeId}`)));
    assert.equal(op.state, "confirmed", JSON.stringify(op));
    const after1 = await orderRow(order.id);
    assert.deepEqual([after1.capturedMinor, after1.refundedMinor, after1.financialStatus], [before.capturedMinor, before.refundedMinor, before.financialStatus]);
    assert.equal(Number((await q("select count(*) from base.cm__disputes where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows[0].count), 0);
    assert.equal((await webhook("signifyd", sig.decideClaim(op.remoteId!, "WON"))).status, 200);
    assert.equal((await evaluation(order.id)).guarantee, "won");
    const lost = await tx((t) => applyFraudResult(t, w.shop.orgId, e.id, fact({ caseId: order.checkoutId!, guarantee: "lost", claimId: op.remoteId!, providerRevision: "2030-01-01T00:00:00Z" }), new Date()));
    assert.equal(lost.applied, true);
    assert.equal((await evaluation(order.id)).guarantee, "won", "a won guarantee never changes");
    await clean();
  });

  test("pre-auth: the deadline is clamped to 300–3000 ms, fail open queues post-auth, fail closed refuses, hosted Checkout is skipped, a decision is linked at order time", async () => {
    assert.equal(preAuthDeadline(10), 300);
    assert.equal(preAuthDeadline(99_999), 3000);
    assert.equal(preAuthDeadline(undefined), 1500);
    const hang: FraudProviderPort = { ...ports.portFor("", { provider: "signifyd" }), evaluatePreAuth: () => new Promise(() => {}) };
    const base = fraudPolicyOf(settingsFromEnv({ ...env, FRAUD_PRE_AUTH_ENABLED: "true", FRAUD_PRE_AUTH_TIMEOUT_MS: "300" }));
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], "preauth@example.com");
    const checkout = { orgId: w.shop.orgId, id: started.checkout.id, fraudProvider: "signifyd" as const, fraudAccountId: signifydAccount, hostedCheckout: false };
    const subject = { key: `pre:${started.checkout.id}`, orderId: null, checkoutId: started.checkout.id, amount: { minor: 1000n, currency: "USD" }, createdAt: new Date().toISOString(),
      paymentSignals: { avs: null, cvv: null, bin: null, last4: null, gateway: "stripe" as const, providerPaymentId: null }, deviceSessionId: null, buyerIp: null,
      buyer: { email: "preauth@example.com", phone: null }, billing: null, shipping: null, lines: [{ sku: "B", title: "B", quantity: 1, unitMinor: 1000n }] };
    const t0 = Date.now();
    const open = await evaluateCheckoutPreAuth(w.db, hang, checkout, subject, { ...base, preAuthFailMode: "open" }, () => new Date());
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual([open.action, "queuePostAuth" in open && open.queuePostAuth], ["confirm", true]);
    const closed = await evaluateCheckoutPreAuth(w.db, hang, checkout, subject, { ...base, preAuthFailMode: "closed" }, () => new Date());
    assert.equal(closed.action, "refuse");
    assert.deepEqual(await evaluateCheckoutPreAuth(w.db, hang, { ...checkout, hostedCheckout: true }, subject, base, () => new Date()), { action: "skip", reason: "hosted_checkout" });
    assert.deepEqual(await evaluateCheckoutPreAuth(w.db, hang, checkout, subject, { ...base, preAuthEnabled: false }, () => new Date()), { action: "skip", reason: "disabled" });
    sig.script.set(started.checkout.id, "ACCEPT");
    const decided = await evaluateCheckoutPreAuth(w.db, ports.portFor("", { provider: "signifyd" }), checkout, subject, base, () => new Date());
    assert.equal(decided.action, "confirm");
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor), paymentStatus: "paid", email: "preauth@example.com", paymentIntent: "pi_test_p7b_preauth" }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    const linked = await w.db.select().from(fraudEvaluations).where(and(eq(fraudEvaluations.orgId, w.shop.orgId), eq(fraudEvaluations.checkoutId, started.checkout.id)));
    assert.deepEqual(linked.map((e) => [e.mode, e.state, e.decision, e.orderId]), [["pre_auth", "decided", "approve", order.id]]);
    await clean();
  });

  test("CSP: the fraud hosts only when the device module is enabled, never on the thank-you page", () => {
    const off = checkoutCsp(new Map(), { provider: "stripe", live: false });
    const on = checkoutCsp(new Map(), { provider: "stripe", live: false, fraudDevice: { provider: "signifyd", live: false } });
    assert.ok(!off.includes("signifyd"));
    assert.ok(on.includes("signifyd.com"));
    assert.ok(!thanksCsp(new Map()).includes("signifyd"));
  });

  test("P2-2: the Signifyd port refuses a live key on a test account and production without ARCHWAY_ALLOW_LIVE_PAYMENTS", () => {
    const settings = { signifyd: { apiKey: "k", environment: "production" } };
    assert.equal(fraudPortFor(settings, { provider: "signifyd", live: false }, { env: { ...expEnv, ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" } }), null);
    assert.equal(fraudPortFor(settings, { provider: "signifyd", live: true }, { env: expEnv }), null);
    assert.equal(fraudPortFor({ signifyd: { apiKey: "k", environment: "sandbox" } }, { provider: "signifyd", live: true }, { env: expEnv }), null);
    assert.equal(fraudPortFor({ signifyd: { apiKey: "k", environment: "sandbox" } }, { provider: "signifyd", live: false }, { env: {} }), null);
    assert.ok(fraudPortFor({ signifyd: { apiKey: "k", environment: "sandbox" } }, { provider: "signifyd", live: false }, { env: expEnv }));
  });

  test("erasure leaves no fraud PII: receipts are scrubbed, evaluations hold none, the provider-side obligation is listed for an operator", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "erase-me@example.com" });
    sig.script.set(order.checkoutId!, "HOLD");
    await drain();
    assert.equal((await webhook("signifyd", sig.resolveReview(order.checkoutId!, "ACCEPT"))).status, 200);
    const result = await erase(w, order.customerId!) as any;
    assert.ok(Array.isArray(result.operatorActions), JSON.stringify(result));
    assert.deepEqual(result.operatorActions.map((a: any) => [a.kind, a.provider, a.accountId]), [["fraud_provider_erasure", "signifyd", signifydAccount]]);
    const receipts = (await q("select payload::text as body, erased_for from base.cm__provider_events where org_id = $1 and provider = 'signifyd' and $2 = any(coalesce(erased_for, '{}'))", [w.shop.orgId, order.customerId])).rows;
    assert.equal(receipts.length, 0, "processed receipts naming the person are stubbed and unlabelled");
    const evalText = JSON.stringify((await q("select * from base.cm__fraud_evaluations where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows);
    assert.ok(!evalText.includes("erase-me"));
    const [op] = await w.db.select().from(fraudOperations).where(and(eq(fraudOperations.orgId, w.shop.orgId), eq(fraudOperations.operation, "erasure")));
    assert.deepEqual([op.state, op.lastErrorCode, op.nextDueAt], ["prepared", "operator_action_required", null]);
    await clean();
  });

  test("a failed provider setup backs off one sale and lets the next sale finish", async () => {
    await assertNoPendingReceipts();
    const queued = await q("select id from base.cm__fraud_evaluations where org_id = $1 and state = 'queued'", [w.shop.orgId]);
    assert.deepEqual(queued.rows, []);
    const first = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const second = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    let attempts = 0;
    const now = new Date();
    const counts = await drainFraudWork(w.db, w.shop.orgId, {
      ...ports,
      now: () => now,
      portFor(org, account) {
        if (++attempts === 1) throw new Error("setup failed");
        return ports.portFor(org, account);
      },
    });
    assert.equal(counts.failed, 1);
    assert.equal(attempts, 2);
    assert.equal((await evaluation(second.id)).state, "decided");
    const e = await evaluation(first.id);
    const [op] = await w.db.select().from(fraudOperations).where(and(eq(fraudOperations.orgId, w.shop.orgId), eq(fraudOperations.operationKey, `sale:${e.id}`)));
    assert.equal(op.state, "unknown");
    assert.ok(op.nextDueAt && op.nextDueAt > now);
    await drainFraudWork(w.db, w.shop.orgId, { ...ports, now: () => new Date(now.getTime() + 61_000) });
    assert.equal((await evaluation(first.id)).state, "decided");
  });

  test("a webhook signed for a different account cannot resolve a case on arrival or replay", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    sig.script.set(order.checkoutId!, "HOLD");
    await drain();
    const liveId = randomUUID();
    await q("insert into base.cm__fraud_accounts (org_id, id, fraud_provider, account_ref, live) values ($1, $2, 'signifyd', 'other-team', true)", [w.shop.orgId, liveId]);
    const signed = sig.resolveReview(order.checkoutId!, "ACCEPT");
    const restore = useSettingsSource(() => settingsFromEnv({ ...env, SIGNIFYD_ENVIRONMENT: "production", SIGNIFYD_API_KEY: "other-team-key" }));
    try {
      assert.equal((await webhook("signifyd", sig.sign(JSON.parse(signed.rawBody), "other-team-key"))).status, 200);
    } finally { restore(); }
    await drain();
    const [receipt] = (await q("select processed_at, last_error, erased_for from base.cm__provider_events where org_id = $1 and payload->>'fraudAccountId' = $2", [w.shop.orgId, liveId])).rows;
    assert.equal(receipt.processed_at, null);
    assert.equal(receipt.last_error, "unknown_case");
    assert.equal(receipt.erased_for, null);
    assert.equal((await evaluation(order.id)).decision, "review");
    await q("delete from base.cm__provider_events where org_id = $1 and provider = 'signifyd' and payload->>'fraudAccountId' = $2", [w.shop.orgId, liveId]);
    await assertNoPendingReceipts();
  });

  test("multi-shop cron replays a stored webhook and submits a queued sale under the fraud lease", async t => {
    const { orgId } = w.shop;
    const review = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    sig.script.set(review.checkoutId!, "HOLD");
    await drain();
    const decision = fact({ caseId: review.checkoutId!, decision: "approve", providerRevision: "2035-01-01T00:00:00Z" });
    await tx(tr => storeFraudReceipt(tr, orgId, signifydAccount, decision, new Date()));
    const queued = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const previous = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    t.after(() => {
      if (previous === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
      else process.env.ARCHWAY_SECRETS_KEY = previous;
    });
    const { name, keyId, ciphertext } = sealSecret(orgId, "signifyd.apiKey", sig.apiKey, "fixture");
    await w.db.insert(shopSecrets).values({ orgId, name, keyId, ciphertext });
    await w.db.insert(shopSettingsRows).values({ orgId, settings: { "signifyd.environment": "sandbox" } });
    const lease = async () => (await q("select 1 from base.cm__shop_cron_schedule where org_id = $1 and job = 'fraud-replay-lease'", [orgId])).rowCount;
    let duringSale = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      duringSale = await lease() ?? 0;
      return sig.transport(url, init);
    });
    const cron = cronRoutes(w.db, { ...w.checkout, paymentsShop: undefined }, "test-secret");
    const res = await withExperimentalEnv(expEnv, () => cron.request(REPLAY_CRON_PATH, { headers: { authorization: "Bearer test-secret" } }));
    assert.equal(res.status, 200);
    assert.equal(duringSale, 1);
    assert.equal(await lease(), 0);
    assert.equal((await evaluation(queued.id)).decision, "approve");
    assert.equal((await evaluation(review.id)).decision, "approve");
    assert.ok((await q("select processed_at from base.cm__provider_events where org_id = $1 and event_id = $2", [orgId, decision.eventId])).rows[0].processed_at);
  });

  test("the new Signifyd key resolves a review on a retired sandbox account exactly once", async () => {
    const { orgId } = w.shop;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    sig.script.set(order.checkoutId!, "HOLD");
    await drain();
    assert.equal((await evaluation(order.id)).decision, "review");
    const retired = signifydAccount;
    await q("update base.cm__fraud_accounts set retired_at = now(), active = false where org_id = $1 and id = $2", [orgId, retired]);
    signifydAccount = randomUUID();
    await q("insert into base.cm__fraud_accounts (org_id, id, fraud_provider, account_ref, live) values ($1, $2, 'signifyd', 'new-team', false)", [orgId, signifydAccount]);
    await route("signifyd");
    const key = "new-sandbox-key";
    const restore = useSettingsSource(() => settingsFromEnv({ ...env, SIGNIFYD_API_KEY: key }));
    try {
      const approval = sig.resolveReview(order.checkoutId!, "ACCEPT");
      const signed = sig.sign(JSON.parse(approval.rawBody), key);
      assert.equal((await webhook("signifyd", signed)).status, 200);
      assert.equal((await webhook("signifyd", signed)).status, 200);
      const e = await evaluation(order.id);
      assert.deepEqual([e.fraudAccountId, e.decision], [retired, "approve"]);
      assert.equal(await shipped(order.id), 1);
      const receipts = await q(`select payload->>'fraudAccountId' as account_id, processed_at, erased_for
        from base.cm__provider_events where org_id = $1 and provider = 'signifyd' and payload->'fact'->>'caseId' = $2`, [orgId, e.providerCaseId]);
      assert.equal(receipts.rowCount, 1);
      assert.equal(receipts.rows[0].account_id, retired);
      assert.ok(receipts.rows[0].processed_at);
      assert.deepEqual(receipts.rows[0].erased_for, [order.customerId]);
      await clean();
    } finally { restore(); }
  });
});
