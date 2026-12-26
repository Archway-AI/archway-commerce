import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { customers, draftOrders, govRequests } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const fields = `id legacyResourceId name status updatedAt email note2 tags taxExempt currencyCode totalQuantityOfLineItems
  shippingAddress { city } billingAddress { city } shippingLine { title }
  appliedDiscount { value valueType amountSet { shopMoney { amount } } }
  lineItemsSubtotalPrice { shopMoney { amount } } subtotalPriceSet { shopMoney { amount } }
  totalPriceSet { shopMoney { amount } presentmentMoney { currencyCode } }
  totalShippingPriceSet { shopMoney { amount } } totalDiscountsSet { shopMoney { amount } }
  lineItems(first: 10) { nodes {
    id title quantity sku custom requiresShipping customAttributes { key value }
    originalUnitPriceSet { shopMoney { amount } } originalUnitPriceWithCurrency { amount }
    discountedTotalSet { shopMoney { amount } }
  } }`;
const create = `mutation ($input: DraftOrderInput!) {
  result: draftOrderCreate(input: $input) { draftOrder { ${fields} } userErrors { field message } }
}`;
const update = `mutation ($id: ID!, $input: DraftOrderInput!) {
  result: draftOrderUpdate(id: $id, input: $input) { draftOrder { ${fields} } userErrors { field message } }
}`;
const remove = `mutation ($id: ID!) {
  result: draftOrderDelete(input: {id: $id}) { deletedId userErrors { field message } }
}`;
const get = `query ($id: ID!) { draftOrder(id: $id) { ${fields} } }`;
const price = (amount: string, currencyCode = "CAD") => ({ amount, currencyCode });
const custom = { title: "Embroidery", quantity: 2, sku: "CUSTOM", requiresShipping: false, originalUnitPriceWithCurrency: price("2.50") };

