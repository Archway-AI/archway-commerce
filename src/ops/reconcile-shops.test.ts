// The daily Stripe reconcile across shops: each shop is compared with its own Stripe account, a shop with none is skipped and says so, the call has one deadline
// for all shops, and the shop checked least recently goes first.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { setLogSink } from "./log.ts";
import { runDailyReconcile } from "./reconcile-job.ts";

const tag = { env: "test", host: "archway.test" };
const TAG = { archway_env: "test", archway_host: "archway.test" };

describe("daily Stripe reconcile over several shops", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;
  let a: Shop;
  let b: Shop;
  let c: Shop;
  let stripes: Map<string, FakeStripe>;
  /** What a shop's own settings give: its Stripe port, or none. */
  const stripeFor = async (orgId: string): Promise<StripePort | undefined> => stripes.get(orgId);
  const paid = (shop: Shop, id: string) => ({
    id, object: "checkout.session", status: "complete", payment_status: "paid", amount_total: 1500, currency: "cad", payment_intent: `pi_${id}`,
    created: Math.floor(Date.now() / 1000) - 60, metadata: { org_id: shop.orgId, checkout_id: randomUUIDv7(), ...TAG },
  });
  const rows = async (shop: Shop) => (await t.pool.query("select status, differences, cursor from base.cm__reconcile_runs where org_id = $1 order by ran_at", [shop.orgId])).rows;
  const openFindings = async (shop: Shop) => (await t.pool.query("select subject_ref from base.cm__reconcile_findings where org_id = $1 and resolved_at is null order by subject_ref", [shop.orgId])).rows.map((r) => r.subject_ref);

  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("recon3shops"); });
  after(async () => { await t.drop(); restoreLog(); });
  beforeEach(async () => {
    await t.pool.query("delete from base.cm__reconcile_runs");
    a = await seedShop(t.db, { stockA: 3 });
    b = await seedShop(t.db, { stockA: 3 });
    c = await seedShop(t.db, { stockA: 3 });
    stripes = new Map([[a.orgId, new FakeStripe()], [b.orgId, new FakeStripe()]]);
  });

  test("each shop is compared with its own Stripe account, never another shop's", async () => {
    stripes.get(a.orgId)!.listedSessions = [paid(a, "cs_only_a")];
    stripes.get(b.orgId)!.listedSessions = [paid(b, "cs_only_b")];
    const result = await runDailyReconcile(t.db, { stripeFor, tag });
    assert.equal(result.failed, 0);
    assert.deepEqual([stripes.get(a.orgId)!.listCalls.sessions, stripes.get(b.orgId)!.listCalls.sessions], [1, 1], "each account was asked once, by its own shop");
    assert.deepEqual(await openFindings(a), ["cs_only_a"]);
    assert.deepEqual(await openFindings(b), ["cs_only_b"]);
  });

  test("a shop with no Stripe is skipped, counted apart from the shops compared, and its run row says why", async () => {
    const result = await runDailyReconcile(t.db, { stripeFor, tag });
    assert.ok(((result as { noStripe?: number }).noStripe ?? 0) >= 1, `c has no Stripe: ${JSON.stringify(result)}`);
    assert.equal(result.failed, 0, "a shop with no Stripe is not a failure");
    assert.equal((await rows(a)).length, 1);
    const [row] = await rows(c);
    assert.equal(row.status, "failed");
    assert.match(row.differences[0].detail, /no Stripe/i);
    // The next call changes that row, it does not add one.
    await runDailyReconcile(t.db, { stripeFor, tag }, new Date(Date.now() + 3600_000));
    assert.equal((await rows(c)).length, 1);
  });

  test("the call has one deadline for all shops, and the shop checked least recently goes first on the next call", async () => {
    // Each shop has more sessions than one page, so one call cannot finish either in the budget; the fake clock moves 1000 ms for every Stripe list call.
    let now = 0;
    const clock = () => now;
    for (const [, s] of stripes) {
      const real = s.listSessions.bind(s);
      s.listSessions = async function* (...args: Parameters<FakeStripe["listSessions"]>) { now += 1000; yield* real(...args); };
    }
    stripes.get(a.orgId)!.listedSessions = Array.from({ length: 250 }, (_, i) => paid(a, `cs_a_${String(i).padStart(3, "0")}`));
    stripes.get(b.orgId)!.listedSessions = Array.from({ length: 250 }, (_, i) => paid(b, `cs_b_${String(i).padStart(3, "0")}`));
    const first = await runDailyReconcile(t.db, { stripeFor, tag }, new Date(Date.now()), { maxMs: 1500, clock, paceMs: 0, sleep: async () => {} });
    assert.equal(first.unfinished >= 1, true, JSON.stringify(first));
    assert.ok(stripes.get(a.orgId)!.listCalls.sessions + stripes.get(b.orgId)!.listCalls.sessions <= 3, "the budget was shared: it was not given again to each shop");
    const startedFirst = [a, b].filter((s) => stripes.get(s.orgId)!.listCalls.sessions > 0);
    assert.equal(startedFirst.length, 1, "one shop used the call; the other was not started");
    const second = startedFirst[0] === a ? b : a;
    // Next call (the first shop's run is still going): the shop that was not started is checked first.
    now = 0;
    await runDailyReconcile(t.db, { stripeFor, tag }, new Date(Date.now() + 3600_000), { maxMs: 1500, clock, paceMs: 0, sleep: async () => {} });
    assert.ok(stripes.get(second.orgId)!.listCalls.sessions > 0, "the shop that had not been checked went first and was served");
  });
});
