// CORE-SUB-1: two shops in one database, each with a subscription contract, a billing attempt, a saved card and an open draft, all made through the
// real checkout, Stripe webhook and Admin GraphQL routes. Shop B asks for every object by gid and by list: it sees its own and never shop A's.
// The shops are told apart by hand-written values: shop A's subscriber buys 2 of the Large tee (bea@example.com), shop B's buys 3 (bo@example.com).
// Both shops count their legacy ids from the same start, so the two contracts and the two customers share their legacy ids: a lookup by legacy gid
// that forgets the shop finds the other shop's row.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop, stripeEvent } from "../checkout/test-support.ts";
import { customers, products, sellingPlans, subscriptionBillingAttempts, subscriptionContracts } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, registerBillingRoute, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const TOKEN_B = testKey("tenancy-shop-b-admin-token");

/** What each shop holds, as shop B's API would show it. */
type Made = { orgId: string; contractGid: string; customerGid: string; attemptGid: string; draftGid: string; cardGid: string };

describe("Admin GraphQL subscriptions: one shop never sees another shop's contracts, attempts, cards or drafts", () => {
  let w: World;
  let restoreLog: () => void;
  let a: Made;
  let b: Made;

  const gql = async (token: string, document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };

  /** A contract, a paid renewal (its billing attempt), a saved card and an open draft in one shop, through the real routes. */
  async function make(shopWorld: World, token: string, quantity: number, email: string, subscription: string): Promise<Made> {
    const orgId = shopWorld.shop.orgId;
    const admin = (path: string, body: Json) => w.app.request(`/admin/v1/orgs/${orgId}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const group = await admin("/selling-plan-groups", GROUP_BODY(shopWorld.product.id));
    assert.equal(group.status, 201, await group.text());
    const [plan] = await w.t.db.select().from(sellingPlans).where(and(eq(sellingPlans.orgId, orgId), eq(sellingPlans.name, "Every week")));
    const started = await startCheckout(shopWorld, await planCart(shopWorld.shop, [{ variant: shopWorld.shop.B, quantity, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], email));
    assert.equal((await deliver(w.app, orgId, subscriptionSessionEvent(shopWorld, started, { email, subscription }))).status, 200);
    assert.equal((await deliver(w.app, orgId, subscriptionEvent(shopWorld, "created", started.checkout.id, { id: subscription }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, orgId));
    const paid = invoiceObject(shopWorld, started.checkout.id, { id: `in_renewal_${subscription}`, total: 900 * quantity, subscription });
    assert.equal((await deliver(w.app, orgId, stripeEvent("invoice.paid", paid))).status, 200);
    const [attempt] = await w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, orgId));
    const card = {
      id: `pm_${subscription}`, object: "payment_method", type: "card", created: 1_900_000_000, livemode: false, metadata: {}, customer: IDS.customer,
      billing_details: { name: email, email: null, phone: null, address: null }, card: { brand: "visa", last4: quantity === 2 ? "4242" : "5555", exp_month: 8, exp_year: 2031 },
    };
    assert.equal((await deliver(w.app, orgId, stripeEvent("payment_method.attached", card))).status, 200);
    const [customer] = await w.t.db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, contract.customerId)));
    const contractGid = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
    const opened = await gql(token, `mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } userErrors { message } } }`, { id: contractGid });
    assert.deepEqual(opened.subscriptionContractUpdate.userErrors, []);
    const methods = await gql(token, `query($id: ID!) { customer(id: $id) { paymentMethods(first: 5) { nodes { id } } } }`, { id: `gid://shopify/Customer/${customer.legacyId}` });
    return {
      orgId, contractGid, customerGid: `gid://shopify/Customer/${customer.legacyId}`, attemptGid: `gid://shopify/SubscriptionBillingAttempt/${attempt.id}`,
      draftGid: opened.subscriptionContractUpdate.draft.id, cardGid: methods.customer.paymentMethods.nodes[0].id,
    };
  }

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("tenancy", { flatShippingMinor: 0n });
    a = await make(w, ADMIN_TOKEN, 2, "bea@example.com", "sub_tenancy_a");
    const shopB = await seedShop(w.t.db, { stockA: 1000, stockB: 1000, flatShippingMinor: 0n });
    await registerBillingRoute(w.t.db, shopB.orgId);
    await seedKey(w.t.db, shopB.orgId, TOKEN_B);
    const [productB] = await w.t.db.select().from(products).where(eq(products.orgId, shopB.orgId));
    const worldB = { ...w, shop: shopB, product: productB } as World;
    b = await make(worldB, TOKEN_B, 3, "bo@example.com", "sub_tenancy_b");
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("the two shops' contracts and customers share their legacy ids, so only the shop tells them apart", () => {
    assert.equal(a.contractGid, b.contractGid);
    assert.equal(a.customerGid, b.customerGid);
    assert.notEqual(a.orgId, b.orgId);
  });

  test("subscriptionContracts and subscriptionContract show shop B its own contract only", async () => {
    const LINES = "lines(first: 5) { nodes { quantity } } customer { email }";
    const list = await gql(TOKEN_B, `{ subscriptionContracts(first: 10) { nodes { id ${LINES} } } }`);
    assert.deepEqual(list.subscriptionContracts.nodes, [{ id: b.contractGid, lines: { nodes: [{ quantity: 3 }] }, customer: { email: "bo@example.com" } }]);
    const one = await gql(TOKEN_B, `query($id: ID!) { subscriptionContract(id: $id) { id ${LINES} } }`, { id: b.contractGid });
    assert.deepEqual(one.subscriptionContract, { id: b.contractGid, lines: { nodes: [{ quantity: 3 }] }, customer: { email: "bo@example.com" } });
    // The same document as shop A: its own.
    const ownA = await gql(ADMIN_TOKEN, `{ subscriptionContracts(first: 10) { nodes { lines(first: 5) { nodes { quantity } } } } }`);
    assert.deepEqual(ownA.subscriptionContracts.nodes, [{ lines: { nodes: [{ quantity: 2 }] } }]);
  });

  test("subscriptionBillingAttempts and subscriptionBillingAttempt show shop B its own attempt only", async () => {
    const list = await gql(TOKEN_B, `{ subscriptionBillingAttempts(first: 10) { nodes { id } } }`);
    assert.deepEqual(list.subscriptionBillingAttempts.nodes, [{ id: b.attemptGid }]);
    const theirs = await gql(TOKEN_B, `query($id: ID!) { subscriptionBillingAttempt(id: $id) { id } }`, { id: a.attemptGid });
    assert.equal(theirs.subscriptionBillingAttempt, null);
    const own = await gql(TOKEN_B, `query($id: ID!) { subscriptionBillingAttempt(id: $id) { id } }`, { id: b.attemptGid });
    assert.deepEqual(own.subscriptionBillingAttempt, { id: b.attemptGid });
  });

  test("Customer.paymentMethods and Customer.subscriptionContracts show shop B its own card and contract only", async () => {
    const got = await gql(TOKEN_B, `query($id: ID!) { customer(id: $id) { email paymentMethods(first: 5) { nodes { id instrument { ... on CustomerCreditCard { lastDigits } } } }
      subscriptionContracts(first: 5) { nodes { id lines(first: 5) { nodes { quantity } } } } } }`, { id: b.customerGid });
    assert.deepEqual(got.customer, {
      email: "bo@example.com", paymentMethods: { nodes: [{ id: b.cardGid, instrument: { lastDigits: "5555" } }] },
      subscriptionContracts: { nodes: [{ id: b.contractGid, lines: { nodes: [{ quantity: 3 }] } }] },
    });
  });

  test("subscriptionDraft shows shop B its own draft, and nothing for shop A's", async () => {
    const DRAFT = `query($id: ID!) { subscriptionDraft(id: $id) { id lines(first: 5) { nodes { quantity } } } }`;
    assert.equal((await gql(TOKEN_B, DRAFT, { id: a.draftGid })).subscriptionDraft, null);
    assert.deepEqual((await gql(TOKEN_B, DRAFT, { id: b.draftGid })).subscriptionDraft, { id: b.draftGid, lines: { nodes: [{ quantity: 3 }] } });
  });
});