describe("Admin GraphQL draft orders", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqldrafts", { adminBucketSize: 10000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  const post = async (query: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  };
  const gql = async (query: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };

  test("quoted prices, order discount, single-node lookups, patch and governed retries after deletion", async () => {
    const input = {
      lineItems: [{ variantId: w.shop.A.gid, quantity: 2, priceOverride: price("19.50") }, custom],
      shippingLine: { title: "Post", priceWithCurrency: price("5.00") },
      appliedDiscount: { value: 3, valueType: "FIXED_AMOUNT", amountWithCurrency: price("3.00") },
      presentmentCurrencyCode: "CAD", taxExempt: true, tags: ["quote"],
    };
    const made = (await gql(create, { input }, ADMIN_TOKEN, "draft-create")).result;
    assert.deepEqual(made.userErrors, []);
    const draft = made.draftOrder;
    const id = draft.id;
    assert.equal(id, `gid://shopify/DraftOrder/${draft.legacyResourceId}`);
    assert.equal(draft.status, "OPEN");
    assert.equal(draft.taxExempt, true);
    assert.equal(draft.totalQuantityOfLineItems, 4);
    assert.equal(draft.lineItemsSubtotalPrice.shopMoney.amount, "44.0");
    assert.equal(draft.subtotalPriceSet.shopMoney.amount, "41.0");
    assert.equal(draft.totalPriceSet.shopMoney.amount, "46.0");
    assert.equal(draft.totalPriceSet.presentmentMoney.currencyCode, "CAD");
    assert.equal(draft.appliedDiscount.amountSet.shopMoney.amount, "3.0");
    assert.equal(draft.shippingLine.title, "Post");
    const [variant, service] = draft.lineItems.nodes;
    assert.equal(variant.custom, false);
    assert.equal(variant.discountedTotalSet.shopMoney.amount, "39.0");
    assert.equal(service.custom, true);
    assert.equal(service.originalUnitPriceWithCurrency.amount, "2.5");
    assert.equal(service.requiresShipping, false);
    assert.deepEqual((await gql(create, { input }, ADMIN_TOKEN, "draft-create")).result, made);
    const changed = (await gql(create, { input: { ...input, tags: ["changed"] } }, ADMIN_TOKEN, "draft-create")).result;
    assert.equal(changed.draftOrder, null);
    assert.equal(changed.userErrors.length, 1);
    const read = await gql(`query ($id: ID!, $line: ID!) {
      node(id: $id) { ... on DraftOrder { id lineItems(first: 1) { nodes { variant { id } product { id } } pageInfo { hasNextPage } } } }
      item: node(id: $line) { ... on DraftOrderLineItem { id sku } }
      wrong: draftOrder(id: $line) { id }
    }`, { id, line: service.id });
    assert.equal(read.node.id, id);
    assert.equal(read.node.lineItems.nodes[0].variant.id, w.shop.A.gid);
    assert.equal(read.node.lineItems.nodes[0].product.id, `gid://shopify/Product/${w.product.legacyId}`);
    assert.equal(read.node.lineItems.pageInfo.hasNextPage, true);
    assert.deepEqual(read.item, { id: service.id, sku: "CUSTOM" });
    assert.equal(read.wrong, null);
    const patch = { id, input: { shippingLine: null, appliedDiscount: null, note: "Revised" } };
    const edited = (await gql(update, patch, ADMIN_TOKEN, "draft-edit")).result;
    assert.deepEqual(edited.userErrors, []);
    assert.equal(edited.draftOrder.totalPriceSet.shopMoney.amount, "44.0");
    assert.equal(edited.draftOrder.note2, "Revised");
    assert.deepEqual((await gql(update, patch, ADMIN_TOKEN, "draft-edit")).result, edited);
    assert.deepEqual((await gql(get, { id })).draftOrder, edited.draftOrder);
    const [saved] = await w.t.db.select().from(draftOrders).where(eq(draftOrders.legacyId, BigInt(draft.legacyResourceId)));
    assert.equal(saved.version, 2);
    const removed = (await gql(remove, { id }, ADMIN_TOKEN, "draft-delete")).result;
    assert.deepEqual(removed, { deletedId: id, userErrors: [] });
    assert.deepEqual((await gql(remove, { id }, ADMIN_TOKEN, "draft-delete")).result, removed);
    assert.equal((await gql(get, { id })).draftOrder, null);
  });

  test("the same SQL predicates drive pages and bounded counts, and unsupported inputs cannot alter a draft", async () => {
    const ids = [];
    for (const quantity of [1, 2, 3]) {
      const input = { tags: ["paging"], lineItems: [{ variantId: w.shop.B.gid, quantity }] };
      const made = (await gql(create, { input })).result;
      assert.deepEqual(made.userErrors, []);
      ids.push(made.draftOrder.id);
    }
    const pages = `query ($q: String!, $after: String) {
      draftOrders(query: $q, first: 2, sortKey: TOTAL_PRICE, reverse: true, after: $after) {
        nodes { id defaultCursor } pageInfo { endCursor hasNextPage }
      }
      bounded: draftOrdersCount(query: $q, limit: 2) { count precision }
      all: draftOrdersCount(query: $q, limit: null) { count precision }
    }`;
    const q = "tag:paging AND status:open";
    const first = await gql(pages, { q });
    assert.deepEqual(first.bounded, { count: 2, precision: "AT_LEAST" });
    assert.deepEqual(first.all, { count: 3, precision: "EXACT" });
    assert.deepEqual(first.draftOrders.nodes.map((n: Json) => n.id), [ids[2], ids[1]]);
    const second = await gql(pages, { q, after: first.draftOrders.pageInfo.endCursor });
    assert.deepEqual(second.draftOrders.nodes.map((n: Json) => n.id), [ids[0]]);
    assert.equal(second.draftOrders.pageInfo.hasNextPage, false);
    const id = ids[1];
    const before = (await gql(get, { id })).draftOrder;
    const requests = await w.t.db.select().from(govRequests);
    for (const input of [
      { lineItems: [] }, { lineItems: [{ ...custom, originalUnitPriceWithCurrency: price("9.999") }] },
      { lineItems: [{ variantId: w.shop.A.gid, quantity: 1, priceOverride: price("1", "USD") }] },
      { appliedDiscount: { value: 20, valueType: "PERCENTAGE" } },
      { appliedDiscount: { value: 3, valueType: "FIXED_AMOUNT", amountWithCurrency: price("4.00") } },
      { lineItems: [{ ...custom, variantId: w.shop.A.gid }] }, { purchasingEntity: { customerId: id } },
    ]) {
      const refused = (await gql(update, { id, input })).result;
      assert.equal(refused.draftOrder, null);
      assert.ok(refused.userErrors.length, JSON.stringify(input));
    }
    assert.equal((await w.t.db.select().from(govRequests)).length, requests.length);
    assert.deepEqual((await gql(get, { id })).draftOrder, before);
    assert.ok((await post(create, { input: { lineItems: [custom], allowDiscountCodesInCheckout: true } })).errors);
    assert.ok((await post('{ draftOrdersCount(savedSearchId:"invalid") { count } }', {})).errors);
  });

  test("shop boundaries, customer access, protected searches, app scopes and pending approvals", async () => {
    const db = w.t.db;
    const orgId = w.shop.orgId;
    const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Install" });
    const agent = (await createKey(db, { orgId, kind: "agent", display: "Draft assistant", onBehalfOf: owner.id })).key;
    const install = (title: string, scopes: string[]) => withTx(db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const result = await installApp(tx, orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
      return result.token!.token;
    });
    const unrelated = await install("Products", ["read_products"]);
    const reader = await install("Draft reader", ["read_draft_orders"]);
    const writer = await install("Draft editor", ["write_draft_orders"]);
    const email = "specific@example.com";
    const customerId = "gid://shopify/Customer/810";
    await db.insert(customers).values({ orgId, id: randomUUID(), legacyId: 810n, email, firstName: "Unique" });
    const privateFields = {
      purchasingEntity: { customerId }, note: "Private request",
      shippingAddress: { city: "Toronto", countryCode: "CA" }, billingAddress: { city: "Ottawa", countryCode: "CA" },
    };
    const input = { ...privateFields, lineItems: [{ ...custom, customAttributes: [{ key: "Message", value: "Private gift" }] }] };
    const made = (await gql(create, { input })).result;
    assert.deepEqual(made.userErrors, []);
    const id = made.draftOrder.id;
    const line = made.draftOrder.lineItems.nodes[0].id;
    assert.equal(made.draftOrder.email, email);
    assert.equal(made.draftOrder.shippingAddress.city, "Toronto");
    const read = `query ($id: ID!, $line: ID!) {
      draftOrder(id: $id) { email note2 billingAddress { city } shippingAddress { city } customer { id } }
      item: node(id: $line) { ... on DraftOrderLineItem { customAttributes { key value } } }
      names: draftOrdersCount(query: "Unique") { count }
      byId: draftOrdersCount(query: "customer_id:810") { count }
      byEmail: draftOrdersCount(query: "email:specific@example.com") { count }
      byTerm: draftOrders(query: "specific") { nodes { id } }
    }`;
    const ownerView = await gql(read, { id, line });
    assert.equal(ownerView.draftOrder.customer.id, customerId);
    assert.equal(ownerView.item.customAttributes[0].value, "Private gift");
    assert.deepEqual([ownerView.names.count, ownerView.byId.count, ownerView.byEmail.count, ownerView.byTerm.nodes.length], [1, 1, 1, 1]);
    const masked = await gql(read, { id, line }, agent);
    assert.deepEqual(masked.draftOrder, { email: null, note2: null, billingAddress: null, shippingAddress: null, customer: null });
    assert.deepEqual(masked.item.customAttributes, []);
    assert.deepEqual([masked.names.count, masked.byId.count, masked.byEmail.count, masked.byTerm.nodes.length], [0, 0, 0, 0]);
    const ids = `query ($id: ID!, $line: ID!) {
      draftOrder(id: $id) { id }
      item: node(id: $line) { ... on DraftOrderLineItem { id } }
      draftOrdersCount { count }
    }`;
    assert.equal((await gql(ids, { id, line }, reader)).draftOrder.id, id);
    const denied = await post(ids, { id, line }, unrelated);
    assert.deepEqual(denied.errors.map((e: Json) => e.path[0]).sort(), ["draftOrder", "draftOrdersCount", "item"]);
    assert.ok(denied.errors.every((e: Json) => e.extensions.code === "ACCESS_DENIED"));
    const nested = await post('query ($id: ID!) { draftOrder(id: $id) { customer { id } } }', { id }, reader);
    assert.equal(nested.errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await post(remove, { id }, reader)).errors[0].extensions.code, "ACCESS_DENIED");
    const other = await seedShop(db);
    const outsider = (await createKey(db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    assert.deepEqual(await gql(ids, { id, line }, outsider), { draftOrder: null, item: null, draftOrdersCount: { count: 0 } });
    const before = await db.select().from(govRequests);
    assert.equal((await gql(remove, { id }, outsider)).result.deletedId, null);
    for (const token of [agent, writer]) {
      const result = (await gql('mutation ($id: ID!) { result: draftOrderUpdate(id: $id, input: {note: null}) { userErrors { message } } }', { id }, token)).result;
      assert.match(result.userErrors[0].message, /Customer data access/);
    }
    assert.equal((await db.select().from(govRequests)).length, before.length);
    const pending = await post(remove, { id }, writer, "pending-delete");
    assert.equal(pending.data.result.deletedId, null);
    assert.match(pending.data.result.userErrors[0].message, /PENDING_APPROVAL/);
    const [stored] = await db.select().from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.idempotencyKey, "pending-delete")));
    assert.equal(stored.action, "cm.draft_order.delete");
    assert.deepEqual((await gql(get, { id })).draftOrder, made.draftOrder);
  });
});
