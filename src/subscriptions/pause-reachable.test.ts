// A pause is always reachable: a skip or an unskip that failed or died, before or
// after Stripe, never leaves a contract that cannot be paused, and a refused pause never spends the customer's request. After each pause, Stripe
// holds a pause with no end and the contract is paused; the old skip or unskip request sent again changes neither. Real routes (Admin GraphQL for
// skip and unskip, Admin REST for a staff pause, the Customer Account API for a customer's), governance, Postgres and FakeStripe.
// Each contract: two Tees at 9.00 every week; its next cycle, cycle 1, is NEXT_PERIOD_END (test-support.ts).
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { query } from "../customer/test-support.ts";
import { govRequests, sellingPlans, subscriptionContracts, subscriptionSkips } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, NEXT_PERIOD_END, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const lost = () => Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });

describe("a pause is always reachable", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  /** Runs after FakeStripe took an update, before the answer reaches Archway. */
  let afterUpdate: ((key: string) => Promise<void>) | null = null;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("pausereach", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      const out = await update(id, params, key);
      await afterUpdate?.(key);
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
  });
  after(async () => { restoreLog(); await w.t.drop(); });
  beforeEach(() => { afterUpdate = null; w.stripe.beforeSubscriptionUpdate = null; w.stripe.failSubscriptionCalls = false; });

  let n = 0;
  const subscribe = async () => {
    const sub = `sub_reach_${++n}`;
    const email = `${sub}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: weekly }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription: sub, invoice: `in_${sub}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: sub }))).status, 200);
    const [c] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, sub));
    return { id: c.id, gid: `gid://shopify/SubscriptionContract/${c.legacyId}`, sub, email, checkoutId: started.checkout.id };
  };
  type K = Awaited<ReturnType<typeof subscribe>>;

  /** An Admin GraphQL mutation; an error the API answers as a GraphQL error (an unexpected failure) is shown as a user error. */
  const gql = async (document: string, variables: Json, key: string) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, "idempotency-key": key }, body: JSON.stringify({ query: document, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: { message: string; path?: string[] }[] };
    if (!body.errors) return body.data;
    return { [body.errors[0].path?.[0] ?? "error"]: { userErrors: body.errors.map((e) => ({ message: e.message })) } };
  };
  const skip = async (k: K, key: string) => (await gql(`mutation($id: ID!) { subscriptionBillingCycleSkip(billingCycleInput: { contractId: $id, selector: { index: 1 } }) { billingCycle { skipped } userErrors { message } } }`,
    { id: k.gid }, key)).subscriptionBillingCycleSkip;
  const unskip = async (k: K, key: string) => (await gql(`mutation($id: ID!) { subscriptionBillingCycleUnskip(billingCycleInput: { contractId: $id, selector: { index: 1 } }) { billingCycle { skipped } userErrors { message } } }`,
    { id: k.gid }, key)).subscriptionBillingCycleUnskip;
  const pause = (k: K) => w.admin(`/subscription-contracts/${k.id}/pause`);
  const row = async (k: K) => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, k.id)))[0];
  const held = (k: K) => (w.stripe.subscriptionObjects.get(k.sub) as Json).pause_collection ?? null;
  const marks = async (k: K) => w.t.db.select().from(subscriptionSkips).where(and(eq(subscriptionSkips.contractId, k.id), or(isNull(subscriptionSkips.completedAt), isNotNull(subscriptionSkips.unskipStartedAt))));
  /** Stripe holds a pause with no end, the contract is paused, and no skip or unskip of it is unfinished. */
  const paused = async (k: K) => {
    assert.deepEqual(held(k), { behavior: "void" }, "Stripe holds a pause with no end");
    assert.equal((await row(k)).status, "paused");
    assert.deepEqual(await marks(k), [], "no skip or unskip is left unfinished");
  };
  const SKIPPED = new Date(NEXT_PERIOD_END * 1000).toISOString();

  test("a skip that never reached Stripe: the staff pause runs at once, and the skip sent again changes nothing", async () => {
    const k = await subscribe();
    w.stripe.failSubscriptionCalls = true;
    assert.notDeepEqual((await skip(k, "skip-failed")).userErrors, []);
    w.stripe.failSubscriptionCalls = false;
    assert.equal(held(k), null);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "updated", k.checkoutId, { id: k.sub, pause_collection: null }))).status, 200);
    const res = await pause(k);
    assert.equal(res.status, 200, await res.clone().text());
    await paused(k);
    await skip(k, "skip-failed");
    await paused(k);
  });

  test("a skip Stripe refused (a 400): Stripe did not change, so the skip takes its own intent back; another skip runs at once, then the pause", async () => {
    const k = await subscribe();
    w.stripe.beforeSubscriptionUpdate = async (key) => {
      if (!key.startsWith("sub-skip-")) return;
      w.stripe.beforeSubscriptionUpdate = null;
      throw Object.assign(new Error("This subscription cannot be paused"), { type: "StripeInvalidRequestError", statusCode: 400 });
    };
    assert.notDeepEqual((await skip(k, "skip-refused")).userErrors, []);
    assert.equal(held(k), null);
    assert.deepEqual(await marks(k), [], "the refused skip left no intent");
    assert.deepEqual((await skip(k, "skip-next")).userErrors, [], "no skip is pending: a new one runs");
    assert.deepEqual((await row(k)).skippedDates.map((d) => d.toISOString()), [SKIPPED]);
    const res = await pause(k);
    assert.equal(res.status, 200, await res.clone().text());
    await paused(k);
  });

  test("a skip whose Stripe change landed and whose answer was lost: the pause settles it from Stripe, and the skip sent again changes nothing", async () => {
    const k = await subscribe();
    afterUpdate = async (key) => { if (key.startsWith("sub-skip-")) { afterUpdate = null; throw lost(); } };
    assert.notDeepEqual((await skip(k, "skip-lost")).userErrors, []);
    assert.equal((held(k) as Json | null)?.resumes_at !== undefined, true, "Stripe holds the skip's pause");
    const res = await pause(k);
    assert.equal(res.status, 200, await res.clone().text());
    await paused(k);
    assert.deepEqual((await row(k)).skippedDates.map((d) => d.toISOString()), [SKIPPED], "the skip Stripe took is the contract's");
    await skip(k, "skip-lost");
    await paused(k);
  });

  test("an unskip that died after Stripe dropped the skip's pause, its give-back failing too: the pause settles it from Stripe, and the unskip sent again changes nothing", async () => {
    const k = await subscribe();
    assert.deepEqual((await skip(k, "skip-a")).userErrors, []);
    afterUpdate = async (key) => {
      if (!key.startsWith("sub-unskip-") || key.endsWith("-restore")) return;
      afterUpdate = null;
      w.stripe.failSubscriptionCalls = true;
      throw lost();
    };
    assert.notDeepEqual((await unskip(k, "unskip-after")).userErrors, []);
    w.stripe.failSubscriptionCalls = false;
    assert.equal(held(k), null, "Stripe took the unskip");
    const res = await pause(k);
    assert.equal(res.status, 200, await res.clone().text());
    await paused(k);
    assert.deepEqual((await row(k)).skippedDates, [], "the unskip Stripe took is the contract's");
    await unskip(k, "unskip-after");
    await paused(k);
  });

  test("an unskip that died before Stripe, its give-back failing too: the pause clears its mark, and the unskip sent again changes nothing", async () => {
    const k = await subscribe();
    assert.deepEqual((await skip(k, "skip-b")).userErrors, []);
    w.stripe.beforeSubscriptionUpdate = async (key) => {
      if (!key.startsWith("sub-unskip-") || key.endsWith("-restore")) return;
      w.stripe.beforeSubscriptionUpdate = null;
      w.stripe.failSubscriptionCalls = true;
      throw lost();
    };
    assert.notDeepEqual((await unskip(k, "unskip-before")).userErrors, []);
    w.stripe.failSubscriptionCalls = false;
    assert.equal((held(k) as Json | null)?.resumes_at !== undefined, true, "Stripe still holds the skip's pause");
    const res = await pause(k);
    assert.equal(res.status, 200, await res.clone().text());
    await paused(k);
    assert.deepEqual((await row(k)).skippedDates.map((d) => d.toISOString()), [SKIPPED], "the contract keeps its skip, as Stripe did");
    await unskip(k, "unskip-before");
    await paused(k);
  });

  test("a skip whose process died before Stripe: the pause waits while its claim is live, then settles it; the dead skip going on late does not undo the pause", async () => {
    const k = await subscribe();
    const hung: { release?: () => void } = {};
    w.stripe.beforeSubscriptionUpdate = async (key) => {
      if (!key.startsWith("sub-skip-")) return;
      w.stripe.beforeSubscriptionUpdate = null;
      await new Promise<void>((resolve) => { hung.release = resolve; });
    };
    const dead = skip(k, "skip-dead").catch(() => null);
    while (!hung.release) await new Promise((r) => setTimeout(r, 10));
    try {
      const busy = await pause(k);
      assert.equal(busy.status, 409, "the skip may still be running");
      assert.equal(held(k), null);
      await w.t.db.update(govRequests).set({ claimedAt: sql`now() - interval '6 minutes'` }).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.subscription.skip"), isNotNull(govRequests.claimedAt)));
      const res = await pause(k);
      assert.equal(res.status, 200, await res.clone().text());
      await paused(k);
    } finally {
      hung.release();
      await dead;
    }
    await paused(k);
  });

  test("a customer's pause refused while a staff unskip is at Stripe is not spent: the same pause, once the unskip failed and gave the skip back, pauses", async () => {
    const k = await subscribe();
    const token = (await w.signIn(k.email)).tokens.access_token;
    const customerGid = (await query(w.c, token, `{ customer { subscriptionContracts(first: 1) { nodes { id } } } }`, {})).json.data.customer.subscriptionContracts.nodes[0].id;
    const PAUSE = `mutation($id: ID!) { subscriptionContractPause(subscriptionContractId: $id) { contract { status } userErrors { message } } }`;
    assert.deepEqual((await skip(k, "skip-c")).userErrors, []);
    let during: any;
    w.stripe.beforeSubscriptionUpdate = async (key) => {
      if (!key.startsWith("sub-unskip-") || key.endsWith("-restore")) return;
      w.stripe.beforeSubscriptionUpdate = null;
      during = (await query(w.c, token, PAUSE, { id: customerGid })).json.data.subscriptionContractPause;
      throw Object.assign(new Error("The card network is down"), { type: "StripeAPIError", statusCode: 500 });
    };
    assert.notDeepEqual((await unskip(k, "unskip-c")).userErrors, []);
    assert.deepEqual([during.contract, during.userErrors.map((e: { message: string }) => e.message)], [null, ["Another change to this subscription's billing cycles is in progress: try again"]]);
    const version = (await row(k)).version;
    const again = (await query(w.c, token, PAUSE, { id: customerGid })).json.data.subscriptionContractPause;
    assert.deepEqual([(await row(k)).version > version, again.userErrors, again.contract?.status], [true, [], "PAUSED"]);
    await paused(k);
  });
});
