// Checkout contracts inherit the original shipping address until a subscription draft overrides it.
// The original order stays protected while the contract can renew.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { orders, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const CALGARY = { firstName: "Ada", lastName: "Lovelace", address1: "100 7 Ave SW", city: "Calgary", provinceCode: "AB", countryCode: "CA", zip: "T2P 1J9" };
const VANCOUVER = { firstName: "Ada", lastName: "Lovelace", address1: "800 Robson St", city: "Vancouver", provinceCode: "BC", countryCode: "CA", zip: "V6Z 3B7" };

describe("the first order of a subscription keeps its shipping address while the subscription runs", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;

  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.checkoutId, checkoutId))))[0];
  const orderRow = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("originaddr", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "ada@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
  });
  after(async () => {
    await settleBackgroundEmails();
    restoreLog();
    await w.t.drop();
  });

  test("while the contract runs, the edit is refused (REST 409, GraphQL userError) and the next renewal ships where the contract was set up", async () => {
    const contract = await contractRow();
    const origin = await orderRow(contract.originOrderId!);
    const rest = await w.admin(`/orders/${origin.number}`, { shippingAddress: CALGARY }, "PATCH");
    assert.equal(rest.status, 409);
    assert.match(((await rest.json()) as Json).error, /subscription/);
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
      body: JSON.stringify({ query: `mutation($input: OrderInput!) { orderUpdate(input: $input) { order { id } userErrors { field message } } }`,
        variables: { input: { id: `gid://shopify/Order/${origin.legacyId}`, shippingAddress: CALGARY } } }),
    });
    const body = (await res.json()) as Json;
    assert.equal(body.data.orderUpdate.order, null);
    assert.match(body.data.orderUpdate.userErrors[0].message, /subscription/);
    assert.deepEqual((await orderRow(origin.id)).shippingAddress, origin.shippingAddress, "the first order's address is unchanged");

    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: "in_origin_1", total: 1800 })))).status, 200);
    const [renewal] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, "in_origin_1")));
    assert.deepEqual(renewal.shippingAddress, origin.shippingAddress, "the renewal ships where the contract was set up");
    // On a Stripe Tax shop the renewal was taxed for the first order's Ontario address: a move to Alberta is refused, and nothing changes.
    await w.t.pool.query("update base.cm__shops set tax_mode = 'stripe_tax' where org_id = $1", [w.shop.orgId]);
    try {
      const refused = await w.admin(`/orders/${renewal.number}`, { shippingAddress: CALGARY }, "PATCH");
      assert.equal(refused.status, 409);
      assert.match(((await refused.json()) as Json).error, /Stripe Tax/);
      assert.deepEqual((await orderRow(renewal.id)).version, renewal.version);
      // The first order is no renewal: the running contract refuses its move, as on any shop.
      const first = await w.admin(`/orders/${origin.number}`, { shippingAddress: CALGARY }, "PATCH");
      assert.equal(first.status, 409);
      assert.match(((await first.json()) as Json).error, /started a subscription that is still running/);
    } finally {
      await w.t.pool.query("update base.cm__shops set tax_mode = 'none' where org_id = $1", [w.shop.orgId]);
    }
    // A shop without Stripe Tax: the renewal is an ordinary order, and moves to another province (src/admin-graphql/subscription-stripe-tax.test.ts has the API contract's).
    const moved = await w.admin(`/orders/${renewal.number}`, { shippingAddress: CALGARY }, "PATCH");
    assert.equal(moved.status, 200, await moved.clone().text());
    assert.equal(((await orderRow(renewal.id)).shippingAddress as Json).provinceCode, "AB");
  });

  // On a Stripe Tax shop too. The first order was never a renewal, and a renewal of a contract that has ended renews nothing more.
  test("once the contract has ended, the first order and its renewal are ordinary orders, also on a Stripe Tax shop", async () => {
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "deleted", checkoutId, { status: "canceled" }))).status, 200);
    const contract = await contractRow();
    assert.equal(contract.status, "cancelled");
    const [renewal] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, "in_origin_1")));
    await w.t.pool.query("update base.cm__shops set tax_mode = 'stripe_tax' where org_id = $1", [w.shop.orgId]);
    try {
      const res = await w.admin(`/orders/${(await orderRow(contract.originOrderId!)).number}`, { shippingAddress: CALGARY }, "PATCH");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(((await orderRow(contract.originOrderId!)).shippingAddress as Json).provinceCode, "AB");
      const moved = await w.admin(`/orders/${renewal.number}`, { shippingAddress: VANCOUVER }, "PATCH");
      assert.equal(moved.status, 200, await moved.clone().text());
      assert.equal(((await orderRow(renewal.id)).shippingAddress as Json).provinceCode, "BC");
    } finally {
      await w.t.pool.query("update base.cm__shops set tax_mode = 'none' where org_id = $1", [w.shop.orgId]);
    }
  });
});

// A checkout in Ontario, typed as "Ontario", is taxed in the province Shopify's input names "ON". Its renewal is compared by
// region, not by spelling: a new street in Ontario is an ordinary edit, and Alberta or another country is still refused.
describe("a Stripe Tax renewal's region is the province, however it is spelled", () => {
  let w: World;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("originspell", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "ada@example.com"));
    const session = subscriptionSessionEvent(w, started, { email: "ada@example.com", address: { country: "CA", state: "Ontario", postalCode: "M5V 1A1" } });
    assert.equal((await deliver(w.app, w.shop.orgId, session)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, started.checkout.id, { id: "in_spell_1", total: 1800 })))).status, 200);
    await w.t.pool.query("update base.cm__shops set tax_mode = 'stripe_tax' where org_id = $1", [w.shop.orgId]);
  });
  after(async () => {
    await settleBackgroundEmails();
    restoreLog();
    await w.t.drop();
  });

  test("a new street in Ontario, given as ON, is an ordinary edit; Alberta and the United States are refused", async () => {
    const [renewal] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, "in_spell_1")));
    const at = renewal.shippingAddress as Json;
    assert.deepEqual([at.province, at.provinceCode], ["Ontario", null], "the setup: the checkout's state is kept as typed");
    const patch = (address: Json) => w.admin(`/orders/${renewal.number}`, { shippingAddress: address }, "PATCH");
    // Another street, the same postal code: the province is the only other spelling.
    const bay = { firstName: "Ada", lastName: "Lovelace", address1: "2 Main St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" };
    const moved = await patch(bay);
    assert.equal(moved.status, 200, await moved.clone().text());
    const [entry] = (await w.t.pool.query("select message from base.cm__order_comments where org_id = $1 and order_id = $2", [w.shop.orgId, renewal.id])).rows;
    assert.equal(entry.message, "Changed the shipping address.", "the timeline does not call Ontario another region");
    for (const elsewhere of [CALGARY, { ...bay, address1: "400 Broad St", city: "Seattle", provinceCode: "WA", countryCode: "US", zip: "98109" }]) {
      const res = await patch(elsewhere);
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as Json).error, /Stripe Tax/);
    }
  });
});
