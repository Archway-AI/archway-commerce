// A commit's restore mark is cleared only by the run that wrote it (second-model review P1-2 on PR #139). Real Admin GraphQL route, Postgres row
// locks, FakeStripe. Weekly contract, 2 x 9.00 = 18.00 a cycle, free shipping; RST10 takes 10 percent off.
//   restore x commit   R1 changes Stripe and fails; while R1's restore is at Stripe, R2 of the same draft begins (its own mark) and waits for the
//                      contract; R1's restore ends; R2 puts its coupon on Stripe and fails. R1's restore must leave R2's mark, so R2 restores Stripe.
//   not mine           a commit that finds on its draft a mark it did not write (another run of the draft began after it and may have changed Stripe)
//                      sends Stripe all the contract bills, items and discount, before it clears the mark.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { sellingPlans, subscriptionContracts, subscriptionDrafts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const lost = () => Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });

describe("Admin GraphQL: a restore mark is cleared only by its own run", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  let beforeUpdate: ((key: string) => Promise<void>) | null = null;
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
    w = await world("subrestorerace", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      await beforeUpdate?.(key);
      const out = await update(id, params, key);
      await afterUpdate?.(key);
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const input = { code: "RST10", customerGets: { value: { percentage: 0.1 }, items: { all: true } }, recurringCycleLimit: 0 };
    assert.deepEqual((await gql(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, { input })).data.discountCodeBasicCreate.userErrors, []);
  });
  after(async () => { restoreLog(); await w.t.drop(); });
  beforeEach(() => { beforeUpdate = null; afterUpdate = null; });

  let n = 0;
  const subscribe = async () => {
    const sub = `sub_rr_${++n}`;
    const email = `${sub}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: weekly }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription: sub, invoice: `in_${sub}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: sub }))).status, 200);
    const [c] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, sub));
    return { id: c.id, gid: `gid://shopify/SubscriptionContract/${c.legacyId}`, sub };
  };
  const openDraft = async (gid: string) => (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: gid })).data.subscriptionContractUpdate.draft.id as string;
  const mark = async (draft: string) => (await w.t.db.select({ due: subscriptionDrafts.stripeRestoreDueAt }).from(subscriptionDrafts)
    .where(and(eq(subscriptionDrafts.orgId, w.shop.orgId), eq(subscriptionDrafts.id, draft.split("/").at(-1)!))))[0].due;
  const isCommit = (key: string) => key.startsWith("sub-draft-commit-") && !key.includes("-restore");

  test("restore x commit: R1's restore ends after R2 began; R2 puts its coupon on Stripe and fails: R2's restore still runs, and Stripe holds no coupon", async () => {
    const k = await subscribe();
    const draft = await openDraft(k.gid);
    assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: "RST10") { ${ERRORS} } }`, { d: draft })).data.subscriptionDraftDiscountCodeApply.userErrors, []);
    // Every commit's update lands at Stripe and its answer is lost.
    afterUpdate = async (key) => { if (isCommit(key)) throw lost(); };
    const second: { r2?: Promise<{ data?: any }> } = {};
    beforeUpdate = async (key) => {
      if (!key.includes("-restore") || second.r2) return;
      // R1's restore is at Stripe, under the contract's lock: R2 begins (a mark of its own) and waits for the contract.
      const before = await mark(draft);
      second.r2 = gql(COMMIT, { d: draft }, "restore-race-r2");
      while ((await mark(draft))?.getTime() === before?.getTime()) await sleep(10);
    };
    const one = await gql(COMMIT, { d: draft }, "restore-race-r1");
    assert.equal(one.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(one));
    assert.ok(second.r2, "R2 began while R1's restore was at Stripe");
    const two = await second.r2;
    assert.equal(two.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(two));
    const sub = w.stripe.subscriptionObjects.get(k.sub) as { discounts: unknown[] };
    assert.deepEqual(sub.discounts, [], "Stripe holds no coupon: the contract has no discount");
    assert.equal(await mark(draft), null, "R2's restore reached Stripe and cleared its own mark");
  });

  test("not mine: a commit that finds another run's mark on its draft sends Stripe the contract's items and discount, then clears the mark", async () => {
    const k = await subscribe();
    const coded = await openDraft(k.gid);
    assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: "RST10") { ${ERRORS} } }`, { d: coded })).data.subscriptionDraftDiscountCodeApply.userErrors, []);
    assert.deepEqual((await gql(COMMIT, { d: coded })).data.subscriptionDraftCommit.userErrors, []);
    const draft = await openDraft(k.gid);
    assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { note: "Gate code 1234" }) { ${ERRORS} } }`, { d: draft })).data.subscriptionDraftUpdate.userErrors, []);
    // The contract is held while R1 begins and waits for it; meanwhile another run of the draft begins after R1 (a later mark) and changes Stripe:
    // it takes the coupon off and fails, its restore never running.
    let locked!: () => void;
    const ready = new Promise<void>((r) => { locked = r; });
    let release!: () => void;
    const holder = withTx(w.t.db, async (tx) => {
      await tx.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, k.id)).for("update");
      locked();
      await new Promise<void>((r) => { release = r; });
    });
    await ready;
    const r1 = gql(COMMIT, { d: draft }, "not-mine-r1");
    while ((await mark(draft)) === null) await sleep(10);
    await w.t.db.update(subscriptionDrafts).set({ stripeRestoreDueAt: sql`${subscriptionDrafts.stripeRestoreDueAt} + interval '1 second'` })
      .where(eq(subscriptionDrafts.id, draft.split("/").at(-1)!));
    (w.stripe.subscriptionObjects.get(k.sub) as { discounts: unknown[] }).discounts = [];
    release();
    await holder;
    assert.deepEqual((await r1).data.subscriptionDraftCommit.userErrors, []);
    const sub = w.stripe.subscriptionObjects.get(k.sub) as { discounts: { coupon: string }[] };
    assert.equal(sub.discounts.length, 1, "Stripe holds the contract's coupon again");
    const coupon = w.stripe.coupons.find((c, i) => (c.id ?? `coupon_${i + 1}`) === sub.discounts[0].coupon)!;
    assert.equal(coupon.amount_off, 180);
    assert.equal(await mark(draft), null);
  });
});
