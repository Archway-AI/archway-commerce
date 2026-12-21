// A once-per-customer discount committed on a customer's subscription contract is a use: a checkout that customer pays later with the same discount
// is held for a person at the order, as one after a paid order that used it is. The order-time check (orders.ts
// ensureOrder) catches what the cart could not: a guest who gives the email only at Stripe's page, a checkout opened before the contract's commit,
// and the discount's bulk codes. Real cart, checkout, Admin GraphQL and signed Stripe events; Postgres; FakeStripe.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { discountCodes, orders, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const HELD = (code: string) => `Discount ${code} is once per customer and dee@example.com has used it before`;

describe("once per customer: a discount committed on Dee's contract holds her later checkout with it", () => {
  let w: World;
  let restoreLog: () => void;
  let contractGid: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("oncecontract", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "dee@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "dee@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    contractGid = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
  });
  after(async () => { restoreLog(); await settleBackgroundEmails(); await w.t.drop(); });

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ERRORS = "userErrors { field message code }";
  const createOnce = async (code: string) => {
    const input = { code, appliesOncePerCustomer: true, customerGets: { value: { percentage: 0.1 }, items: { all: true } }, recurringCycleLimit: 2 };
    assert.deepEqual((await gql(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, { input })).discountCodeBasicCreate.userErrors, []);
  };
  /** Commits `code` on Dee's contract, in place of the discount it had (a contract takes one; the one removed stays a use). */
  const onContract = async (code: string) => {
    const draft = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid })).subscriptionContractUpdate.draft.id;
    for (const { id } of (await gql(`query($id: ID!) { subscriptionDraft(id: $id) { discounts(first: 5) { nodes { ... on SubscriptionManualDiscount { id } } } } }`, { id: draft })).subscriptionDraft.discounts.nodes) {
      assert.deepEqual((await gql(`mutation($d: ID!, $id: ID!) { subscriptionDraftDiscountRemove(draftId: $d, discountId: $id) { ${ERRORS} } }`, { d: draft, id })).subscriptionDraftDiscountRemove.userErrors, []);
    }
    assert.deepEqual((await gql(`mutation($d: ID!, $c: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $c) { ${ERRORS} } }`, { d: draft, c: code })).subscriptionDraftDiscountCodeApply.userErrors, []);
    assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { ${ERRORS} } }`, { d: draft })).subscriptionDraftCommit.userErrors, []);
  };
  /** A one-time checkout of Small x1 with `code`; the cart knows `cartEmail` (null: a guest). */
  const checkout = async (code: string, cartEmail: string | null) => {
    const input = { lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }], discountCodes: [code], ...(cartEmail ? { buyerIdentity: { email: cartEmail } } : {}) };
    const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input });
    assert.ok(cart, JSON.stringify(userErrors));
    const started = await startCheckout(w, { token: cart.credentials.token, key: cart.credentials.key, id: cart.cart.id });
    assert.equal(started.checkout.discountMinor, 200n, "the checkout takes the code: 10 percent of 20.00");
    return started;
  };
  /** Stripe's page is paid with `email`: the order the checkout makes, its discount and why it waits for a person. */
  let n = 0;
  const pay = async (started: Awaited<ReturnType<typeof checkout>>, email: string) => {
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_once_${++n}` }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
    return { discount: order.discountMinor, hold: order.holdReason };
  };

  test("ONCE1 on Dee's contract; a guest checkout with ONCE1 paid with Dee's email at Stripe's page is held", async () => {
    await createOnce("ONCE1");
    await onContract("ONCE1");
    const started = await checkout("ONCE1", null);
    assert.deepEqual(await pay(started, "dee@example.com"), { discount: 200n, hold: HELD("ONCE1") });
  });

  test("Dee's checkout with ONCE2 is open (the cart knows her); ONCE2 is committed on her contract; then she pays: held", async () => {
    await createOnce("ONCE2");
    const started = await checkout("ONCE2", "dee@example.com");
    await onContract("ONCE2");
    assert.deepEqual(await pay(started, "dee@example.com"), { discount: 200n, hold: HELD("ONCE2") });
  });

  test("ONCE3 on Dee's contract; a guest pays with ONCE3's bulk code ONCE3-B1 and Dee's email: held", async () => {
    await createOnce("ONCE3");
    const [row] = await w.t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, "ONCE3")));
    assert.equal((await w.admin(`/discounts/${row.id}/redeem-codes`, { codes: ["ONCE3-B1"] })).status < 300, true);
    await onContract("ONCE3");
    const started = await checkout("ONCE3-B1", null);
    assert.deepEqual(await pay(started, "dee@example.com"), { discount: 200n, hold: HELD("ONCE3") });
  });

  test("control: Eve, who has no contract, pays a guest checkout with ONCE1: not held", async () => {
    const started = await checkout("ONCE1", null);
    assert.deepEqual(await pay(started, "eve@example.com"), { discount: 200n, hold: null });
  });
});
