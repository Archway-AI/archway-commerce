// A subscription contract's custom attributes (Shopify's SubscriptionContract.customAttributes) and the renewal order's note_attributes. A contract
// made at checkout starts with the attributes of the order that started it; staff change them through a draft; each renewal order carries them, as
// Shopify's renewal order carries the contract's. A contract made before the contract kept its own (db/0789) reads its origin order's.
// The Tee in Large at 10.00 CAD on the weekly plan at 10 percent off (9.00), two of them, a shop that ships free: each renewal bills 18.00.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orders, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { query } from "../customer/test-support.ts";

const GIFT = { key: "gift_message", value: "Happy birthday" };

describe("a subscription contract's custom attributes", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  let contractGid: string;
  let renewals = 0;

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const shown = async () => (await gql(`query($id: ID!) { subscriptionContract(id: $id) { customAttributes { key value } } }`, { id: contractGid })).subscriptionContract.customAttributes;
  /** A paid renewal invoice, and the order it made. */
  async function renew() {
    const id = `in_attrs_${++renewals}`;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id, total: 1800 })))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, id)));
    assert.ok(order, "the renewal made an order");
    return order;
  }

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("contractattrs", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    // taxes_included is a key only the Shopify importer may write (src/events/shopify/orders.ts reads it): a cart that names it does not pass it on.
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "ada@example.com",
      [GIFT, { key: "taxes_included", value: "true" }]);
    const started = await startCheckout(w, cart);
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    contractGid = `gid://shopify/SubscriptionContract/${(await contractRow()).legacyId}`;
  });
  after(async () => {
    await settleBackgroundEmails();
    restoreLog();
    await w.t.drop();
  });

  test("a contract made at checkout starts with its order's attributes, and the renewal order carries them as note_attributes", async () => {
    assert.deepEqual((await contractRow()).customAttributes, [GIFT]);
    assert.deepEqual(await shown(), [GIFT]);
    const order = await renew();
    assert.deepEqual(order.attributes, [GIFT]);
    const hook = await renderPayload({ db: w.t.db, orgId: w.shop.orgId, topic: "orders/create", shopDomain: "attrs.example", metafieldNamespaces: [], at: new Date() },
      { id: Number(order.legacyId) }) as Json;
    assert.deepEqual(hook.note_attributes, [{ name: "gift_message", value: "Happy birthday" }]);
    assert.equal(hook.taxes_included, false);
  });

  test("a draft refuses more than 50 attributes, and a key over 200 or a value over 1000 characters", async () => {
    const draftId = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } userErrors { message } } }`, { id: contractGid })).subscriptionContractUpdate.draft.id;
    const UPDATE = `mutation($d: ID!, $a: [AttributeInput!]) { subscriptionDraftUpdate(draftId: $d, input: { customAttributes: $a }) { draft { id } userErrors { field message code } } }`;
    for (const a of [
      Array.from({ length: 51 }, (_, i) => ({ key: `k${i}`, value: "v" })),
      [{ key: "k".repeat(201), value: "v" }],
      [{ key: "k", value: "v".repeat(1001) }],
    ]) {
      const r = (await gql(UPDATE, { d: draftId, a })).subscriptionDraftUpdate;
      assert.equal(r.draft, null);
      assert.deepEqual(r.userErrors.map((e: Json) => e.field), [["input", "customAttributes"]]);
    }
    const draft = (await gql(`query($id: ID!) { subscriptionDraft(id: $id) { customAttributes { key value } } }`, { id: draftId })).subscriptionDraft;
    assert.deepEqual(draft.customAttributes, [GIFT], "a refused update leaves the draft as it was");
  });

  test("staff change them through a draft: the contract keeps them on commit, and the next renewal order carries the new ones", async () => {
    const draftId = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id customAttributes { key value } } userErrors { message } } }`, { id: contractGid }))
      .subscriptionContractUpdate.draft.id;
    const next = [{ key: "gift_message", value: "Happy anniversary" }, { key: "wrap", value: "blue" }];
    const updated = (await gql(`mutation($d: ID!, $a: [AttributeInput!]) { subscriptionDraftUpdate(draftId: $d, input: { customAttributes: $a }) { draft { customAttributes { key value } } userErrors { field message } } }`,
      { d: draftId, a: next })).subscriptionDraftUpdate;
    assert.deepEqual(updated.userErrors, []);
    assert.deepEqual(updated.draft.customAttributes, next);
    assert.deepEqual(await shown(), [GIFT], "the contract changes on commit, not before");
    const committed = (await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { customAttributes { key value } } userErrors { message } } }`, { d: draftId })).subscriptionDraftCommit;
    assert.deepEqual(committed.userErrors, []);
    assert.deepEqual(committed.contract.customAttributes, next);
    assert.deepEqual((await contractRow()).customAttributes, next);
    assert.deepEqual((await renew()).attributes, next);
  });

  test("the importer's order-only keys are refused in a draft with a clear userError; an ordinary key is taken", async () => {
    const draftId = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } userErrors { message } } }`, { id: contractGid })).subscriptionContractUpdate.draft.id;
    const UPDATE = `mutation($d: ID!, $a: [AttributeInput!]) { subscriptionDraftUpdate(draftId: $d, input: { customAttributes: $a }) { draft { customAttributes { key value } } userErrors { field message code } } }`;
    for (const key of ["taxes_included", "shopify_order_name", "shopify_tags"]) {
      const r = (await gql(UPDATE, { d: draftId, a: [GIFT, { key, value: key === "taxes_included" ? "true" : "#1001" }] })).subscriptionDraftUpdate;
      assert.equal(r.draft, null, key);
      assert.deepEqual(r.userErrors.map((e: Json) => [e.field, e.code]), [[["input", "customAttributes"], "INVALID"]], key);
      assert.match(r.userErrors[0].message, new RegExp(`${key} is reserved`), key);
    }
    const ok = (await gql(UPDATE, { d: draftId, a: [GIFT, { key: "order_name_on_card", value: "Ada" }] })).subscriptionDraftUpdate;
    assert.deepEqual(ok.userErrors, []);
    assert.deepEqual(ok.draft.customAttributes, [GIFT, { key: "order_name_on_card", value: "Ada" }]);
  });

  test("an order-only key stored on a contract never reaches its renewal order, its orders/create payload or the Admin API", async () => {
    const stored = [GIFT, { key: "taxes_included", value: "true" }, { key: "shopify_order_name", value: "#1001" }, { key: "shopify_tags", value: "vip" }];
    await w.t.pool.query("update base.cm__subscription_contracts set custom_attributes = $2::jsonb where org_id = $1", [w.shop.orgId, JSON.stringify(stored)]);
    assert.deepEqual(await shown(), [GIFT]);
    const order = await renew();
    assert.deepEqual(order.attributes, [GIFT]);
    assert.equal(order.taxesIncluded, false);
    const hook = await renderPayload({ db: w.t.db, orgId: w.shop.orgId, topic: "orders/create", shopDomain: "attrs.example", metafieldNamespaces: [], at: new Date() },
      { id: Number(order.legacyId) }) as Json;
    assert.equal(hook.taxes_included, false, "a renewal billed tax-exclusive does not tell webhook subscribers its prices include tax");
    assert.deepEqual(hook.note_attributes, [{ name: "gift_message", value: "Happy birthday" }]);
  });

  test("a contract made before contracts kept attributes reads and renews with its origin order's", async () => {
    await w.t.pool.query("update base.cm__subscription_contracts set custom_attributes = null where org_id = $1", [w.shop.orgId]);
    assert.deepEqual(await shown(), [GIFT]);
    // The customer sees the attributes the Admin API shows and the renewal carries.
    const token = (await w.signIn("ada@example.com")).tokens.access_token;
    const mine = await query(w.c, token, `{ customer { subscriptionContracts(first: 5) { nodes { customAttributes { key value } } } } }`);
    assert.equal(mine.json.errors, undefined, JSON.stringify(mine.json.errors));
    assert.deepEqual(mine.json.data.customer.subscriptionContracts.nodes, [{ customAttributes: [GIFT] }]);
    assert.deepEqual((await renew()).attributes, [GIFT]);
  });
});
