// What moves a contract's Stripe pause never leaves it apart from the contract's rows, whatever runs at the same time. Each interleaving is forced with FakeStripe's hooks around the Stripe call, against Postgres's row locks:
//   pause x unskip    a pause whose Stripe change lands, then an unskip that runs whole, then the pause's row.
//   pause x skip      a pause that runs whole while a skip is at Stripe (m1/v1's race: Stripe resumes a paused contract at the skip's end).
//   unskip x unskip   two runs of one unskip request (a stale governance claim run again): one finishes first; or one fails at Stripe and gives
//                     Stripe back the skip's pause while the other is between Stripe and its row, or after the other's Stripe change landed.
//   unskip, again     an unskip that failed and gave Stripe back the skip's pause, run again by the same request: it unskips (review P2-1).
//   settle x unskip   a resumed unskip whose old mark Stripe's late event would take for dead, while a skip of the next cycle is asked for.
// After each: Stripe holds the pause the contract's rows imply.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, desc, eq, sql } from "drizzle-orm";
import { sellingPlans, subscriptionContracts, subscriptionSkips } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { changeContract, unskipContract } from "./contracts.ts";
import { GROUP_BODY, NEXT_PERIOD_END, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

type Settled = { ok: true; value: unknown } | { ok: false; error: { status?: number; message: string } };
const settle = (p: Promise<unknown>): Promise<Settled> => p.then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error }));

