// subscriptionBillingCycleUnskip never leaves Stripe's pause apart from the contract's skips (gate finding B-P1-1 on PR #139), through the real Admin
// GraphQL route against a contract made by the real checkout and Stripe events (FakeStripe). Weekly contract; cycle 1 starts NEXT_PERIOD_END (test-support.ts).
// What Stripe must hold is what the contract's skips imply: a pause until 12 hours after the last skipped date still ahead, or none.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { and, desc, eq } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { sellingPlans, subscriptionContracts, subscriptionSkips } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: an unskip keeps Stripe's pause and the contract's skips together", () => {
  let w: World;
  let restoreLog: () => void;
  let contractGid: string;
  /** Every updateSubscription call that reached FakeStripe, in the order it landed there. */
  const landed: { key: string; params: Json }[] = [];

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { data?: any; errors?: any[] };
  };
  const ERRORS = "userErrors { field message code }";
  const skip = async (index: number) => (await gql(`mutation($id: ID!, $i: Int!) { subscriptionBillingCycleSkip(billingCycleInput: { contractId: $id, selector: { index: $i } }) { billingCycle { cycleIndex skipped } ${ERRORS} } }`,
    { id: contractGid, i: index })).data?.subscriptionBillingCycleSkip;
  const unskip = async (index: number) => gql(`mutation($id: ID!, $i: Int!) { subscriptionBillingCycleUnskip(billingCycleInput: { contractId: $id, selector: { index: $i } }) { billingCycle { cycleIndex skipped } ${ERRORS} } }`,
    { id: contractGid, i: index });
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  /** The pause the contract's skips imply: until its last held skip's resume time, or none. */
  const impliedPause = async () => {
    const c = await contractRow();
    const last = [...c.skippedDates].sort((a, b) => b.getTime() - a.getTime())[0];
    if (!last) return "";
    const [row] = await w.t.db.select().from(subscriptionSkips).where(and(eq(subscriptionSkips.orgId, w.shop.orgId), eq(subscriptionSkips.skippedAt, last))).orderBy(desc(subscriptionSkips.completedAt)).limit(1);
    return { behavior: "void", resumes_at: row.resumesAt.getTime() / 1000 };
  };
  const stripePause = () => landed.at(-1)?.params.pause_collection;
  const skippedDates = async () => (await contractRow()).skippedDates.map((d) => d.toISOString());
  /** Unskips every skip still held, last first, so each test starts from a contract with none. */
  const clearSkips = async () => {
    for (let n = (await contractRow()).skippedDates.length; n > 0; n--) {
      const c = await contractRow();
      const last = [...c.skippedDates].sort((a, b) => b.getTime() - a.getTime())[0];
      const cycles = (await gql(`query($id: ID!) { subscriptionBillingCycles(contractId: $id, first: 10) { nodes { cycleIndex cycleStartAt } } }`, { id: contractGid })).data.subscriptionBillingCycles.nodes;
      const index = cycles.find((x: Json) => new Date(x.cycleStartAt).getTime() === last.getTime()).cycleIndex;
      assert.deepEqual((await unskip(index)).data.subscriptionBillingCycleUnskip.userErrors, []);
    }
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("unskipguard", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      const out = await update(id, params, key);
      landed.push({ key, params: params as Json });
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "una@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "una@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    contractGid = `gid://shopify/SubscriptionContract/${(await contractRow()).legacyId}`;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("a skip of cycle 2 that lands while the unskip of cycle 1 is at Stripe: one of the two is refused before Stripe, and Stripe's pause is what the skips imply", async () => {
    assert.deepEqual(await skip(1), { billingCycle: { cycleIndex: 1, skipped: true }, userErrors: [] });
    let during: Json | undefined;
    w.stripe.beforeSubscriptionUpdate = async (key) => {
      if (!key.startsWith("sub-unskip-") || during) return;
      during = await skip(2);
    };
    const out = await unskip(1);
    w.stripe.beforeSubscriptionUpdate = null;
    assert.equal(out.errors, undefined, JSON.stringify(out.errors));
    assert.deepEqual(during, { billingCycle: null, userErrors: [{ field: ["billingCycleInput", "contractId"], message: "Another change to this subscription's billing cycles is in progress: try again", code: "INVALID" }] });
    assert.deepEqual(out.data.subscriptionBillingCycleUnskip, { billingCycle: { cycleIndex: 1, skipped: false }, userErrors: [] });
    assert.deepEqual(await skippedDates(), []);
    assert.deepEqual(stripePause(), await impliedPause());
    assert.equal(stripePause(), "");
  });

  test("an unskip of cycle 1 while a skip of cycle 2 is at Stripe is refused before Stripe; the skip completes and Stripe pauses until after cycle 2", async () => {
    assert.deepEqual(await skip(1), { billingCycle: { cycleIndex: 1, skipped: true }, userErrors: [] });
    let during: Awaited<ReturnType<typeof unskip>> | undefined;
    const before = landed.length;
    w.stripe.beforeSubscriptionUpdate = async (key) => {
      if (!key.startsWith("sub-skip-") || during) return;
      during = await unskip(1);
    };
    assert.deepEqual(await skip(2), { billingCycle: { cycleIndex: 2, skipped: true }, userErrors: [] });
    w.stripe.beforeSubscriptionUpdate = null;
    assert.deepEqual(during!.data.subscriptionBillingCycleUnskip.userErrors.map((e: Json) => e.message), ["Another change to this subscription's billing cycles is in progress: try again"]);
    assert.deepEqual(landed.slice(before).map((u) => u.key.split("-").slice(0, 2).join("-")), ["sub-skip"], "the refused unskip never reached Stripe");
    assert.equal((await skippedDates()).length, 2);
    assert.deepEqual(stripePause(), await impliedPause());
    await clearSkips();
    assert.deepEqual([await skippedDates(), stripePause()], [[], ""]);
  });

  test("another transaction holds the contract for 6 s while the unskip is at Stripe: the unskip fails, Stripe's pause goes back to the skip's, and a later unskip works", async () => {
    assert.deepEqual(await skip(1), { billingCycle: { cycleIndex: 1, skipped: true }, userErrors: [] });
    const held = await impliedPause();
    let holder: Promise<void> | undefined;
    w.stripe.beforeSubscriptionUpdate = async (key) => {
      if (!key.startsWith("sub-unskip-") || holder) return;
      let locked!: () => void;
      const ready = new Promise<void>((r) => { locked = r; });
      holder = withTx(w.t.db, async (tx) => {
        await tx.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)).for("update");
        locked();
        await sleep(6000);
      });
      await ready;
    };
    const out = await unskip(1);
    w.stripe.beforeSubscriptionUpdate = null;
    await holder;
    assert.equal(out.data?.subscriptionBillingCycleUnskip?.billingCycle ?? null, null, JSON.stringify(out));
    assert.equal((await skippedDates()).length, 1, "the contract keeps its skip");
    assert.deepEqual(landed.slice(-2).map((u) => u.params.pause_collection), ["", held], "Stripe dropped the pause, then got the skip's pause back");
    assert.deepEqual(stripePause(), await impliedPause());

    const again = await unskip(1);
    assert.deepEqual(again.data.subscriptionBillingCycleUnskip, { billingCycle: { cycleIndex: 1, skipped: false }, userErrors: [] });
    assert.deepEqual([await skippedDates(), stripePause()], [[], ""]);
  });
});
