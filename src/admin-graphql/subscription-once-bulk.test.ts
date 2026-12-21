// CORESUB5 items 8 and 14: a once-per-customer discount and its bulk codes (cm__discount_redeem_codes, PR #137), on a subscription contract and at
// checkout. Through the real Admin GraphQL, Admin REST and Storefront routes, against a contract made by the real checkout and Stripe events
// (FakeStripe). The seeded Large Tee is 9.00 CAD; ONCE is 10 percent off, once per customer, with bulk codes ONCE-B1 and ONCE-B2.
//   A bulk code given to a contract's draft is refused for what it is, before anything reaches Stripe, and takes no use.
//   ONCE committed on Dee's contract (its first code) is a use: at checkout Dee gets neither ONCE nor its bulk codes; Eve, who never used it, does.
//   The pricing query resolves the email. A known customer adds just one statement for
//   prior discount uses on both orders and contracts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { discountCodes, discountRedeemCodes, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("a once-per-customer discount and its bulk codes, on a subscription contract and at checkout", () => {
  let w: World;
  let restoreLog: () => void;
  let contractGid: string;

  const ok = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ERRORS = "userErrors { field message code }";
  const openDraft = async () => (await ok(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid })).subscriptionContractUpdate.draft.id as string;
  const apply = async (draft: string, code: string) =>
    (await ok(`mutation($d: ID!, $c: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $c) { ${ERRORS} } }`, { d: draft, c: code })).subscriptionDraftDiscountCodeApply.userErrors;
  const commit = async (draft: string) => (await ok(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`, { d: draft })).subscriptionDraftCommit.userErrors;
  /** Storefront cartCreate: two Large Tees, `code`, `email`. Which codes the cart applies. */
  const cartWith = async (code: string, email: string) => {
    const { json } = await w.storefront(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { discountCodes { code applicable } } userErrors { message } } }`,
      { input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 2 }], discountCodes: [code], buyerIdentity: { email, countryCode: "CA" } } });
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data.cartCreate.cart.discountCodes as { code: string; applicable: boolean }[];
  };
  const uses = async () => ({
    ONCE: (await w.t.db.select({ n: discountCodes.usedCount }).from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, "ONCE"))))[0].n,
    ...Object.fromEntries((await w.t.db.select({ code: discountRedeemCodes.code, n: discountRedeemCodes.usedCount }).from(discountRedeemCodes).where(eq(discountRedeemCodes.orgId, w.shop.orgId))).map((r) => [r.code, r.n])),
  });
  /** How many statements loadPricingInputs sends for a cart of `email`. */
  const statementsFor = async (email: string | null) => {
    const query = pg.Client.prototype.query;
    let n = 0;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) { n++; return (query as (...a: unknown[]) => unknown).apply(this, args); } as typeof query;
    try {
      await loadPricingInputs(w.t.db, w.shop.orgId, { buyerEmail: email, buyerCountry: "CA", deliveryAddress: null, currency: "CAD" });
    } finally {
      pg.Client.prototype.query = query;
    }
    return n;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subonce", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "dee@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "dee@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const [row] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    contractGid = `gid://shopify/SubscriptionContract/${row.legacyId}`;
    const made = await ok(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`,
      { input: { code: "ONCE", appliesOncePerCustomer: true, customerGets: { value: { percentage: 0.1 }, items: { all: true } }, recurringCycleLimit: 2 } });
    assert.deepEqual(made.discountCodeBasicCreate.userErrors, []);
    const [once] = await w.t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, "ONCE")));
    const res = await w.admin(`/discounts/${once.id}/redeem-codes`, { codes: ["ONCE-B1", "ONCE-B2"] });
    assert.equal(res.status, 201, await res.clone().text());
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("pricing looks up the buyer in the shop read and checks past order and contract discounts together", async () => {
    const anonymous = await statementsFor(null);
    const unknown = await statementsFor("unknown@example.com");
    const known = await statementsFor("dee@example.com");
    assert.deepEqual([anonymous, known], [1, 2]);
    assert.equal(unknown, anonymous);
    assert.equal(known - anonymous, 1);
  });

  test("a bulk code given to the contract's draft is refused for what it is, before Stripe, and takes no use", async () => {
    const draft = await openDraft();
    const [calls, coupons, before] = [w.stripe.subscriptionCalls.length, w.stripe.coupons.length, await uses()];
    assert.deepEqual(await apply(draft, "ONCE-B1"), [{ field: ["redeemCode"], code: "INVALID",
      message: "ONCE-B1 is one of the bulk codes of discount ONCE: a subscription contract takes a discount by its own code" }]);
    assert.deepEqual(await commit(draft), [], "the draft commits with no discount");
    assert.deepEqual([w.stripe.subscriptionCalls.length - calls, w.stripe.coupons.length - coupons, await uses()], [0, 0, before], "nothing reached Stripe, and no use was taken");
  });

  test("ONCE committed on Dee's contract is her use: at checkout neither ONCE nor its bulk codes apply for her; Eve gets ONCE-B2", async () => {
    const draft = await openDraft();
    assert.deepEqual(await apply(draft, "ONCE"), []);
    assert.deepEqual(await commit(draft), []);
    assert.deepEqual(await uses(), { ONCE: 1, "ONCE-B1": 0, "ONCE-B2": 0 });
    assert.deepEqual(await cartWith("ONCE", "dee@example.com"), [{ code: "ONCE", applicable: false }]);
    assert.deepEqual(await cartWith("ONCE-B1", "dee@example.com"), [{ code: "ONCE-B1", applicable: false }]);
    assert.deepEqual(await cartWith("ONCE-B2", "eve@example.com"), [{ code: "ONCE-B2", applicable: true }]);
    assert.deepEqual(await uses(), { ONCE: 1, "ONCE-B1": 0, "ONCE-B2": 0 }, "a cart takes no use: #137 counts at the checkout");
  });
});
