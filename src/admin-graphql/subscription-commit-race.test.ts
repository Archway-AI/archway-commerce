// Two commits of one draft at once: the first fails before Stripe, the second changes Stripe and then fails. The first's undo must not clear the
// restore the second owes Stripe (second-model review P2-2 on PR #139), or Stripe keeps a coupon the contract does not have and under-bills.
// Real Admin GraphQL route, Postgres row locks, FakeStripe. Weekly contract, 2 x 9.00 = 18.00 a cycle, free shipping.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { sellingPlans, subscriptionContracts, subscriptionDrafts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: a commit that fails before Stripe leaves a concurrent commit's restore owed", () => {
  let w: World;
  let restoreLog: () => void;
  let contractGid: string;
  /** Runs after FakeStripe took an update, before the answer reaches Archway. */
  let afterUpdate: ((key: string) => Promise<void>) | null = null;

  const gql = async (document: string, variables: Json = {}, key?: string) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { data?: any; errors?: any[] };
  };
  const ERRORS = "userErrors { field message code }";
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subcommitrace", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      const out = await update(id, params, key);
      await afterUpdate?.(key);
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "dee@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "dee@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    contractGid = `gid://shopify/SubscriptionContract/${(await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0].legacyId}`;
    const input = { code: "RACE10", customerGets: { value: { percentage: 0.1 }, items: { all: true } }, recurringCycleLimit: 2 };
    assert.deepEqual((await gql(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, { input })).data.discountCodeBasicCreate.userErrors, []);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  test("R1 begins and times out on the contract's lock; R2 begins after it, puts RACE10's coupon on Stripe and fails: Stripe is given back no coupon", async () => {
    const draft = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid })).data.subscriptionContractUpdate.draft.id;
    assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: "RACE10") { ${ERRORS} } }`, { d: draft })).data.subscriptionDraftDiscountCodeApply.userErrors, []);

    // Another transaction holds the contract for 6.5 s: R1 starts waiting on it at once and gives up at the lock limit (5 s); R2 starts 1.5 s later
    // and gets the contract when the holder lets go.
    let locked!: () => void;
    const ready = new Promise<void>((r) => { locked = r; });
    const holder = withTx(w.t.db, async (tx) => {
      await tx.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)).for("update");
      locked();
      await sleep(6500);
    });
    await ready;
    afterUpdate = async (key) => {
      if (!key.startsWith("sub-draft-commit-") || key.includes("-restore")) return;
      afterUpdate = null;
      throw new Error("the answer from Stripe was lost");
    };
    const r1 = gql(COMMIT, { d: draft }, "race-r1");
    await sleep(1500);
    const r2 = gql(COMMIT, { d: draft }, "race-r2");
    const [one, two] = await Promise.all([r1, r2]);
    await holder;
    afterUpdate = null;
    assert.equal(one.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(one));
    assert.equal(two.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(two));

    const sub = w.stripe.subscriptionObjects.get("sub_test_1") as { discounts: unknown[] };
    assert.deepEqual(sub.discounts, [], "Stripe holds no coupon: the contract has no discount");
    const [row] = await w.t.db.select({ status: subscriptionDrafts.status, due: subscriptionDrafts.stripeRestoreDueAt }).from(subscriptionDrafts)
      .where(and(eq(subscriptionDrafts.orgId, w.shop.orgId), eq(subscriptionDrafts.id, draft.split("/").at(-1))));
    assert.deepEqual(row, { status: "open", due: null }, "the restore reached Stripe and cleared what was owed");
  });
});
