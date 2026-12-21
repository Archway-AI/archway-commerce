// The Payments check through its real routes: the cron route and the owner's run on one side, the findings list on the other, FakeStripe for Stripe.
// Each test places an order the way production does (a cart, a checkout, Stripe's completed event), then says what Stripe holds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkouts, inventoryLevels, orders, refunds } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { orderStatusRoutes } from "../customer/status.ts";
import { cronRoutes } from "../ops/cron.ts";
import { opsHealth } from "../ops/health.ts";
import { runDailyReconcile } from "../ops/reconcile-job.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { runReconcile, STALE_RUN_HOURS } from "./run.ts";
import type { RunResult } from "./run.ts";
import { amountText, describeFinding } from "./findings.ts";
import { syncFlags } from "./store.ts";

type Json = any;
const TAG = { archway_env: "test", archway_host: "archway.test" };
const tag = { env: "test", host: "archway.test" };
const nowSec = () => Math.floor(Date.now() / 1000);

describe("Payments check", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Json;
  /** One app per shop: a process serves the checkout of the one shop that holds its Stripe account. */
  const apps = new Map<string, Json>();
  let stripe: FakeStripe;
  let shop: Shop;
  let ownerKey: string;
  let counter = 0;

  const keys = new Map<string, { owner: string; agent: string }>();
  const call = async (orgId: string, key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res: Response = await apps.get(orgId)!.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID(), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : null) as Json };
  };
  /** The owner starts a check from the admin. */
  const runCheck = async (s: Shop = shop) => {
    const r = await call(s.orgId, keys.get(s.orgId)!.owner, "POST", "/payments-check/run", {});
    assert.equal(r.status, 200, r.text);
    return r.json.run as { status: string; opened: number; resolved: number; open: number; orders: number };
  };
  const list = async (s: Shop = shop, key = keys.get(s.orgId)!.owner) => (await call(s.orgId, key, "GET", "/payments-check")).json as Json;
  const findings = async (s: Shop = shop) => (await t.pool.query("select * from base.cm__reconcile_findings where org_id = $1 order by id", [s.orgId])).rows as Json[];
  const open = async (s: Shop = shop) => (await findings(s)).filter((f) => f.resolved_at === null);

  /** A paid order of `s`, placed now. Stripe holds its session and its charge, equal to the order, unless the test changes them. */
  async function place(s: Shop, over: { email?: string } = {}) {
    const n = ++counter;
    const a = apps.get(s.orgId)!;
    const c = await beginCheckout(a, s, stripe, [{ variant: s.A, quantity: 1 }], [], over.email);
    const paid = sessionObject({ checkoutId: c.checkout.id, orgId: s.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_pc_${n}`, email: over.email });
    assert.equal((await deliver(a, s.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
    await t.pool.query("update base.cm__orders set placed_at = now() where org_id = $1 and stripe_checkout_session_id = $2", [s.orgId, c.sessionId]);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, s.orgId), eq(orders.stripeCheckoutSessionId, c.sessionId)));
    const session = { ...paid, metadata: { ...paid.metadata, ...TAG }, status: "complete", created: nowSec() };
    const charge = { id: `ch_pc_${n}`, status: "succeeded", payment_intent: `pi_pc_${n}`, amount: Number(order.capturedMinor), amount_captured: Number(order.capturedMinor), amount_refunded: 0, currency: "cad", created: nowSec(), metadata: { org_id: s.orgId, ...TAG } };
    stripe.listedSessions.push(session);
    stripe.listedCharges.push(charge);
    return { order, session: session as Json, charge: charge as Json, checkoutId: c.checkout.id };
  }
  /** The shopper's order status page, through the real route and a signed link. */
  const statusPage = async (orderId: string) => {
    const secret = "status-page-secret-for-the-test-0123456789";
    const [o] = await t.db.select().from(orders).where(eq(orders.id, orderId));
    const link = new URL(orderStatusLink("https://shop.test", secret, o!));
    return new Hono().route("/", orderStatusRoutes(t.db, { secret, storefrontUrl: "https://shop.test", now: () => new Date() } as Json)).request(`${link.pathname}${link.search}`);
  };
  const setCharge = (charge: Json, patch: Json) => { stripe.listedCharges = stripe.listedCharges.map((c) => ((c as Json).id === charge.id ? { ...(c as Json), ...patch } : c)); };

  const appFor = async (orgId: string): Promise<Json> => createApp(t.db, fakeDeps(stripe, { paymentsShop: orgId }), {
    admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
  } as Json);

  before(async () => {
    setLogSink(() => {});
    t = await testDatabase("payc");
  });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    stripe = new FakeStripe();
    shop = await seedShop(t.db, { stockA: 20 });
    apps.set(shop.orgId, await appFor(shop.orgId));
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    keys.set(shop.orgId, {
      owner: (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key,
      agent: (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id })).key,
    });
    ownerKey = keys.get(shop.orgId)!.owner;
  });

  test("a matching order is no finding; the list says when the last check finished", async () => {
    await place(shop);
    const before = await list();
    assert.deepEqual([before.findings, before.openCount, before.lastCheck.finishedAt], [[], 0, null], "no check has run yet");
    const run = await runCheck();
    assert.deepEqual([run.status, run.orders, run.open], ["complete", 1, 0]);
    assert.deepEqual(await findings(), []);
    const after = await list();
    assert.equal(after.openCount, 0);
    assert.match(after.lastCheck.finishedAt, /^\d{4}-\d\d-\d\dT/);
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.equal(order.attentionReason, null, "a clean order is not flagged");
  });

  test("a refund Stripe has and Commerce lacks is a finding, and the order carries the review flag", async () => {
    const { order, charge } = await place(shop);
    setCharge(charge, { amount_refunded: 200 });
    stripe.refundsByCharge.set(charge.id, [{ id: "re_only_at_stripe", amount: 200, status: "succeeded" }]);
    const run = await runCheck();
    assert.equal(run.status, "complete");
    const kinds = (await open()).map((f) => f.kind);
    assert.ok(kinds.includes("refund_not_in_commerce"), kinds.join());
    const f = (await open()).find((x) => x.kind === "refund_not_in_commerce")!;
    assert.deepEqual([f.order_id, f.subject_ref, f.commerce_minor, f.stripe_minor, f.stripe_status], [order.id, "re_only_at_stripe", null, "200", "succeeded"]);
    const shown = (await list()).findings.find((x: Json) => x.kind === "refund_not_in_commerce");
    assert.equal(shown.orderNumber, order.number);
    assert.match(shown.message, /Stripe refunded 2\.00 CAD \(re_only_at_stripe\) on order #\d+ \(succeeded\)\. Commerce has no record of this refund\./);
    const [flagged] = await t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.match(flagged.attentionReason ?? "", /Payments check: \d+ differences? with Stripe/);
  });

  test("a refund Commerce booked that Stripe failed is a finding", async () => {
    const { order, charge } = await place(shop);
    const refund = await call(shop.orgId, ownerKey, "POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "late" });
    assert.ok(refund.status < 300, refund.text);
    const made = stripe.refundCalls[0]!;
    // Stripe now says that refund failed: the money did not go back, and Commerce still counts it.
    stripe.refundsByCharge.set(charge.id, [{ id: made.id, amount: 100, status: "failed" }]);
    await runCheck();
    const f = (await open()).find((x) => x.kind === "refund_status_differs" || x.kind === "refunded_total_differs");
    assert.ok(f, JSON.stringify((await open()).map((x) => x.kind)));
    const status = (await open()).find((x) => x.kind === "refund_status_differs");
    assert.deepEqual([status?.commerce_status, status?.stripe_status, status?.subject_ref], ["succeeded", "failed", made.id]);
  });

  test("a captured amount that is not Stripe's is a finding with both figures", async () => {
    const { order, charge } = await place(shop);
    setCharge(charge, { amount_captured: Number(order.capturedMinor) - 100 });
    await runCheck();
    const f = (await open()).find((x) => x.kind === "captured_differs")!;
    assert.ok(f);
    assert.deepEqual([f.commerce_minor, f.stripe_minor, f.subject_ref], [String(order.capturedMinor), String(order.capturedMinor - 100n), charge.id]);
    const shown = (await list()).findings.find((x: Json) => x.kind === "captured_differs");
    assert.deepEqual([shown.commerceAmount, shown.stripeAmount, shown.currency], [(Number(order.capturedMinor) / 100).toFixed(2), ((Number(order.capturedMinor) - 100) / 100).toFixed(2), "CAD"]);
  });

  test("a tax reversal Stripe Tax does not hold is a finding, and holding it later resolves it", async () => {
    const { order, charge, checkoutId } = await place(shop);
    // The sale was recorded at Stripe Tax from a calculation, and the refund of 100 was reversed there, as the sweep does.
    await t.db.update(checkouts).set({ taxCalculationId: "taxcalc_pc", taxTransactionId: "taxsale_pc" }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, checkoutId)));
    stripe.taxTransactionOverrides.set("taxsale_pc", { id: "taxsale_pc", type: "transaction", originalTransaction: null, currency: "cad", grossMinor: order.capturedMinor, taxMinor: order.taxMinor });
    const refund = await call(shop.orgId, ownerKey, "POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "late" });
    assert.ok(refund.status < 300, refund.text);
    const made = stripe.refundCalls[0]!;
    stripe.refundsByCharge.set(charge.id, [{ id: made.id, amount: 100, status: "succeeded" }]);
    setCharge(charge, { amount_refunded: 100 });
    await t.db.update(refunds).set({ taxReversalId: "taxrev_pc" }).where(and(eq(refunds.orgId, shop.orgId), eq(refunds.orderId, order.id)));
    stripe.taxTransactionOverrides.set("taxrev_pc", null);
    await runCheck();
    assert.deepEqual((await open()).map((f) => [f.kind, f.subject_ref]), [["tax_reversal_missing_at_stripe", "taxrev_pc"]]);
    assert.match((await list()).findings[0].message, /Stripe Tax/);

    stripe.taxTransactionOverrides.set("taxrev_pc", { id: "taxrev_pc", type: "reversal", originalTransaction: "taxsale_pc", currency: "cad", grossMinor: -100n, taxMinor: 0n });
    await runCheck();
    assert.deepEqual(await open(), []);
  });

  test("a finding resolves when a later run finds the two sides equal; the row stays, the flag goes", async () => {
    const { order, charge } = await place(shop);
    setCharge(charge, { amount_captured: Number(order.capturedMinor) - 100 });
    await runCheck();
    const [first] = await open();
    assert.ok(first);
    setCharge(charge, { amount_captured: Number(order.capturedMinor) });
    const run = await runCheck();
    assert.deepEqual([run.resolved, run.open], [1, 0]);
    const all = await findings();
    assert.equal(all.length, 1, "history is kept");
    assert.equal(all[0].id, first.id);
    assert.ok(all[0].resolved_at, "resolved");
    assert.deepEqual([all[0].first_seen_at, all[0].last_seen_at <= all[0].resolved_at], [first.first_seen_at, true]);
    assert.equal((await list()).openCount, 0);
    const [after] = await t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(after.attentionReason, null);
    // A row is never deleted.
    await assert.rejects(t.pool.query("delete from base.cm__reconcile_findings where org_id = $1", [shop.orgId]), /never deleted/);
    // The same difference coming back is a new row, and the history keeps the old one.
    setCharge(charge, { amount_captured: Number(order.capturedMinor) - 100 });
    await runCheck();
    const again = await findings();
    assert.deepEqual([again.length, again.filter((f) => f.resolved_at === null).length], [2, 1]);
  });

  test("a run twice over the same data gives the same findings", async () => {
    const { order, charge } = await place(shop);
    setCharge(charge, { amount_captured: Number(order.capturedMinor) - 100 });
    stripe.listedSessions.push({ ...(stripe.listedSessions[0] as Json), id: "cs_nobody_owns", payment_intent: "pi_nobody", created: nowSec() });
    const one = await runCheck();
    const rows1 = await findings();
    const two = await runCheck();
    const rows2 = await findings();
    assert.equal(one.status, "complete");
    assert.deepEqual([two.opened, two.resolved], [0, 0]);
    assert.deepEqual(rows2.map((f) => [f.id, f.identity, f.first_seen_at, f.first_run_id]), rows1.map((f) => [f.id, f.identity, f.first_seen_at, f.first_run_id]));
    assert.ok(rows2.every((f) => f.last_run_id !== f.first_run_id), "each finding was seen again by the second run");
    assert.deepEqual(rows2.map((f) => f.kind).sort(), ["captured_differs", "payment_without_order"]);
    const [flagged] = await t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(flagged.attentionReason?.split("; ").filter((s) => s.startsWith("Payments check: ")).length, 1, "the flag is written once");
  });

  test("two shops are separate: each run, list and flag stays with its own shop", async () => {
    const other = await seedShop(t.db, { stockA: 20 });
    keys.set(other.orgId, {
      owner: (await createKey(t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other Owner" })).key,
      agent: (await createKey(t.db, { orgId: other.orgId, kind: "agent", display: "Other Agent", onBehalfOf: (await createKey(t.db, { orgId: other.orgId, kind: "person", role: "staff", display: "Other Staff" })).id })).key,
    });
    apps.set(other.orgId, await appFor(other.orgId));
    const mine = await place(shop);
    const theirs = await place(other);
    setCharge(mine.charge, { amount_captured: Number(mine.order.capturedMinor) - 100 });
    await runCheck(shop);
    await runCheck(other);
    assert.equal((await open(shop)).length, 1);
    assert.equal((await open(other)).length, 0);
    assert.deepEqual((await list(other)).findings, []);
    assert.equal((await list(shop)).findings.length, 1);
    const [theirOrder] = await t.db.select().from(orders).where(eq(orders.id, theirs.order.id));
    assert.equal(theirOrder.attentionReason, null);
    // Reading the other shop's list with this shop's key is refused.
    const crossed = (await apps.get(other.orgId)!.request(`/admin/v1/orgs/${other.orgId}/payments-check`, { headers: { authorization: `Bearer ${keys.get(shop.orgId)!.owner}` } })).status;
    assert.ok(crossed === 401 || crossed === 403, `a key of one shop does not open the other's list (got ${crossed})`);
  });

  test("an agent key without customer_pii reads the findings, and none of them holds personal data", async () => {
    const { order, charge } = await place(shop, { email: "ada.lovelace@example.com" });
    setCharge(charge, { amount_captured: Number(order.capturedMinor) - 100 });
    await runCheck();
    const asAgent = await call(shop.orgId, keys.get(shop.orgId)!.agent, "GET", "/payments-check");
    assert.equal(asAgent.status, 200, asAgent.text);
    assert.equal(asAgent.json.findings.length, 1);
    assert.match(asAgent.json.findings[0].message, new RegExp(`order #${order.number}`));
    for (const personal of ["ada.lovelace", "Ada Lovelace", "Lovelace", "1 Main St", "Toronto", "+1416"]) assert.ok(!asAgent.text.includes(personal), `${personal} is in the agent's answer`);
    // What the list shows is the same for the agent and the owner: it is made of kinds, ids and figures.
    const asOwner = await call(shop.orgId, ownerKey, "GET", "/payments-check");
    assert.deepEqual(asAgent.json.findings, asOwner.json.findings);
    // Only an owner starts a run, so the row's "owner" is true: an agent key and a staff key are refused, and the run row says who started it.
    const staff = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff 2" })).key;
    for (const key of [keys.get(shop.orgId)!.agent, staff]) {
      const refused = await call(shop.orgId, key, "POST", "/payments-check/run", {});
      assert.equal(refused.status, 403, refused.text);
      assert.match(refused.text, /owner_only|Only an owner/);
    }
    assert.equal((await t.pool.query("select count(*)::int as n from base.cm__reconcile_runs where org_id = $1 and started_by = 'owner'", [shop.orgId])).rows[0].n, 1, "only the owner's own run above");
  });

  test("an agent key without customer_pii is not shown a checkout session id: it opens the buyer's receipt", async () => {
    const { session } = await place(shop);
    stripe.listedSessions.push({ ...session, id: "cs_live_a1B2c3D4e5F6g7H8", payment_intent: "pi_pc_nobody_cs", created: nowSec() });
    await runCheck();
    const f = (await open()).find((x) => x.kind === "payment_without_order");
    assert.equal(f?.subject_ref, "cs_live_a1B2c3D4e5F6g7H8", "the finding names the session Stripe lists");
    const asOwner = await call(shop.orgId, ownerKey, "GET", "/payments-check");
    assert.match(asOwner.text, /cs_live_a1B2c3D4e5F6g7H8/, "the owner is shown the session id");
    const asAgent = await call(shop.orgId, keys.get(shop.orgId)!.agent, "GET", "/payments-check");
    assert.equal(asAgent.status, 200, asAgent.text);
    assert.doesNotMatch(asAgent.text, /cs_live_/, "the agent's answer holds a checkout session id, in a field or in the message");
  });

  test("the cron route runs the same check, and a run repeated by the owner replays", async () => {
    const { order, charge } = await place(shop);
    setCharge(charge, { amount_captured: Number(order.capturedMinor) - 100 });
    const cron = new Hono().route("/", cronRoutes(t.db, fakeDeps(stripe, { paymentsShop: shop.orgId }), "s3cret"));
    const res = await cron.request("/internal/cron/reconcile-stripe", { headers: { authorization: "Bearer s3cret" } });
    assert.deepEqual(await res.json(), { shops: 1, skipped: 0, differences: 1, failed: 0, unfinished: 0, noStripe: 0 });
    assert.equal((await open()).length, 1);
    // The owner's run with the same idempotency key is the same answer, and Stripe is not asked again.
    const key = randomUUID();
    const a = await call(shop.orgId, ownerKey, "POST", "/payments-check/run", {}, { "idempotency-key": key });
    const asked = stripe.listCalls.sessions;
    const b = await call(shop.orgId, ownerKey, "POST", "/payments-check/run", {}, { "idempotency-key": key });
    assert.deepEqual([a.status, b.status, b.json.run.runId], [200, 200, a.json.run.runId]);
    assert.equal(stripe.listCalls.sessions, asked);
  });

  test("a run that uses its time budget stops with its cursor, and the next call carries on and finishes", async () => {
    for (let i = 0; i < 3; i++) await place(shop);
    setCharge(stripe.listedCharges[1], { amount_captured: 1 });
    // A clock that has already passed the budget: the call stops before it reads anything.
    const first = await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 0, maxMs: -1 });
    assert.deepEqual([first.status, first.orders], ["running", 0]);
    const [row] = (await t.pool.query("select status, cursor, leased_until from base.cm__reconcile_runs where org_id = $1", [shop.orgId])).rows;
    assert.deepEqual([row.status, row.cursor.phase, row.leased_until], ["running", "sessions", null]);
    // Stopping on purpose frees the run, so the next call takes it up where it was.
    const second = await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 0 });
    assert.equal(second.runId, first.runId);
    assert.deepEqual([second.status, second.orders, second.open], ["complete", 3, 1]);
    assert.equal((await t.pool.query("select count(*)::int as n from base.cm__reconcile_runs where org_id = $1", [shop.orgId])).rows[0].n, 1);
    // A call that finds the run leased to another call does nothing.
    await t.pool.query("insert into base.cm__reconcile_runs (org_id, id, since_at, until_at, environment, sessions, charges, orders, difference_count, status, leased_until) values ($1, $2, now(), now(), 'test', 0, 0, 0, 0, 'running', now() + interval '5 minutes')", [shop.orgId, randomUUIDv7()]);
    assert.equal((await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 0 })).status, "busy");
  });

  test("a rate-limit answer is waited out and then the read is tried again", async () => {
    const { charge } = await place(shop);
    const waits: number[] = [];
    let limited = 2;
    const real = stripe.listRefunds.bind(stripe);
    stripe.listRefunds = (async function* (params: Json) {
      if (limited-- > 0) throw Object.assign(new Error("Too many requests"), { statusCode: 429, type: "StripeRateLimitError" });
      yield* real(params);
    }) as unknown as FakeStripe["listRefunds"];
    const run = await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 7, sleep: async (ms) => { waits.push(ms); } });
    assert.equal(run.status, "complete");
    assert.deepEqual(waits.filter((w) => w >= 1000), [1000, 2000], "one second, then two");
    assert.ok(waits.includes(7), "the pace between orders");
    assert.equal(charge.id.startsWith("ch_pc_"), true);
  });

  test("an order Stripe could not be read for keeps what is open on it, and the run is failed, not clean", async () => {
    const { order, charge } = await place(shop);
    setCharge(charge, { amount_captured: Number(order.capturedMinor) - 100 });
    await runCheck();
    assert.equal((await open()).length, 1);
    stripe.failRetrieve = true;
    const run = await call(shop.orgId, ownerKey, "POST", "/payments-check/run", {});
    assert.equal(run.json.run.status, "failed");
    assert.equal((await open()).length, 1, "nothing was said about the order, so its finding stays");
    const health = (await t.pool.query("select status from base.cm__reconcile_runs where org_id = $1 order by ran_at desc limit 1", [shop.orgId])).rows[0];
    assert.equal(health.status, "failed");
  });

  test("a payment paid back in full is not a finding, and a charge's finding resolves once an order holds that charge", async () => {
    const { session } = await place(shop);
    const refunded = { id: "ch_pc_refunded", status: "succeeded", payment_intent: "pi_pc_gone", amount: 900, amount_captured: 900, amount_refunded: 900, currency: "cad", created: nowSec(), metadata: { org_id: shop.orgId, ...TAG } };
    const open_ = { id: "ch_pc_open", status: "succeeded", payment_intent: "pi_pc_open", amount: 700, amount_captured: 700, amount_refunded: 0, currency: "cad", created: nowSec(), metadata: { org_id: shop.orgId, ...TAG } };
    stripe.listedSessions.push({ ...session, id: "cs_pc_refunded", payment_intent: "pi_pc_gone", amount_total: 900 });
    stripe.listedCharges.push(refunded, open_);
    await runCheck();
    assert.deepEqual((await open()).map((f) => [f.kind, f.subject_ref]), [["payment_without_order", "ch_pc_open"]], "the paid-back session and charge hold no money");
    // The charge's order arrives after the charge has left the window: the order holds its charge id.
    stripe.listedCharges = stripe.listedCharges.filter((c) => (c as Json).id !== "ch_pc_open");
    await t.pool.query("update base.cm__orders set stripe_charge_id = 'ch_pc_open' where org_id = $1 and stripe_checkout_session_id = $2", [shop.orgId, session.id]);
    await runCheck();
    assert.deepEqual((await open()).filter((f) => f.subject_ref === "ch_pc_open"), []);
    assert.equal((await findings()).filter((f) => f.subject_ref === "ch_pc_open").length, 1, "kept, resolved");
  });

  test("a run still going long after it began is given up, and a new run starts from the top", async () => {
    await place(shop);
    const first = await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 0, maxMs: -1 });
    assert.equal(first.status, "running");
    const later = await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 0, now: new Date(Date.now() + (STALE_RUN_HOURS + 1) * 3600_000) });
    assert.notEqual(later.runId, first.runId);
    const rows = (await t.pool.query("select id, status from base.cm__reconcile_runs where org_id = $1 order by ran_at", [shop.orgId])).rows;
    assert.deepEqual(rows.map((r) => r.status), ["failed", "complete"], "the old run is closed as failed and the new one finished");
  });

  test("a payment Stripe has and no order owns is a finding that resolves once the order exists", async () => {
    // The shopper paid and Stripe lists the session, but the webhook that makes the order has not arrived.
    const c = await beginCheckout(apps.get(shop.orgId)!, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const paid = sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: "pi_pc_late" });
    stripe.listedSessions.push({ ...paid, metadata: { ...paid.metadata, ...TAG }, status: "complete", created: nowSec() });
    await runCheck();
    const f = (await open()).find((x) => x.kind === "payment_without_order")!;
    assert.deepEqual([f.order_id, f.subject_ref, f.stripe_minor, f.currency], [null, c.sessionId, String(c.checkout.totalMinor), "CAD"]);
    assert.match((await list()).findings.find((x: Json) => x.stripeId === c.sessionId).message, /^Stripe took a payment of \d+\.\d\d CAD \(cs_test_.*\)\. Commerce has no order for it\.$/);
    // The webhook arrives. The next run finds the session owned by an order that matches it.
    assert.equal((await deliver(apps.get(shop.orgId)!, shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
    await t.pool.query("update base.cm__orders set placed_at = now() where org_id = $1 and stripe_checkout_session_id = $2", [shop.orgId, c.sessionId]);
    const run = await runCheck();
    assert.deepEqual([run.resolved, run.open], [1, 0]);
    assert.equal((await findings()).length, 1, "the finding is kept, resolved");
  });

  // ---- RECON2: the fix round after the review of PR #55 ------------------------------------------------------

  test("B1: a segment another writer adds to attention_reason while the flag is written is kept, and the order's version does not move", async () => {
    const { order, charge } = await place(shop);
    setCharge(charge, { amount_captured: 1 });
    await runCheck();
    await t.pool.query("update base.cm__orders set attention_reason = null where id = $1", [order.id]);
    const before = (await t.pool.query("select version, updated_at from base.cm__orders where id = $1", [order.id])).rows[0];
    const other = "Refund re_x failed on cancelled order: has to be returned by hand";
    // The other writer (a webhook) holds the order's row lock, reads, and has not yet written. The flag write must wait for it.
    const writer = await t.pool.connect();
    try {
      await writer.query("begin");
      const { rows: [seen] } = await writer.query("select attention_reason from base.cm__orders where id = $1 for update", [order.id]);
      const flag = syncFlags(t.db, shop.orgId, [order.id]);
      const early = await Promise.race([flag.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), 400))]);
      assert.equal(early, "waiting", "the flag write waits for the order's lock");
      await writer.query("update base.cm__orders set attention_reason = $2 where id = $1", [order.id, seen.attention_reason ? `${seen.attention_reason}; ${other}` : other]);
      await writer.query("commit");
    } finally { writer.release(); }
    assert.equal(await Promise.resolve(syncFlags(t.db, shop.orgId, [order.id])).then(() => "ok"), "ok");
    const after = (await t.pool.query("select attention_reason, version, updated_at from base.cm__orders where id = $1", [order.id])).rows[0];
    assert.ok(after.attention_reason.includes(other), after.attention_reason);
    assert.match(after.attention_reason, /Payments check: 1 difference with Stripe/);
    assert.deepEqual([after.version, +after.updated_at], [before.version, +before.updated_at], "an open admin edit is not refused because of the flag");
  });

  test("B1: the flag is not a reason the shopper is told 'we are reviewing this order'; another reason still is", async () => {
    const { order, charge } = await place(shop);
    setCharge(charge, { amount_captured: 1 });
    await runCheck();
    const [flagged] = await t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.match(flagged.attentionReason ?? "", /^Payments check: /);
    assert.equal(flagged.version, order.version, "the flag leaves the order's version alone");
    const status = async () => {
      const res = await statusPage(order.id);
      assert.equal(res.status, 200);
      return res.text();
    };
    assert.doesNotMatch(await status(), /We are reviewing this order/);
    await t.pool.query("update base.cm__orders set attention_reason = attention_reason || '; Dispute dp_1 lost' where id = $1", [order.id]);
    assert.match(await status(), /We are reviewing this order/);
  });

  test("a check too large for one call is carried on by the next calls until it finishes, and every order of the window is compared", async () => {
    const N = 22;
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.orgId, shop.orgId));
    const placed = [];
    for (let i = 0; i < N; i++) placed.push(await place(shop));
    // Only the last order differs: a check that never reaches the end of the window would never see it.
    setCharge(placed[N - 1]!.charge, { amount_captured: 1 });
    const day = 24 * 3600_000;
    const start = Date.now();
    const budgetMs = 300;
    let clockMs = start;
    const calls: RunResult[] = [];
    for (let elapsedDays = 0; elapsedDays < 40 && calls.at(-1)?.status !== "complete"; elapsedDays++) {
      calls.push(await runReconcile(t.db, {
        orgId: shop.orgId, stripe, tag, now: new Date(start + elapsedDays * day),
        paceMs: budgetMs + 1, maxMs: budgetMs,
        clock: () => clockMs,
        sleep: async (ms) => { clockMs += ms; },
      }));
    }
    const statuses = calls.map((call) => call.status);
    assert.equal(statuses.at(-1), "complete", statuses.join());
    assert.ok(statuses.length >= 2 && statuses.slice(0, -1).every((status) => status === "running"), `one call was not enough, and none was lost: ${statuses.join()}`);
    const first = calls[0]!;
    assert.ok(first.orders > 0 && first.orders < N, "the first call compares some orders and leaves the rest for later");
    const runs = (await t.pool.query("select status, orders from base.cm__reconcile_runs where org_id = $1", [shop.orgId])).rows;
    assert.deepEqual(runs.map((r) => [r.status, r.orders]), [["complete", N]], "one run, and it compared every order");
    assert.deepEqual((await open()).map((f) => f.order_id), [placed[N - 1]!.order.id], "the order at the end of the window was compared");
  });

  test("a run whose cursor stays where it was over three calls is given up as failed, and the next call starts a new one", async () => {
    await place(shop);
    const dead = randomUUIDv7();
    const cursor = { phase: "orders", after: null, fails: 0, counted: { sessions: 0, charges: 0, orders: 0 }, mark: { phase: "orders", after: null }, stalls: 2 };
    await t.pool.query("insert into base.cm__reconcile_runs (org_id, id, since_at, until_at, environment, sessions, charges, orders, difference_count, status, cursor, leased_until) values ($1, $2, now() - interval '2 day', now(), 'test', 0, 0, 0, 0, 'running', $3, date_trunc('milliseconds', now() - interval '1 minute'))", [shop.orgId, dead, JSON.stringify(cursor)]);
    const run = await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 0 });
    assert.notEqual(run.runId, dead);
    assert.equal(run.status, "complete");
    assert.equal((await t.pool.query("select status from base.cm__reconcile_runs where id = $1", [dead])).rows[0].status, "failed");
  });

  test("db: the orders index is its own concurrent, no-transaction file, and the run finds orders through it", async () => {
    const read = (f: string) => readFileSync(new URL(`../../db/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(read("0600_reconcile_findings.sql").replace(/--.*$/gm, ""), /cm__orders_updated_ix/, "0600 builds no orders index inside its transaction");
    const file = read("0601_orders_updated_index.sql");
    assert.match(file.split("\n")[0]!, /^-- migrate: no-transaction/);
    assert.match(file, /CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_updated_ix ON base\.cm__orders \(org_id, updated_at\)/);
    const { rows } = await t.pool.query("select i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'cm__orders_updated_ix' and c.relnamespace = 'base'::regnamespace");
    assert.deepEqual(rows, [{ indisvalid: true }]);
  });

  test("an orphan charge whose payment is later paid back in full at Stripe resolves", async () => {
    const { session } = await place(shop);
    const orphan = { id: "ch_pc_orphan", status: "succeeded", payment_intent: "pi_pc_orphan", amount: 900, amount_captured: 900, amount_refunded: 0, currency: "cad", created: nowSec(), metadata: { org_id: shop.orgId, ...TAG } };
    stripe.listedCharges.push(orphan);
    await runCheck();
    assert.deepEqual((await open()).map((f) => [f.kind, f.subject_ref]), [["payment_without_order", "ch_pc_orphan"]]);
    setCharge(orphan, { amount_refunded: 900 });
    await t.pool.query("update base.cm__reconcile_runs set status = 'complete'");
    const run = await runCheck();
    assert.deepEqual([run.resolved, run.open], [1, 0]);
    assert.deepEqual(await open(), []);
    assert.ok(session);
  });

  test("one payment that no order owns is listed once, not as a session and as a charge", async () => {
    const { session } = await place(shop);
    stripe.listedSessions.push({ ...session, id: "cs_pc_unpaired", payment_intent: "pi_pc_unpaired", amount_total: 900 });
    stripe.listedCharges.push({ id: "ch_pc_unpaired", status: "succeeded", payment_intent: "pi_pc_unpaired", amount: 900, amount_captured: 900, amount_refunded: 0, currency: "cad", created: nowSec(), metadata: { org_id: shop.orgId, ...TAG } });
    // A payment with a charge only (no session in the window) is still found.
    stripe.listedCharges.push({ id: "ch_pc_alone", status: "succeeded", payment_intent: "pi_pc_alone", amount: 500, amount_captured: 500, amount_refunded: 0, currency: "cad", created: nowSec(), metadata: { org_id: shop.orgId, ...TAG } });
    await runCheck();
    assert.deepEqual((await open()).map((f) => f.subject_ref).sort(), ["ch_pc_alone", "cs_pc_unpaired"]);
    assert.equal((await list()).openCount, 2);
  });

  describe("RECON3: what the first version could not see", () => {
    /** An order placed a month ago and not touched since: it is in none of the window's own phases. */
    const makeOld = async (orderId: string, days = 30) => {
      await t.pool.query("update base.cm__orders set placed_at = now() - $3 * interval '1 day', updated_at = now() - $3 * interval '1 day', created_at = now() - $3 * interval '1 day' where org_id = $1 and id = $2", [shop.orgId, orderId, days]);
    };
    const oldCharge = (charge: Json, days = 30) => setCharge(charge, { created: nowSec() - days * 86400 });
    const dispute = (over: Json) => ({ id: "dp_pc_1", object: "dispute", amount: 300, status: "needs_response", currency: "cad", created: nowSec(), ...over });

    test("a. a refund made in the Stripe Dashboard today on an order from last month is found", async () => {
      const { order, charge } = await place(shop);
      await makeOld(order.id);
      oldCharge(charge);
      setCharge(charge, { amount_refunded: 200 });
      stripe.refundsByCharge.set(charge.id, [{ id: "re_dashboard_1", amount: 200, status: "succeeded", created: nowSec() - 120 }]);
      const run = await runCheck();
      assert.equal(run.status, "complete");
      assert.deepEqual((await open()).filter((f) => f.kind === "refund_not_in_commerce").map((f) => [f.subject_ref, f.order_id]), [["re_dashboard_1", order.id]]);
      assert.ok(stripe.refundListCalls.includes(""), "the run asked Stripe for the window's refunds, not only for the charges it already knew");
    });

    test("a. a dispute opened today on an order from last month is found", async () => {
      const { order, charge } = await place(shop);
      await makeOld(order.id);
      oldCharge(charge);
      stripe.listedDisputes.push(dispute({ charge: charge.id, payment_intent: charge.payment_intent }));
      await runCheck();
      assert.deepEqual((await open()).map((f) => [f.kind, f.subject_ref, f.order_id]), [["dispute_not_in_commerce", "dp_pc_1", order.id]]);
    });

    test("a. the refunds asked for are the window's own: one made ten days ago on an old order is not looked for", async () => {
      const { order, charge } = await place(shop);
      await makeOld(order.id);
      oldCharge(charge);
      stripe.refundsByCharge.set(charge.id, [{ id: "re_ten_days_ago", amount: 100, status: "succeeded", created: nowSec() - 10 * 86400 }]);
      setCharge(charge, { amount_refunded: 100 });
      const run = await runCheck();
      assert.deepEqual([run.orders, (await open()).length], [0, 0]);
    });

    test("a. a Dashboard refund Commerce has already booked is not a finding", async () => {
      const { order, charge } = await place(shop);
      assert.ok((await call(shop.orgId, ownerKey, "POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "late" })).status < 300);
      stripe.refundsByCharge.set(charge.id, [{ id: stripe.refundCalls[0]!.id, amount: 100, status: "succeeded", created: nowSec() - 60 }]);
      setCharge(charge, { amount_refunded: 100 });
      await makeOld(order.id);
      oldCharge(charge);
      await runCheck();
      assert.deepEqual(await open(), []);
    });

    /** An order that was not made by a Stripe checkout and later took a Stripe payment for an edit. */
    const editOnlyOrder = async (intent: string, paid: bigint) => {
      const { order, charge } = await place(shop);
      stripe.listedSessions = stripe.listedSessions.filter((s) => (s as Json).id !== order.stripeCheckoutSessionId);
      stripe.listedCharges = stripe.listedCharges.filter((c) => (c as Json).id !== charge.id);
      await t.pool.query("update base.cm__orders set stripe_checkout_session_id = $3, stripe_payment_intent_id = null, stripe_charge_id = null where org_id = $1 and id = $2", [shop.orgId, order.id, `manual:${randomUUID()}`]);
      await t.pool.query("insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, provider, stripe_object_id, provider_event_id) values ($1, $2, $3, 'sale', 'succeeded', $4, 'CAD', 'stripe', $5, $6)",
        [shop.orgId, randomUUIDv7(), order.id, paid, intent, `evt_${randomUUID()}`]);
      const edit = { id: `ch_edit_${intent}`, status: "succeeded", payment_intent: intent, amount: Number(paid), amount_captured: Number(paid), amount_refunded: 0, currency: "cad", created: nowSec(), metadata: { org_id: shop.orgId, ...TAG } };
      stripe.listedCharges.push(edit);
      return { order, edit };
    };

    test("c. an order with no Stripe checkout that took a Stripe payment for an edit is compared, and is not accused of a missing session", async () => {
      const { order, edit } = await editOnlyOrder("pi_edit_c1", 700n);
      stripe.refundsByCharge.set(edit.id, [{ id: "re_edit_c1", amount: 200, status: "succeeded", created: nowSec() }]);
      setCharge(edit, { amount_refunded: 200 });
      const run = await runCheck();
      assert.equal(run.orders, 1, "the order was read");
      assert.deepEqual((await open()).filter((f) => f.kind === "refund_not_in_commerce").map((f) => [f.subject_ref, f.order_id]), [["re_edit_c1", order.id]]);
      assert.equal((await open()).some((f) => f.kind === "order_without_stripe_payment"), false, "no session was expected of this order");
    });

    test("c. the same order with nothing wrong at Stripe is clean", async () => {
      await editOnlyOrder("pi_edit_c2", 700n);
      const run = await runCheck();
      assert.deepEqual([run.orders, (await open()).length], [1, 0]);
    });

    test("d. a webhook that books the refund while the check is waiting on Stripe leaves no finding", async () => {
      const { order, charge } = await place(shop);
      stripe.refundsByCharge.set(charge.id, [{ id: "re_race_1", amount: 200, status: "succeeded", created: nowSec() }]);
      setCharge(charge, { amount_refunded: 200 });
      let landed = false;
      const sleep = async () => {
        if (landed) return;
        landed = true;
        await t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, stripe_refund_id, status) values ($1, $2, $3, 200, 're_race_1', 'succeeded')", [shop.orgId, randomUUIDv7(), order.id]);
        await t.pool.query("update base.cm__orders set refunded_minor = 200 where org_id = $1 and id = $2", [shop.orgId, order.id]);
      };
      const run = await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 1, sleep });
      assert.equal(landed, true);
      assert.equal(run.status, "complete");
      assert.deepEqual([(await findings()).length, run.opened], [0, 0], "nothing was written for a difference that was already gone");
      const [after] = await t.db.select().from(orders).where(eq(orders.id, order.id));
      assert.equal(after!.attentionReason, null);
    });

    test("d. a difference that is still there when the order is read again is kept", async () => {
      const { charge } = await place(shop);
      stripe.refundsByCharge.set(charge.id, [{ id: "re_stays_1", amount: 200, status: "succeeded", created: nowSec() }]);
      setCharge(charge, { amount_refunded: 200 });
      await runReconcile(t.db, { orgId: shop.orgId, stripe, tag, paceMs: 1, sleep: async () => {} });
      assert.ok((await open()).some((f) => f.kind === "refund_not_in_commerce" && f.subject_ref === "re_stays_1"));
    });

    test("e. an orphan payment of an order edit resolves once an order books it, though it has left the window", async () => {
      const { order } = await place(shop);
      stripe.listedSessions.push({ ...(stripe.listedSessions[0] as Json), id: "cs_edit_orphan", payment_intent: "pi_edit_e1", amount_total: 700, metadata: { org_id: shop.orgId, order_edit_id: randomUUIDv7(), ...TAG } });
      stripe.listedCharges.push({ id: "ch_edit_orphan", status: "succeeded", payment_intent: "pi_edit_e2", amount: 400, amount_captured: 400, amount_refunded: 0, currency: "cad", created: nowSec(), metadata: { org_id: shop.orgId, ...TAG } });
      await runCheck();
      assert.deepEqual((await open()).map((f) => f.subject_ref).sort(), ["ch_edit_orphan", "cs_edit_orphan"]);
      // The payments are booked on the order (as an edit's payment is), and Stripe's lists no longer show them (they are older than the window).
      for (const [intent, amount] of [["pi_edit_e1", 700], ["pi_edit_e2", 400]] as const) {
        await t.pool.query("insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, provider, stripe_object_id, provider_event_id) values ($1, $2, $3, 'sale', 'succeeded', $4, 'CAD', 'stripe', $5, $6)",
          [shop.orgId, randomUUIDv7(), order.id, amount, intent, `evt_${randomUUID()}`]);
      }
      stripe.listedSessions = stripe.listedSessions.filter((s) => (s as Json).id !== "cs_edit_orphan");
      stripe.listedCharges = stripe.listedCharges.filter((c) => (c as Json).id !== "ch_edit_orphan");
      await runCheck();
      assert.deepEqual((await open()).filter((f) => f.order_id === null), [], "both orphan findings are closed");
    });

    describe("tax_reversal_differs only on the cases the check can model", () => {
      /** A taxed sale at Stripe Tax and one succeeded refund of 100 whose reversal Stripe Tax holds for 150 (so the figures differ). */
      const taxedRefund = async () => {
        const { order, charge, checkoutId } = await place(shop);
        await t.db.update(checkouts).set({ taxCalculationId: "taxcalc_x", taxTransactionId: "taxsale_x" }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, checkoutId)));
        stripe.taxTransactionOverrides.set("taxsale_x", { id: "taxsale_x", type: "transaction", originalTransaction: null, currency: "cad", grossMinor: order.capturedMinor, taxMinor: order.taxMinor });
        assert.ok((await call(shop.orgId, ownerKey, "POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "late" })).status < 300);
        const made = stripe.refundCalls[0]!;
        stripe.refundsByCharge.set(charge.id, [{ id: made.id, amount: 100, status: "succeeded", created: nowSec() }]);
        setCharge(charge, { amount_refunded: 100 });
        const [row] = await t.db.select().from(refunds).where(and(eq(refunds.orgId, shop.orgId), eq(refunds.orderId, order.id)));
        await t.db.update(refunds).set({ taxReversalId: "taxrev_x" }).where(and(eq(refunds.orgId, shop.orgId), eq(refunds.id, row!.id)));
        stripe.taxTransactionOverrides.set("taxrev_x", { id: "taxrev_x", type: "reversal", originalTransaction: "taxsale_x", currency: "cad", grossMinor: -150n, taxMinor: 0n });
        return { order, refundId: row!.id };
      };

      test("a flat refund whose reversal has another amount is still a finding", async () => {
        await taxedRefund();
        await runCheck();
        assert.deepEqual((await open()).map((f) => f.kind), ["tax_reversal_differs"]);
      });

      test("a refund of order lines is not compared (the reversal may be split a way the check cannot model)", async () => {
        const { order, refundId } = await taxedRefund();
        const [line] = (await t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 limit 1", [shop.orgId, order.id])).rows;
        await t.pool.query("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor) values ($1, $2, $3, $4, 1, 100)", [shop.orgId, refundId, order.id, line.id]);
        await runCheck();
        assert.deepEqual(await open(), []);
      });

      test("an order refunded to a gift card as well as to Stripe is not compared", async () => {
        const { order } = await taxedRefund();
        const tx = randomUUIDv7();
        await t.pool.query("insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, provider, stripe_object_id, provider_event_id) values ($1, $2, $3, 'manual', 'succeeded', 50, 'CAD', 'manual', $4, $5)", [shop.orgId, tx, order.id, `gift_${tx}`, `evt_${tx}`]);
        await t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, gift_transaction_id, status) values ($1, $2, $3, 50, $4, 'succeeded')", [shop.orgId, randomUUIDv7(), order.id, tx]);
        await runCheck();
        assert.deepEqual((await open()).filter((f) => f.kind === "tax_reversal_differs"), []);
      });
    });
  });

  test("the list shows a KWD amount with its own three decimals", () => {
    assert.equal(amountText(1500n, "KWD"), "1.500");
    assert.equal(amountText(5n, "KWD"), "0.005");
    assert.equal(amountText(1500n, "JPY"), "1500");
    assert.equal(amountText(1500n, "CAD"), "15.00");
    assert.equal(amountText(1500n, "XYZ"), "1500");
    assert.match(describeFinding({ kind: "captured_differs", subjectRef: "ch_1", orderNumber: 7, currency: "KWD", commerceMinor: 1500n, stripeMinor: 400n, commerceStatus: null, stripeStatus: null }), /1\.500 KWD.*0\.400 KWD/);
  });

  describe("dismissing a finding", () => {
    const dismiss = (id: string, body: unknown, key = ownerKey, orgId = shop.orgId) => call(orgId, key, "POST", `/payments-check/findings/${id}/dismiss`, body);
    const healthCount = async () => (await opsHealth(t.db, { orgId: shop.orgId })).counts.reconcileDifferences;

    test("an owner closes it with a reason: it is no longer open, health and the cron stop counting it, the order's flag goes, and the row says who and why", async () => {
      const { order, charge } = await place(shop);
      setCharge(charge, { amount_captured: 1 });
      await runCheck();
      const [f] = await open();
      assert.equal(await healthCount(), 1);
      const asked = { reason: "Checked in the Stripe dashboard: a manual capture" };
      const res = await call(shop.orgId, ownerKey, "POST", `/payments-check/findings/${f.id}/dismiss`, asked, { "idempotency-key": "dismiss-replay-1" });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.finding.id, f.id);
      assert.deepEqual(await open(), []);
      const [row] = await findings();
      assert.deepEqual([row.dismissed_by_name, row.dismissed_reason, row.resolved_at !== null, row.dismissed_at !== null], ["Olive Owner", "Checked in the Stripe dashboard: a manual capture", true, true]);
      assert.ok(row.dismissed_by_id);
      // The same request again (a retry after a lost answer) replays the first answer and dismisses nothing twice.
      const replay = await call(shop.orgId, ownerKey, "POST", `/payments-check/findings/${f.id}/dismiss`, asked, { "idempotency-key": "dismiss-replay-1" });
      assert.deepEqual([replay.status, replay.json], [200, res.json]);
      assert.deepEqual([(await list()).openCount, await healthCount()], [0, 0]);
      const [clean] = await t.db.select().from(orders).where(eq(orders.id, order.id));
      assert.equal(clean.attentionReason, null);
      const cron = await runDailyReconcile(t.db, { stripe, paymentsShop: shop.orgId, tag }, new Date(Date.now() + 1000));
      assert.equal(cron.differences, 0, "the cron's count leaves it out too");
    });

    test("an agent key without customer_pii reads neither the owner's name nor the owner's reason, on any route that shows the request", async () => {
      const { charge } = await place(shop);
      setCharge(charge, { amount_captured: 1 });
      await runCheck();
      const [f] = await open();
      const res = await dismiss(f.id, { reason: "Phoned the buyer, a manual capture" });
      assert.equal(res.status, 200, res.text);
      const words = ["Olive Owner", "Phoned the buyer", "manual capture"];
      const requestId = (await t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = 'cm.reconcile.dismiss' order by created_at desc limit 1", [shop.orgId])).rows[0]?.id;
      assert.ok(requestId, "the dismissal is a governed request");
      const reads = [`/approvals?status=all`, `/approvals/${requestId}`, `/payments-check`];
      const as = async (key: string) => (await Promise.all(reads.map((path) => call(shop.orgId, key, "GET", path)))).map((r) => { assert.equal(r.status, 200, r.text); return r.text; }).join("\n");
      const owner = await as(ownerKey);
      for (const w of words.slice(0, 2)) assert.ok(owner.includes(w), `the control: the owner is shown "${w}" on the request`);
      const agent = await as(keys.get(shop.orgId)!.agent);
      for (const w of words) assert.ok(!agent.includes(w), `"${w}" is in the agent's answer`);
    });

    test("only an owner may; the reason is required; a second dismissal and another shop's finding are refused", async () => {
      const { charge } = await place(shop);
      setCharge(charge, { amount_captured: 1 });
      await runCheck();
      const [f] = await open();
      const k = keys.get(shop.orgId)!;
      assert.equal((await dismiss(f.id, { reason: "x" }, k.agent)).status, 403);
      assert.equal((await dismiss(randomUUID(), { reason: "x" })).status, 404);
      for (const bad of [{}, { reason: "  " }, { reason: "x".repeat(501) }, { reason: "ok", extra: 1 }]) assert.equal((await dismiss(f.id, bad)).status, 400, JSON.stringify(bad));
      assert.equal((await open()).length, 1, "nothing changed");
      assert.equal((await dismiss(f.id, { reason: "fine" })).status, 200);
      assert.equal((await dismiss(f.id, { reason: "again" })).status, 409);
      const other = await seedShop(t.db, { stockA: 5 });
      apps.set(other.orgId, await appFor(other.orgId));
      const otherOwner = (await createKey(t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other Owner" })).key;
      assert.equal((await dismiss(f.id, { reason: "x" }, otherOwner, other.orgId)).status, 404, "a finding of another shop is not found");
    });

    test("a difference seen again after the dismissal is a new finding; one that is gone stays closed", async () => {
      const { order, charge } = await place(shop);
      setCharge(charge, { amount_captured: Number(order.capturedMinor) - 100 });
      await runCheck();
      const [first] = await open();
      await dismiss(first.id, { reason: "known" });
      await t.pool.query("update base.cm__reconcile_runs set status = 'complete'");
      await runCheck();
      const again = await open();
      assert.equal(again.length, 1);
      assert.notEqual(again[0].id, first.id, "a new row");
      assert.equal((await findings()).length, 2, "the dismissed one is kept");
      assert.equal((await findings()).filter((f) => f.dismissed_at !== null).length, 1);
    });
  });
});
