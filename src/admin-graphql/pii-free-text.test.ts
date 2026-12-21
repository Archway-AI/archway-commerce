// Words a caller or Stripe wrote about one buyer are hidden from an agent key without customer_pii: a hold's handle and notes, and why a renewal payment failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json } from "../subscriptions/test-support.ts";
import { sellingPlans } from "../db/schema.ts";

test("an agent key without customer_pii reads no hold handle or notes and no payment failure message", async () => {
  const restoreLog = setLogSink(() => {});
  const w = await world("agqlfreetext", { flatShippingMinor: 0n });
  try {
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "mia@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "mia@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const declined = invoiceObject(w, started.checkout.id, { id: "in_declined_2", total: 900 });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_failed", { ...declined, last_finalization_error: { code: "card_declined", message: "PIIWORDS bank ref" } }))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId));
    const owner = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: owner.id })).key;

    const gql = async (key: string, query: string): Promise<Json> => {
      const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": key }, body: JSON.stringify({ query }) });
      const body = await res.json() as Json;
      assert.equal(body.errors, undefined, JSON.stringify(body.errors));
      return body.data;
    };
    const orderGid = `gid://shopify/Order/${order.legacyId}`;
    const [{ id: foId }] = (await gql(ADMIN_TOKEN, `{ order(id: "${orderGid}") { fulfillmentOrders(first: 1) { nodes { id } } } }`)).order.fulfillmentOrders.nodes;
    const held = await gql(ADMIN_TOKEN, `mutation { fulfillmentOrderHold(id: "${foId}", fulfillmentHold: { reason: OTHER, handle: "PIIWORDS-555", reasonNotes: "PIIWORDS lives here" }) { userErrors { message } } }`);
    assert.deepEqual(held.fulfillmentOrderHold.userErrors, []);
    const read = `{ order(id: "${orderGid}") { fulfillmentOrders(first: 1) { nodes { fulfillmentHolds { handle reasonNotes } } } }
      subscriptionContracts(first: 1) { nodes { billingAttempts(first: 5) { nodes { errorCode errorMessage } } } } }`;
    const shown = await gql(ADMIN_TOKEN, read);
    assert.ok(JSON.stringify(shown).includes("PIIWORDS bank ref"), "the shared admin token reads it");
    assert.ok(JSON.stringify(shown).includes("PIIWORDS-555"));
    const hidden = await gql(agent, read);
    assert.ok(!JSON.stringify(hidden).includes("PIIWORDS"), JSON.stringify(hidden));
    const rest = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}`, { headers: { authorization: `Bearer ${agent}` } });
    assert.equal(rest.status, 200);
    assert.ok(!(await rest.text()).includes("PIIWORDS"), "the REST order view");
    const fos = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/fulfillment-orders`, { headers: { authorization: `Bearer ${agent}` } });
    assert.equal(fos.status, 200);
    const fosText = await fos.text();
    assert.ok(fosText.includes("reasonNotes") && !fosText.includes("PIIWORDS"), fosText);
  } finally {
    restoreLog();
    await w.t.drop();
  }
});
