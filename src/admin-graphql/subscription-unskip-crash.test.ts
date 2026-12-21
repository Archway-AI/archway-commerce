// CORESUB5 items 6 and 12: an unskip whose process dies leaves its mark on the skip and its governance request claimed. Through the real Admin GraphQL
// route against a contract made by the real checkout and Stripe events (FakeStripe). Weekly contract; cycle 1 starts NEXT_PERIOD_END (test-support.ts).
//   died after Stripe dropped the pause: the same request, sent again once its claim is stale (governance: 5 minutes), finishes the unskip; the
//     contract's skipped dates then match what Stripe collects (no pause, cycle 1 billed), and skips work again.
//   died before Stripe was asked: Stripe still holds the skip's pause, as the contract implies; Stripe's next event for the subscription clears a mark
//     older than that window, so skips and unskips work again. A younger mark (an unskip still running) is kept.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { govRequests, sellingPlans, subscriptionContracts, subscriptionSkips } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, cycleDay, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: an unskip whose process died", () => {
  let w: World;
  let restoreLog: () => void;
  let contractGid: string;
  let checkoutId: string;
  /** Every updateSubscription call that reached FakeStripe, in the order it landed there. */
  const landed: { key: string; params: Json }[] = [];
  /** The stuck call of a process that died: resolving it lets it go on late. */
  let releaseDead: (() => void) | null = null;

  const gql = async (document: string, variables: Json = {}, key?: string) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify({ query: document, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ERRORS = "userErrors { message }";
  const skip = async (index: number) => (await gql(`mutation($id: ID!, $i: Int!) { subscriptionBillingCycleSkip(billingCycleInput: { contractId: $id, selector: { index: $i } }) { billingCycle { cycleIndex skipped } ${ERRORS} } }`,
    { id: contractGid, i: index })).subscriptionBillingCycleSkip;
  const unskip = async (index: number, key?: string) => (await gql(`mutation($id: ID!, $i: Int!) { subscriptionBillingCycleUnskip(billingCycleInput: { contractId: $id, selector: { index: $i } }) { billingCycle { cycleIndex skipped } ${ERRORS} } }`,
    { id: contractGid, i: index }, key)).subscriptionBillingCycleUnskip;
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const skippedDates = async () => (await contractRow()).skippedDates.map((d) => d.toISOString());
  const stripePause = () => landed.at(-1)?.params.pause_collection;
  const BUSY = { billingCycle: null, userErrors: [{ message: "Another change to this subscription's billing cycles is in progress: try again" }] };
  /** Hangs the next updateSubscription whose key starts with `prefix`, before (`before`) or after Stripe took it: the process died there. */
  const dieAt = (prefix: string, when: "before" | "after") => {
    const hang = () => new Promise<void>((resolve) => { releaseDead = resolve; });
    if (when === "before") {
      w.stripe.beforeSubscriptionUpdate = async (key) => { if (key.startsWith(prefix)) { w.stripe.beforeSubscriptionUpdate = null; await hang(); } };
    } else {
      afterUpdate = async (key) => { if (key.startsWith(prefix)) { afterUpdate = null; await hang(); } };
    }
  };
  let afterUpdate: ((key: string) => Promise<void>) | null = null;
  const waitForDeath = async () => { while (!releaseDead) await new Promise((r) => setTimeout(r, 10)); };
  const release = async (dead: Promise<unknown>) => { releaseDead?.(); releaseDead = null; await dead.catch(() => {}); };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("unskipcrash", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      const out = await update(id, params, key);
      landed.push({ key, params: params as Json });
      await afterUpdate?.(key);
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "ola@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ola@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    contractGid = `gid://shopify/SubscriptionContract/${(await contractRow()).legacyId}`;
  });
  after(async () => {
    releaseDead?.();
    restoreLog();
    await w.t.drop();
  });

  test("died after Stripe dropped the pause: the same request, once its claim is stale, finishes; the skipped dates match what Stripe collects", async () => {
    assert.deepEqual(await skip(1), { billingCycle: { cycleIndex: 1, skipped: true }, userErrors: [] });
    dieAt("sub-unskip-", "after");
    const dead = unskip(1, "unskip-died-after");
    await waitForDeath();
    try {
      assert.equal(stripePause(), "", "Stripe took the unskip: it collects cycle 1");
      assert.deepEqual(await skip(2), BUSY, "while the unskip is unfinished, cycles do not move");
      // Five minutes on, the claim of the request that died is stale, and so is its mark. Stripe's event shows no pause, which is not what the
      // contract's skips imply: the unskip reached Stripe, so its mark stays for its request to finish.
      await w.t.db.update(govRequests).set({ claimedAt: sql`now() - interval '6 minutes'` }).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.subscription.unskip")));
      await w.t.db.update(subscriptionSkips).set({ unskipStartedAt: sql`now() - interval '6 minutes'` }).where(and(eq(subscriptionSkips.orgId, w.shop.orgId), isNotNull(subscriptionSkips.unskipStartedAt)));
      assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "updated", checkoutId, { pause_collection: null }))).status, 200);
      assert.deepEqual(await skip(2), BUSY, "a mark Stripe disagrees with is an unskip that reached Stripe");
      assert.deepEqual(await unskip(1, "unskip-died-after"), { billingCycle: { cycleIndex: 1, skipped: false }, userErrors: [] });
      const c = await contractRow();
      assert.deepEqual([await skippedDates(), c.nextBillingAt?.toISOString(), stripePause()], [[], cycleDay(0).toISOString(), ""]);
      assert.deepEqual((await w.t.db.select({ started: subscriptionSkips.unskipStartedAt }).from(subscriptionSkips).where(eq(subscriptionSkips.orgId, w.shop.orgId))).map((r) => r.started), [null]);
      assert.deepEqual(await skip(1), { billingCycle: { cycleIndex: 1, skipped: true }, userErrors: [] }, "skips work again");
      assert.deepEqual(await unskip(1), { billingCycle: { cycleIndex: 1, skipped: false }, userErrors: [] });
    } finally {
      await release(dead);
    }
  });

  test("died before Stripe was asked: Stripe's next event clears a mark older than the claim window, and skips and unskips work again", async () => {
    assert.deepEqual(await skip(1), { billingCycle: { cycleIndex: 1, skipped: true }, userErrors: [] });
    const [held] = await w.t.db.select().from(subscriptionSkips).where(and(eq(subscriptionSkips.orgId, w.shop.orgId), eq(subscriptionSkips.skippedAt, cycleDay(0))))
      .orderBy(desc(subscriptionSkips.completedAt)).limit(1);
    const pause = { behavior: "void", resumes_at: held.resumesAt.getTime() / 1000 };
    dieAt("sub-unskip-", "before");
    const dead = unskip(1, "unskip-died-before");
    await waitForDeath();
    try {
      // Stripe still holds the skip's pause, as the contract's skips imply. Its event for the subscription says so.
      const event = (id: string) => subscriptionEvent(w, "updated", checkoutId, { pause_collection: pause, current_period_end: held.resumesAt.getTime() / 1000 }, ) as ReturnType<typeof subscriptionEvent>;
      assert.equal((await deliver(w.app, w.shop.orgId, Object.assign(event("1"), { id: "evt_unskip_young" }))).status, 200);
      assert.deepEqual(await skip(2), BUSY, "a mark younger than the claim window is an unskip that may still be running");
      await w.t.db.update(subscriptionSkips).set({ unskipStartedAt: sql`now() - interval '6 minutes'` }).where(and(eq(subscriptionSkips.orgId, w.shop.orgId), eq(subscriptionSkips.requestId, held.requestId)));
      assert.equal((await deliver(w.app, w.shop.orgId, Object.assign(event("2"), { id: "evt_unskip_old" }))).status, 200);
      assert.deepEqual(await skippedDates(), [cycleDay(0).toISOString()], "the contract keeps its skip, as Stripe does");
      assert.deepEqual(await unskip(1), { billingCycle: { cycleIndex: 1, skipped: false }, userErrors: [] });
      assert.deepEqual([await skippedDates(), stripePause()], [[], ""]);
    } finally {
      await release(dead);
    }
  });
});
