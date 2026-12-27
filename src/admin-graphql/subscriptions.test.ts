// CORE-SUB-1 phase 1: subscription contracts and billing attempts read through the real Admin GraphQL route, against a contract made by the real
// checkout and Stripe events (FakeStripe). Expected values are written out by hand from the setup: product B at 10.00 CAD, the weekly plan at 10
// percent off (9.00), two of them, a shop that ships free, one paid renewal and one declined renewal.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { query } from "../customer/test-support.ts";
import { withTx } from "../db/client.ts";
import { customers, media, orders, outbox, sellingPlans, subscriptionBillingAttempts, subscriptionContracts, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";

const T0 = Math.floor(Date.UTC(2026, 11, 1) / 1000);

describe("Admin GraphQL: subscription contracts and billing attempts", () => {
  let w: World;
  let restoreLog: () => void;
  let token: string;
  let planGid: string;
  const admin = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const settle = () => Promise.all([settleBackgroundEmails(), settleBackgroundDeliveries(), settleWebhookDeliveries()]);
  /** Every row a read could touch, to prove the reads change none. */
  const snapshot = async () => JSON.stringify(await Promise.all([
    w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)).orderBy(asc(subscriptionContracts.id)),
    w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId)).orderBy(asc(subscriptionBillingAttempts.id)),
    w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number)),
    w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.id)),
  ]), (_k, v) => typeof v === "bigint" ? v.toString() : v);

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqlsubs", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    planGid = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: planGid }], "mia@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "mia@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const paid = invoiceObject(w, started.checkout.id, { id: "in_paid_2", total: 1800, periodEnd: T0 + 7 * 86400 });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", paid))).status, 200);
    const declined = invoiceObject(w, started.checkout.id, { id: "in_declined_3", total: 1800 });
    const failed = stripeEvent("invoice.payment_failed", { ...declined, last_finalization_error: { code: "card_declined", message: "Your card was declined." } });
    assert.equal((await deliver(w.app, w.shop.orgId, failed)).status, 200);
    token = (await w.signIn("mia@example.com")).tokens.access_token;
    await settle();
    const mediaId = randomUUID();
    await w.t.db.insert(media).values({
      orgId: w.shop.orgId, id: mediaId, legacyId: 501n, productId: w.product.id, kind: "image",
      url: "https://cdn.example.test/large.jpg", alt: "Large tee",
    });
    await w.t.db.update(variants).set({ mediaId }).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, w.shop.B.id)));
  });
  after(async () => {
    await settle();
    restoreLog();
    await w.t.drop();
  });

  const CONTRACT_FIELDS = `
    id status currencyCode revisionId nextBillingDate note lastPaymentStatus lastBillingAttemptErrorType lineCount
    billingPolicy { interval intervalCount minCycles maxCycles } deliveryPolicy { interval intervalCount }
    deliveryPrice { amount currencyCode }
    lines(first: 5) { nodes {
      title variantTitle sku quantity sellingPlanId sellingPlanName variantId productId currentPrice { amount currencyCode } lineDiscountedPrice { amount } customAttributes { key value }
      variantImage { url altText }
      pricingPolicy {
        basePrice { amount currencyCode }
        cycleDiscounts {
          afterCycle adjustmentType computedPrice { currencyCode amount }
          adjustmentValue { ... on MoneyV2 { currencyCode amount } ... on SellingPlanPricingPolicyPercentageValue { percentage } }
        }
      }
    } }
    discounts(first: 5) { nodes { id } }
    customer { id email }
    originOrder { id }
    orders(first: 5) { nodes { id } }
    deliveryMethod { __typename ... on SubscriptionDeliveryMethodShipping { address { address1 city } shippingOption { title } } }
    billingAttempts(first: 5) { nodes { id ready errorCode errorMessage order { id } } }`;

  test("subscriptionContracts and subscriptionContract show the contract the checkout made, its lines, policies, orders and attempts", async () => {
    const before = await snapshot();
    const c = await contractRow();
    const [customer] = await w.t.db.select().from(customers).where(eq(customers.id, c.customerId));
    const [origin, renewal] = await w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
    const data = await admin(`query($id: ID!) { subscriptionContracts(first: 10) { nodes { ${CONTRACT_FIELDS} } } subscriptionContract(id: $id) { id } }`, { id: `gid://shopify/SubscriptionContract/${c.legacyId}` });
    assert.equal(data.subscriptionContracts.nodes.length, 1);
    const node = data.subscriptionContracts.nodes[0];
    assert.equal(data.subscriptionContract.id, node.id);
    assert.equal(node.id, `gid://shopify/SubscriptionContract/${c.legacyId}`);
    assert.deepEqual(
      [node.status, node.currencyCode, node.note, node.lastPaymentStatus, node.lastBillingAttemptErrorType, node.lineCount],
      ["ACTIVE", "CAD", null, "FAILED", "PAYMENT_ERROR", 1],
    );
    assert.deepEqual(node.billingPolicy, { interval: "WEEK", intervalCount: 1, minCycles: null, maxCycles: null });
    assert.deepEqual(node.deliveryPolicy, { interval: "WEEK", intervalCount: 1 });
    assert.deepEqual(node.deliveryPrice, { amount: "0.0", currencyCode: "CAD" });
    assert.deepEqual(node.lines.nodes, [{
      title: "Tee", variantTitle: "Large", sku: null, quantity: 2, sellingPlanId: planGid, sellingPlanName: "Every week",
      variantId: w.shop.B.gid, productId: `gid://shopify/Product/${w.product.legacyId}`,
      variantImage: { url: "https://cdn.example.test/large.jpg", altText: "Large tee" },
      pricingPolicy: { basePrice: { amount: "9.0", currencyCode: "CAD" }, cycleDiscounts: [] },
      currentPrice: { amount: "9.0", currencyCode: "CAD" }, lineDiscountedPrice: { amount: "18.0" }, customAttributes: [],
    }]);
    assert.deepEqual(node.discounts.nodes, []);
    assert.deepEqual(node.customer, { id: `gid://shopify/Customer/${customer.legacyId}`, email: "mia@example.com" });
    assert.deepEqual(node.originOrder, { id: `gid://shopify/Order/${origin.legacyId}` });
    assert.deepEqual(node.orders.nodes, [{ id: `gid://shopify/Order/${origin.legacyId}` }, { id: `gid://shopify/Order/${renewal.legacyId}` }]);
    assert.equal(node.billingAttempts.nodes.length, 2);
    const [success, failure] = node.billingAttempts.nodes;
    assert.deepEqual([success.ready, success.errorCode, success.errorMessage, success.order], [true, null, null, { id: `gid://shopify/Order/${renewal.legacyId}` }]);
    assert.deepEqual([failure.ready, failure.errorCode, failure.errorMessage, failure.order], [true, "CARD_DECLINED", "Your card was declined.", null]);
    assert.equal(await snapshot(), before, "a read changes no row");
  });

  test("the Customer Account API shows the same contract", async () => {
    const c = await contractRow();
    const fields = "id status currencyCode revisionId nextBillingDate lastPaymentStatus billingPolicy { interval } lines(first: 5) { nodes { id title quantity currentPrice { amount } } }";
    const res = await query(w.c, token, `{ customer { subscriptionContracts(first: 5) { nodes { ${fields} } } } }`);
    assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
    const theirs = res.json.data.customer.subscriptionContracts.nodes;
    const ours = await admin(`query($id: ID!) { subscriptionContract(id: $id) { ${fields} } }`, { id: `gid://shopify/SubscriptionContract/${c.legacyId}` });
    assert.deepEqual(ours.subscriptionContract, theirs[0]);
    assert.equal(ours.subscriptionContract.revisionId, String(c.version));
  });

  test("subscriptionContracts filters by status and id; subscriptionBillingAttempts filters by error code; unknown ids are null", async () => {
    const c = await contractRow();
    const data = await admin(`{
      active: subscriptionContracts(first: 5, query: "status:active") { nodes { id } }
      paused: subscriptionContracts(first: 5, query: "status:paused") { nodes { id } }
      byId: subscriptionContracts(first: 5, query: "id:${c.legacyId}") { nodes { id } }
      declined: subscriptionBillingAttempts(first: 5, query: "error_code:CARD_DECLINED") { nodes { id errorCode subscriptionContract { id } } }
      all: subscriptionBillingAttempts(first: 5) { nodes { id } }
      missing: subscriptionContract(id: "gid://shopify/SubscriptionContract/999999") { id }
    }`);
    const id = `gid://shopify/SubscriptionContract/${c.legacyId}`;
    assert.deepEqual([data.active.nodes, data.paused.nodes, data.byId.nodes], [[{ id }], [], [{ id }]]);
    assert.equal(data.all.nodes.length, 2);
    assert.equal(data.declined.nodes.length, 1);
    assert.deepEqual([data.declined.nodes[0].errorCode, data.declined.nodes[0].subscriptionContract], ["CARD_DECLINED", { id }]);
    const one = await admin(`query($id: ID!) { subscriptionBillingAttempt(id: $id) { id errorCode } }`, { id: data.declined.nodes[0].id });
    assert.deepEqual(one.subscriptionBillingAttempt, { id: data.declined.nodes[0].id, errorCode: "CARD_DECLINED" });
    assert.equal(data.missing, null);
  });

  test("an app without read_all_orders does not see orders older than 60 days through a contract, as it does not see them directly", async () => {
    const appFor = (scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, w.shop.orgId, { title: `Window app ${scopes.length}`, kind: "custom", scopes }, "test");
      const token = (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
      return { id: app.id, token };
    });
    const read = async (app: { id: string; token: string }) => {
      const c = await contractRow();
      assert.equal((await w.admin(`/subscription-contracts/${c.id}/app`, { appId: app.id })).status, 200);
      const [origin] = await w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
      const res = await w.app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": app.token },
        body: JSON.stringify({ query: `query($c: ID!, $o: ID!) { order(id: $o) { id } subscriptionContract(id: $c) {
          deliveryMethod { __typename } lines(first: 1) { nodes { variantImage { url } pricingPolicy { basePrice { amount } } } }
          originOrder { id } orders(first: 5) { nodes { id } } billingAttempts(first: 5) { nodes { order { id } } } } }`,
        variables: { c: `gid://shopify/SubscriptionContract/${c.legacyId}`, o: `gid://shopify/Order/${origin.legacyId}` } }),
      });
      const body = (await res.json()) as { data: any; errors?: unknown };
      assert.equal(body.errors, undefined, JSON.stringify(body.errors));
      const s = body.data.subscriptionContract;
      assert.deepEqual(s.lines.nodes, [{ variantImage: null, pricingPolicy: { basePrice: { amount: "9.0" } } }]);
      return { order: body.data.order, originOrder: s.originOrder, orders: s.orders.nodes.length, attemptOrders: s.billingAttempts.nodes.filter((n: any) => n.order).length, delivery: s.deliveryMethod };
    };
    await w.t.pool.query("update base.cm__orders set created_at = now() - interval '95 days' where org_id = $1", [w.shop.orgId]);
    const scopes = ["read_orders", "read_own_subscription_contracts"];
    assert.deepEqual(await read(await appFor(scopes)), { order: null, originOrder: null, orders: 0, attemptOrders: 0, delivery: null });
    const all = await read(await appFor([...scopes, "read_all_orders"]));
    assert.ok(all.order && all.originOrder, "read_all_orders still sees them");
    assert.deepEqual(all.delivery, { __typename: "SubscriptionDeliveryMethodShipping" });
    assert.equal(all.orders, 2);
    assert.equal(all.attemptOrders, 1);
  });
});
