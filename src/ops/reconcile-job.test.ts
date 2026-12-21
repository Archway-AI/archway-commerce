// The daily Stripe reconcile as the scheduler runs it: what it compares, what it keeps, and how a difference reaches an alert.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { FakeStripe, STRIPE_CREATED, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { orders, paymentTransactions } from "../db/schema.ts";
import { cronRoutes } from "./cron.ts";
import { opsHealth } from "./health.ts";
import { RECONCILE_MIN_INTERVAL_HOURS, runDailyReconcile } from "./reconcile-job.ts";
import { setLogSink } from "./log.ts";

describe("daily Stripe reconcile", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let lines: string[];
  let restoreLog: () => void;
  const deps = () => fakeDeps(stripe, { paymentsShop: shop.orgId });
  /** A complete, paid session of this shop and environment, as Stripe lists it. */
  const listed = (id: string, over: Record<string, unknown> = {}) => ({
    id, object: "checkout.session", status: "complete", payment_status: "paid", amount_total: 1500, currency: "cad", payment_intent: `pi_${id}`,
    created: Math.floor(Date.now() / 1000) + 3600, metadata: { org_id: shop.orgId, checkout_id: randomUUIDv7(), archway_env: "test", archway_host: "archway.test" }, ...over,
  });
  /** The finished checks. A run that stopped on an error is a `failed` row and counts as none. */
  const runs = async () => (await t.pool.query("select difference_count, differences, sessions, environment from base.cm__reconcile_runs where org_id = $1 and status = 'complete' order by ran_at", [shop.orgId])).rows;

  before(async () => { restoreLog = setLogSink((line, level) => { if (level === "error") lines.push(line); }); t = await testDatabase("opsrec"); });
  after(async () => { await t.drop(); restoreLog(); });
  beforeEach(async () => {
    lines = [];
    shop = await seedShop(t.db, { stockA: 3 });
    stripe = new FakeStripe();
    await t.pool.query("delete from base.cm__reconcile_runs");
  });

  test("a clean day is recorded, reports no difference and logs no error", async () => {
    const result = await runDailyReconcile(t.db, deps());
    assert.deepEqual(result, { shops: 1, skipped: 0, differences: 0, failed: 0, unfinished: 0, noStripe: 0 });
    assert.deepEqual((await runs()).map((r) => [r.difference_count, r.environment]), [[0, "test"]]);
    assert.deepEqual(lines, []);
    const health = await opsHealth(t.db, { orgId: shop.orgId });
    assert.deepEqual([health.counts.reconcileDifferences, typeof health.lastReconcileAt], [0, "string"]);
  });

  test("a paid Stripe session with no order is a difference: counted, kept, logged at error level and on the health route", async () => {
    stripe.listedSessions = [listed("cs_lost_1")];
    const result = await runDailyReconcile(t.db, deps());
    assert.deepEqual([result.differences, result.failed], [1, 0]);
    const [row] = await runs();
    assert.equal(row.difference_count, 1);
    assert.deepEqual([row.differences[0].kind, row.differences[0].ref], ["missing_order", "cs_lost_1"]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /ops\.reconcile\.difference/);
    assert.equal((await opsHealth(t.db, { orgId: shop.orgId })).counts.reconcileDifferences, 1);
  });

  test("objects of another environment or another shop are left out, not reported", async () => {
    stripe.listedSessions = [
      listed("cs_other_env", { metadata: { org_id: shop.orgId, archway_env: "production", archway_host: "archway.test" } }),
      listed("cs_other_shop", { metadata: { org_id: randomUUIDv7(), archway_env: "test", archway_host: "archway.test" } }),
    ];
    assert.equal((await runDailyReconcile(t.db, deps())).differences, 0);
  });

  test("a shop compared in the last 20 hours is skipped but still reports its latest result; after that it is compared again", async () => {
    stripe.listedSessions = [listed("cs_lost_2")];
    const now = new Date("2026-12-07T06:17:00Z");
    assert.equal((await runDailyReconcile(t.db, deps(), now)).differences, 1);
    assert.equal(stripe.listCalls.sessions, 1);

    const again = await runDailyReconcile(t.db, deps(), new Date(now.getTime() + 30 * 60_000));
    assert.deepEqual(again, { shops: 0, skipped: 1, differences: 1, failed: 0, unfinished: 0, noStripe: 0 });
    assert.equal(stripe.listCalls.sessions, 1, "Stripe was not asked again");
    assert.equal((await runs()).length, 1);

    stripe.listedSessions = [];
    const next = await runDailyReconcile(t.db, deps(), new Date(now.getTime() + (RECONCILE_MIN_INTERVAL_HOURS + 1) * 3600_000));
    // The session is no longer listed, but nothing shows it matches an order now: a finding is closed by evidence, not by silence.
    assert.deepEqual([next.shops, next.differences], [1, 1]);
    assert.equal((await opsHealth(t.db, { orgId: shop.orgId })).counts.reconcileDifferences, 1, "the latest finished run decides, and it still holds the finding");
  });

  test("a Stripe failure is a failed shop, never a clean one, and no finished check is recorded for it", async () => {
    stripe.listSessions = (async function* () { throw new Error("stripe is down"); }) as unknown as FakeStripe["listSessions"];
    const result = await runDailyReconcile(t.db, deps());
    assert.deepEqual([result.shops, result.differences, result.failed], [0, 0, 1]);
    assert.deepEqual(await runs(), []);
    assert.deepEqual((await t.pool.query("select status from base.cm__reconcile_runs where org_id = $1", [shop.orgId])).rows, [{ status: "failed" }]);
    assert.match(lines.join("\n"), /ops\.reconcile\.failed/);
  });

  test("a paid order whose Stripe session says another amount is a difference", async () => {
    const app = testApp(t.db, deps());
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const paid = sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) });
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
    const tag = { archway_env: "test", archway_host: "archway.test" };
    const at = () => new Date((STRIPE_CREATED + 3600) * 1000); // the order is placed at its event's time, which the test helper dates after the run
    stripe.listedSessions = [{ ...paid, metadata: { ...paid.metadata, ...tag }, status: "complete" }];
    const clean = await runDailyReconcile(t.db, deps(), at());
    assert.equal(clean.differences, 0, `what Stripe lists matches the order: ${JSON.stringify((await runs())[0]?.differences)}`);
    await t.pool.query("delete from base.cm__reconcile_runs");
    stripe.listedSessions = [{ ...paid, metadata: { ...paid.metadata, ...tag }, status: "complete", amount_total: paid.amount_total + 100 }];
    const result = await runDailyReconcile(t.db, deps(), at());
    assert.equal(result.differences > 0, true);
    assert.ok((await runs())[0].differences.some((d: { kind: string }) => d.kind === "amount"));
  });

  test("an order edit's charge with no org metadata is this shop's, and a wrong capture on it is a difference", async () => {
    const app = testApp(t.db, deps());
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const paid = sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) });
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    // An edit collected 400 through its own payment link (payment intent pi_edit); Stripe's charge for it names no org.
    await t.db.insert(paymentTransactions).values({ orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, kind: "sale", status: "succeeded", amountMinor: 400n, currency: order.currency, stripeObjectId: "pi_edit", providerEventId: "evt_edit" });
    const at = () => new Date((STRIPE_CREATED + 3600) * 1000);
    const charge = (captured: number) => ({ id: "ch_edit", status: "succeeded", payment_intent: "pi_edit", amount: 400, amount_captured: captured, amount_refunded: 0, currency: order.currency.toLowerCase(), created: STRIPE_CREATED + 3600, metadata: {} });
    stripe.listedSessions = [{ ...paid, metadata: { ...paid.metadata, archway_env: "test", archway_host: "archway.test" }, status: "complete" }];
    stripe.listedCharges = [charge(400)];
    assert.equal((await runDailyReconcile(t.db, deps(), at())).differences, 0, `the edit's charge matches its payment: ${JSON.stringify((await runs())[0]?.differences)}`);
    await t.pool.query("delete from base.cm__reconcile_runs");
    stripe.listedCharges = [charge(300)];
    const result = await runDailyReconcile(t.db, deps(), at());
    assert.equal(result.differences > 0, true, "the charge was dropped: Stripe captured 300 where the edit paid 400");
    assert.ok((await runs())[0].differences.some((d: { kind: string; ref: string }) => d.kind === "captured" && d.ref.endsWith("ch_edit")));
  });

  test("the route runs behind the cron secret and answers the counts", async () => {
    const app = new Hono().route("/", cronRoutes(t.db, deps(), "s3cret"));
    assert.equal((await app.request("/internal/cron/reconcile-stripe")).status, 401);
    const res = await app.request("/internal/cron/reconcile-stripe", { headers: { authorization: "Bearer s3cret" } });
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(await res.json()).sort(), ["differences", "failed", "noStripe", "shops", "skipped", "unfinished"]);
  });
});