describe("Stripe's pause and the contract's rows stay together under concurrent pause, skip and unskip", () => {
  let w: World;
  let restoreLog: () => void;
  let n = 0;
  /** Runs before an update reaches FakeStripe, and after it landed there (before the answer reaches Archway). */
  let beforeUpdate: ((key: string) => Promise<void>) | null = null;
  let afterUpdate: ((key: string) => Promise<void>) | null = null;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("unskipraces", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      await beforeUpdate?.(key);
      const out = await update(id, params, key);
      await afterUpdate?.(key);
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  });
  after(async () => { restoreLog(); await w.t.drop(); });
  beforeEach(() => { beforeUpdate = null; afterUpdate = null; });

  /** A weekly contract of its own (Stripe subscription `sub`), with its next cycle (NEXT_PERIOD_END) skipped at Stripe and on the contract. */
  const skippedContract = async () => {
    const sub = `sub_race_${++n}`;
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], `${sub}@example.com`));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: `${sub}@example.com`, subscription: sub, invoice: `in_${sub}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: sub }))).status, 200);
    const [c] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, sub));
    await change("skip", c.id);
    const [skipped] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, c.id));
    assert.equal(skipped.skippedDates.length, 1);
    return { id: c.id, sub, checkoutId: started.checkout.id, skippedAt: skipped.skippedDates[0].toISOString() };
  };
  type K = Awaited<ReturnType<typeof skippedContract>>;
  const change = (action: "pause" | "skip", contractId: string) => changeContract(w.t.db, w.stripe, w.shop.orgId, action, { contractId, customerId: null, by: "staff", requestId: randomUUIDv7() });
  const unskip = (k: K, requestId: string) => unskipContract(w.t.db, w.stripe, w.shop.orgId, { contractId: k.id, skippedAt: k.skippedAt, requestId });
  const row = async (k: K) => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, k.id)))[0];
  /** The pause Stripe holds now: null for none. */
  const held = (k: K) => ((w.stripe.subscriptionObjects.get(k.sub) as Json).pause_collection ?? null) as Json | null;
  /** The pause the contract's rows imply: a paused contract's (void, no end); else until its last skip's resume time; else none. */
  const implied = async (k: K) => {
    const c = await row(k);
    if (c.status === "paused") return { behavior: "void" };
    const last = [...c.skippedDates].sort((a, b) => b.getTime() - a.getTime())[0];
    if (!last) return null;
    const [s] = await w.t.db.select().from(subscriptionSkips).where(and(eq(subscriptionSkips.contractId, k.id), eq(subscriptionSkips.skippedAt, last))).orderBy(desc(subscriptionSkips.completedAt)).limit(1);
    return { behavior: "void", resumes_at: s.resumesAt.getTime() / 1000 };
  };
  const together = async (k: K) => assert.deepEqual(held(k), await implied(k), "Stripe holds the pause the contract's rows imply");
  const isUnskip = (key: string) => key.startsWith("sub-unskip-") && !key.endsWith("-restore");

  test("pause x unskip: the pause's Stripe change lands, an unskip tries to run whole, then the pause's row: the unskip is held off and Stripe stays paused", async () => {
    const k = await skippedContract();
    let during: Settled | undefined;
    afterUpdate = async (key) => {
      if (!key.startsWith("sub-pause-") || during) return;
      during = { ok: false, error: { message: "pending" } };
      // At most 6 s: an unskip that waits on the pause's lock gives up at the lock limit (5 s).
      during = await Promise.race([settle(unskip(k, randomUUIDv7())), sleep(6000).then(() => ({ ok: false as const, error: { message: "still waiting" } }))]);
    };
    await change("pause", k.id);
    assert.equal(during?.ok, false, "the unskip did not run while the pause was between Stripe and its row");
    assert.equal((await row(k)).status, "paused");
    await together(k);
  });

  test("pause x skip: a pause asked while a skip is at Stripe is refused before Stripe, and Stripe holds the skip's pause", async () => {
    const k = await skippedContract();
    // A second skip, of the cycle after: the pause comes while it is at Stripe.
    let during: Settled | undefined;
    beforeUpdate = async (key) => {
      if (!key.startsWith("sub-skip-") || during) return;
      during = await settle(change("pause", k.id));
    };
    await change("skip", k.id);
    assert.deepEqual(during?.ok ? "ran" : [during!.error.status, during!.error.message], [409, "Another change to this subscription's billing cycles is in progress: try again"]);
    const c = await row(k);
    assert.deepEqual([c.status, c.skippedDates.length], ["active", 2]);
    await together(k);
  });

  test("unskip x unskip: a second run of the same request finishes first; the first then answers the unskipped contract, and Stripe holds no pause", async () => {
    const k = await skippedContract();
    const requestId = randomUUIDv7();
    let second: Settled | undefined;
    beforeUpdate = async (key) => {
      if (!isUnskip(key) || second) return;
      second = { ok: false, error: { message: "pending" } };
      second = await settle(unskip(k, requestId));
    };
    const first = await settle(unskip(k, requestId));
    assert.equal(second?.ok, true, JSON.stringify(second));
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual((await row(k)).skippedDates, []);
    await together(k);
  });

  test("unskip x unskip: the second run fails at Stripe and gives back the skip's pause while the first is between Stripe and its row: rows and Stripe agree", async () => {
    const k = await skippedContract();
    const requestId = randomUUIDv7();
    let calls = 0;
    let atGate!: () => void;
    const gate = new Promise<void>((r) => { atGate = r; });
    let first: Promise<Settled> | undefined;
    beforeUpdate = async (key) => {
      if (isUnskip(key) && ++calls === 1) {
        // The first run is at Stripe: the second starts, and the first lands once the second is about to give Stripe back the skip's pause.
        void settle(unskip(k, requestId));
        await gate;
        return;
      }
      if (isUnskip(key)) throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
      if (key.startsWith("sub-unskip-") && key.endsWith("-restore") && calls === 2) {
        calls++;
        atGate();
        // The second run's restore lands after the first run's row, or after 6 s if the first waits on the second.
        await Promise.race([first, sleep(6000)]);
      }
    };
    first = settle(unskip(k, requestId));
    await first;
    await sleep(500);
    for (let i = 0; i < 100 && (await w.t.db.execute(sql`select 1 from base.cm__subscription_skips where contract_id = ${k.id} and unskip_started_at is not null`)).rows.length; i++) await sleep(100);
    await together(k);
  });

  test("unskip x unskip: the first run's Stripe change lands, then a second run fails at Stripe and gives back the skip's pause, then the first reaches its row: it does not unskip", async () => {
    const k = await skippedContract();
    const requestId = randomUUIDv7();
    let second: Settled | undefined;
    afterUpdate = async (key) => {
      if (!isUnskip(key) || second) return;
      second = { ok: false, error: { message: "pending" } };
      beforeUpdate = async (k2) => { if (isUnskip(k2)) throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" }); };
      second = await settle(unskip(k, requestId));
      beforeUpdate = null;
    };
    const first = await settle(unskip(k, requestId));
    assert.equal(second?.ok, false);
    assert.equal(first.ok, false, "the first run's change was given back: it does not answer an unskip");
    assert.equal((await row(k)).skippedDates.length, 1);
    await together(k);
  });

  test("unskip that fails at Stripe and gives back the skip's pause: the same request run again unskips the cycle, it does not answer success with the cycle still skipped", async () => {
    const k = await skippedContract();
    const requestId = randomUUIDv7();
    beforeUpdate = async (key) => {
      if (!isUnskip(key)) return;
      beforeUpdate = null;
      throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    };
    const failed = await settle(unskip(k, requestId));
    assert.equal(failed.ok, false);
    assert.deepEqual((await row(k)).skippedDates.map((d) => d.toISOString()), [k.skippedAt]);
    await together(k);
    // The same request again: a stale governance claim run once more, its first run having stalled before it told governance it failed.
    const again = await settle(unskip(k, requestId));
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.deepEqual((await row(k)).skippedDates, [], "the cycle is unskipped");
    await together(k);
  });

  test("settle x unskip: a resumed unskip refreshes its mark, so Stripe's late event does not take it for dead and a skip of the next cycle is refused meanwhile", async () => {
    const k = await skippedContract();
    const requestId = randomUUIDv7();
    // A run of the request died before Stripe six minutes ago: its mark is old.
    await w.t.db.update(subscriptionSkips).set({ unskipRequestId: requestId, unskipStartedAt: sql`now() - interval '6 minutes'` })
      .where(and(eq(subscriptionSkips.contractId, k.id), eq(subscriptionSkips.skippedAt, new Date(k.skippedAt))));
    const skipPause = held(k);
    let skipDuring: Settled | undefined;
    beforeUpdate = async (key) => {
      if (!isUnskip(key) || skipDuring) return;
      // Stripe's event from before the unskip, still showing the skip's pause, arrives now; then a skip of the next cycle is asked for.
      const late = subscriptionEvent(w, "updated", k.checkoutId, { id: k.sub, pause_collection: skipPause, current_period_end: NEXT_PERIOD_END });
      assert.equal((await deliver(w.app, w.shop.orgId, late)).status, 200);
      skipDuring = await settle(change("skip", k.id));
    };
    const resumed = await settle(unskip(k, requestId));
    assert.deepEqual(skipDuring?.ok ? "ran" : [skipDuring!.error.status, skipDuring!.error.message], [409, "Another change to this subscription's billing cycles is in progress: try again"]);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.deepEqual((await row(k)).skippedDates, []);
    await together(k);
  });
});
