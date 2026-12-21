// CORESUB5 item 4: a code a draft applied and that staff then edited is judged again at the commit, before Stripe. Through the real Admin GraphQL
// and REST routes, against a contract made by the real checkout and Stripe events (FakeStripe): two Tees at 9.00 CAD weekly, free shipping.
//   CLEARED  10 percent, recurringCycleLimit 2, then the limit is cleared: a code with no cycle limit never goes on a contract.
//   RAISED   10 percent, recurringCycleLimit 2, then raised to 50 percent: the draft holds 10 percent terms the code no longer has.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { discountCodes, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: a code edited between a draft's apply and its commit", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;

  const ok = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ERRORS = "userErrors { field message code }";
  const codeRow = async (code: string) => (await w.t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, code))))[0];
  const edit = async (code: string, body: Json) => {
    const row = await codeRow(code);
    const res = await w.admin(`/discounts/${row.id}`, { expectedVersion: row.version, ...body }, "PATCH");
    assert.equal(res.status, 200, await res.clone().text());
  };
  /** A contract of its own for each test: two Tees weekly, on Stripe subscription `sub_<name>`. */
  const subscribe = async (name: string) => {
    const email = `${name}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: weekly }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription: `sub_${name}`, invoice: `in_first_${name}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: `sub_${name}` }))).status, 200);
    const [row] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, `sub_${name}`)));
    return `gid://shopify/SubscriptionContract/${row.legacyId}`;
  };
  /** Applies `code` on a new draft, lets staff edit the code, and commits: what the commit answers and what reached Stripe. */
  const applyEditCommit = async (code: string, change: Json) => {
    const contractGid = await subscribe(code.toLowerCase());
    const draft = (await ok(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid })).subscriptionContractUpdate.draft.id;
    assert.deepEqual((await ok(`mutation($d: ID!, $c: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $c) { ${ERRORS} } }`, { d: draft, c: code })).subscriptionDraftDiscountCodeApply.userErrors, []);
    await edit(code, change);
    const [coupons, calls, used] = [w.stripe.coupons.length, w.stripe.subscriptionCalls.length, (await codeRow(code)).usedCount];
    const out = (await ok(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`, { d: draft })).subscriptionDraftCommit;
    return { out, stripe: [w.stripe.coupons.length - coupons, w.stripe.subscriptionCalls.length - calls], usedAfter: (await codeRow(code)).usedCount - used };
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subcodechanged", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    for (const code of ["CLEARED", "RAISED"]) {
      const made = await ok(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`,
        { input: { code, customerGets: { value: { percentage: 0.1 }, items: { all: true } }, recurringCycleLimit: 2 } });
      assert.deepEqual(made.discountCodeBasicCreate.userErrors, []);
    }
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("CLEARED: the code's cycle limit was cleared after the apply; the commit is refused before Stripe and takes no use", async () => {
    assert.deepEqual(await applyEditCommit("CLEARED", { recurringCycleLimit: null }), {
      out: { contract: null, userErrors: [{ field: ["draftId"], message: "This discount code has no recurring cycle limit: set recurringCycleLimit (0 for every cycle) to use it on a subscription contract", code: "INVALID" }] },
      stripe: [0, 0], usedAfter: 0,
    });
  });

  test("RAISED: the code went from 10 to 50 percent after the apply; the commit is refused before Stripe and takes no use", async () => {
    assert.deepEqual(await applyEditCommit("RAISED", { percentOff: "50.00" }), {
      out: { contract: null, userErrors: [{ field: ["draftId"], message: "This discount code changed since it was applied: remove it from the draft and apply it again", code: "INVALID" }] },
      stripe: [0, 0], usedAfter: 0,
    });
  });
});
