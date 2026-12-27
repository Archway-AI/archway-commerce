import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, customers, draftOrders, govRequests, localDeliverySettings, localDeliveryZones, orders, outbox, shippingRates, shippingZones, shops, variants } from "../db/schema.ts";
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
const calculate = `mutation ($input: DraftOrderInput!) {
  result: draftOrderCalculate(input: $input) {
    calculatedDraftOrder {
      currencyCode totalQuantityOfLineItems anyVariantPricesOverridden allVariantPricesOverridden
      lineItems { title quantity originalUnitPrice { amount } discountedTotal { amount } priceOverride { amount } }
      totalPriceSet { shopMoney { amount } } amountDueNowSet { shopMoney { amount } } amountDueLaterSet { shopMoney { amount } }
      availableShippingRates { handle title price { amount currencyCode } }
      warnings { field message }
    }
    userErrors { field message }
  }
}`;
const delivery = `query ($input: DraftOrderAvailableDeliveryOptionsInput!, $from: Int, $search: String) {
  result: draftOrderAvailableDeliveryOptions(input: $input, localPickupFrom: $from, localPickupCount: 1, search: $search) {
    availableShippingRates { handle title price { amount currencyCode } }
    availableLocalDeliveryRates { title price { amount } }
    availableLocalPickupOptions { title handle } pageInfo { hasNextPage hasPreviousPage }
  }
}`;
const duplicate = `mutation ($id: ID!) {
  result: draftOrderDuplicate(id: $id) { draftOrder { ${fields} } userErrors { field message } }
}`;
const preview = `mutation ($id: ID!, $email: EmailInput) {
  result: draftOrderInvoicePreview(id: $id, email: $email) { previewHtml previewSubject userErrors { field message } }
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

  test("order copies make one open quote without reusing payment or fulfillment state", async () => {
    const created = await gql(create, { input: { email: "quote@example.com", tags: ["reorder"], lineItems: [
      { variantId: w.shop.B.gid, quantity: 2, priceOverride: price("5.50") }, custom,
    ] } });
    const draft = created.result.draftOrder;
    const [row] = await w.t.db.select().from(draftOrders).where(and(
      eq(draftOrders.orgId, w.shop.orgId), eq(draftOrders.legacyId, BigInt(draft.legacyResourceId)),
    ));
    const completed = await w.admin(`/draft-orders/${row.id}/complete`, { expectedVersion: row.version, paymentPending: true });
    assert.equal(completed.status, 201, await completed.clone().text());
    const [source] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.draftOrderId, row.id)));
    const fromOrder = `mutation($order:ID!) { result:draftOrderCreateFromOrder(orderId:$order) { draftOrder { ${fields} } userErrors { field message } } }`;
    const args = { order: `gid://shopify/Order/${source.legacyId}` };
    const key = randomUUID();
    const copy = (await gql(fromOrder, args, ADMIN_TOKEN, key)).result;
    assert.deepEqual(copy.userErrors, []);
    assert.notEqual(copy.draftOrder.id, draft.id);
    assert.equal(copy.draftOrder.status, "OPEN");
    assert.equal(copy.draftOrder.email, "quote@example.com");
    assert.deepEqual(copy.draftOrder.tags, ["reorder"]);
    assert.deepEqual(copy.draftOrder.totalPriceSet, draft.totalPriceSet);
    assert.equal(copy.draftOrder.lineItems.nodes.length, 2);
    assert.deepEqual((await gql(fromOrder, args, ADMIN_TOKEN, key)).result, copy);
    const refused = (await gql(fromOrder, { order: draft.id })).result;
    assert.deepEqual(refused.userErrors[0].field, ["orderId"]);
    assert.equal((await gql(get, { id: draft.id })).draftOrder.status, "COMPLETED");
    const del = "mutation($ids:[ID!]) { result:draftOrderBulkDelete(ids:$ids) { job { id } userErrors { field message } } }";
    assert.equal((await gql(del, { ids: [copy.draftOrder.id, draft.id] })).result.job, null);
    assert.ok((await gql(get, { id: copy.draftOrder.id })).draftOrder);
    assert.equal(await w.t.db.$count(orders, eq(orders.orgId, w.shop.orgId)), 1);
  });

  test("draft batches change the exact selection once, with job readback and deletion replay", async () => {
    const make = async (tag: string) => (await gql(create, { input: { tags: [tag], lineItems: [custom] } })).result.draftOrder.id;
    const ids = [await make("Batch"), await make("Batch")];
    const other = await make("Separate");
    const add = `mutation ($ids:[ID!]) { result:draftOrderBulkAddTags(ids:$ids,tags:["Ready","ready"]) {
      job { id done } userErrors { field message }
    } }`;
    const key = randomUUID();
    const added = (await gql(add, { ids }, ADMIN_TOKEN, key)).result;
    assert.deepEqual(added.userErrors, []);
    assert.ok(added.job.done);
    assert.deepEqual((await gql(add, { ids }, ADMIN_TOKEN, key)).result, added);
    assert.deepEqual((await gql("query ($id:ID!) { job(id:$id) { id done } }", { id: added.job.id })).job, added.job);
    const read = async (id: string) => (await gql(get, { id })).draftOrder;
    assert.deepEqual((await read(ids[0])).tags, ["Batch", "Ready"]);
    const removed = await gql(`mutation { draftOrderBulkRemoveTags(search:"tag:Ready",tags:["batch"]) {
      job { done } userErrors { message }
    } }`, {});
    assert.deepEqual(removed.draftOrderBulkRemoveTags, { job: { done: true }, userErrors: [] });
    assert.deepEqual((await read(ids[1])).tags, ["Ready"]);
    const del = `mutation ($ids:[ID!],$q:String) { result:draftOrderBulkDelete(ids:$ids,search:$q) {
      job { id done } userErrors { field message }
    } }`;
    for (const args of [{ ids: [ids[0], "gid://shopify/DraftOrder/99999999"] }, { ids, q: "tag:Ready" },
      { q: "" }, { q: "status:open OR" }, { q: "email:private" }, { ids: [] }]) {
      const refused = (await gql(del, args)).result;
      assert.equal(refused.job, null);
      assert.ok(refused.userErrors.length);
    }
    assert.deepEqual((await read(ids[0])).tags, ["Ready"]);
    const deleteKey = randomUUID();
    const deleted = (await gql(del, { q: "tag:Ready" }, ADMIN_TOKEN, deleteKey)).result;
    assert.deepEqual(deleted.userErrors, []);
    for (const id of ids) assert.equal(await read(id), null);
    const later = await make("Ready");
    assert.deepEqual((await gql(del, { q: "tag:Ready" }, ADMIN_TOKEN, deleteKey)).result, deleted);
    assert.deepEqual((await read(later)).tags, ["Ready"]);
    assert.deepEqual((await read(other)).tags, ["Separate"]);
  });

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
    const deniedBatch = await post('mutation { draftOrderBulkDelete(search:"status:open") { job { id } } }', {}, reader);
    assert.equal(deniedBatch.errors[0].extensions.code, "ACCESS_DENIED");
    const writer = await install("Draft editor", ["write_draft_orders"]);
    const deniedCopy = await post('mutation { draftOrderCreateFromOrder(orderId:"gid://shopify/Order/1") { draftOrder { id } } }', {}, writer);
    assert.equal(deniedCopy.errors[0].extensions.code, "ACCESS_DENIED");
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
    const anonymous = { input: { lineItems: [custom] } };
    assert.equal((await post(delivery, anonymous, unrelated)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.deepEqual((await gql(delivery, anonymous, reader)).result.availableShippingRates, []);
    assert.equal((await post(calculate, anonymous, reader)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await gql(calculate, anonymous, writer)).result.calculatedDraftOrder.totalPriceSet.shopMoney.amount, "5.0");
    for (const query of [duplicate, preview]) {
      assert.equal((await post(query, { id }, reader)).errors[0].extensions.code, "ACCESS_DENIED");
      assert.match((await gql(query, { id }, outsider)).result.userErrors[0].message, /not found/);
      assert.match((await gql(query, { id }, writer)).result.userErrors[0].message, /Customer data access/);
    }
    const foreign = { input: { lineItems: [{ variantId: `gid://shopify/ProductVariant/${other.A.id}`, quantity: 1 }] } };
    assert.match((await gql(calculate, foreign)).result.userErrors[0].message, /not found/);
    assert.equal((await post(delivery, foreign)).errors[0].extensions.code, "BAD_USER_INPUT");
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

  test("draft quotes use shop rates, weights and pickup paging without saving a cart or a draft", async () => {
    const db = w.t.db;
    const orgId = w.shop.orgId;
    const zoneId = randomUUID();
    await db.insert(shippingZones).values({ orgId, id: zoneId, name: "Canada", countries: ["CA"] });
    const locationId = w.shop.locationId;
    await db.insert(localDeliverySettings).values({ orgId, locationId, enabled: true });
    await db.insert(localDeliveryZones).values({
      orgId, locationId, id: randomUUID(), name: "Central", country: "CA", kind: "postcodes", postcodes: ["K1A0B1"], priceMinor: 150n,
    });
    const handle = randomUUID();
    await db.insert(shippingRates).values([
      { orgId, zoneId, id: handle, name: "Parcel", amountMinor: 349n, kind: "weight", minWeightGrams: 350 },
      { orgId, id: randomUUID(), name: "North", amountMinor: 0n, kind: "pickup", position: 1 },
      { orgId, id: randomUUID(), name: "South", amountMinor: 0n, kind: "pickup", position: 2 },
    ]);
    await db.update(variants).set({ weightGrams: 200 }).where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.A.id)));
    const counts = () => Promise.all([draftOrders, carts, orders, checkouts, outbox, govRequests].map(table => db.$count(table)));
    const before = await counts();
    const item = { variantId: w.shop.A.gid, quantity: 2, priceOverride: price("13.55") };
    const input = { lineItems: [item, custom], shippingAddress: { countryCode: "CA" }, appliedDiscount: { value: 2, valueType: "FIXED_AMOUNT" } };
    const local = (await gql(delivery, { input: { ...input, shippingAddress: { countryCode: "CA", zip: "K1A 0B1" } } })).result;
    assert.equal(local.availableLocalDeliveryRates[0].price.amount, "1.5");
    const first = (await gql(delivery, { input })).result;
    assert.deepEqual(first.availableLocalDeliveryRates, []);
    assert.deepEqual(first.availableShippingRates, [{ handle, title: "Parcel", price: price("3.49") }]);
    assert.deepEqual(first.pageInfo, { hasPreviousPage: false, hasNextPage: true });
    const more = (await gql(delivery, { input, from: 1 })).result;
    assert.deepEqual(more.pageInfo, { hasPreviousPage: true, hasNextPage: false });
    assert.notEqual(first.availableLocalPickupOptions[0].handle, more.availableLocalPickupOptions[0].handle);
    assert.equal((await gql(delivery, { input, search: "south" })).result.availableLocalPickupOptions[0].title, "South");
    assert.deepEqual((await gql(delivery, { input: { lineItems: [{ ...item, quantity: 1 }] } })).result.availableShippingRates, []);
    assert.equal((await post(delivery, { input, from: -1 })).errors[0].extensions.code, "BAD_USER_INPUT");
    const conflict = { ...input, marketRegionCountryCode: "US" };
    assert.equal((await post(delivery, { input: conflict })).errors[0].extensions.code, "BAD_USER_INPUT");
    const quoted = { ...input, shippingLine: { title: "Parcel", priceWithCurrency: price("3.49") } };
    const result = (await gql(calculate, { input: quoted })).result;
    assert.deepEqual(result.userErrors, []);
    const quote = result.calculatedDraftOrder;
    assert.deepEqual(quote.availableShippingRates, first.availableShippingRates);
    assert.equal(quote.lineItems[0].priceOverride.amount, "13.55");
    assert.equal(quote.lineItems[1].discountedTotal.amount, "5.0");
    assert.equal(quote.totalPriceSet.shopMoney.amount, "33.59");
    assert.deepEqual(quote.amountDueNowSet, quote.totalPriceSet);
    assert.equal(quote.amountDueLaterSet.shopMoney.amount, "0.0");
    assert.deepEqual(quote.warnings, []);
    assert.equal((await gql(calculate, { input: { ...input, presentmentCurrencyCode: "USD" } })).result.calculatedDraftOrder, null);
    const mixed = Array.from({ length: 100 }, (_, i) => ({
      variantId: i % 2 ? w.shop.A.gid : `gid://shopify/ProductVariant/${w.shop.B.id}`, quantity: 1,
    }));
    const batch = (await gql(calculate, { input: { lineItems: mixed } })).result.calculatedDraftOrder;
    assert.equal(batch.totalQuantityOfLineItems, 100);
    assert.equal(batch.totalPriceSet.shopMoney.amount, "1500.0");
    assert.deepEqual(batch.lineItems.slice(0, 2).map((line: Json) => line.originalUnitPrice.amount), ["10.0", "20.0"]);
    assert.deepEqual(await counts(), before);
    const saved = (await gql(create, { input: quoted })).result.draftOrder;
    assert.equal(saved.totalPriceSet.shopMoney.amount, quote.totalPriceSet.shopMoney.amount);
  });

  test("invoice preview renders the shop template without sending and duplication creates one independent governed draft", async () => {
    const db = w.t.db;
    const input = {
      lineItems: [custom, { variantId: w.shop.A.gid, quantity: 1, priceOverride: price("17.00") }],
      shippingAddress: { city: "Ottawa", countryCode: "CA" }, tags: ["duplicate"], email: "draft@example.test",
      shippingLine: { title: "Letter", priceWithCurrency: price("2.00") }, appliedDiscount: { value: 2, valueType: "FIXED_AMOUNT" },
    };
    const original = (await gql(create, { input })).result.draftOrder;
    const id = original.id;
    const before = await db.$count(outbox);
    const rendered = (await gql(preview, { id })).result;
    assert.deepEqual(rendered.userErrors, []);
    assert.ok(rendered.previewSubject.includes(original.name));
    assert.match(rendered.previewHtml, /22[.]00/);
    assert.doesNotMatch(rendered.previewHtml, /Pay this invoice/);
    const edited = (await gql(preview, { id, email: { subject: "Your invoice", customMessage: "<script> & $&" } })).result;
    assert.equal(edited.previewSubject, "Your invoice");
    assert.match(edited.previewHtml, /&lt;script&gt; &amp; \$&amp;/);
    assert.deepEqual((await gql(preview, { id, email: { body: "override" } })).result.userErrors[0]?.field, ["email", "body"]);
    assert.equal((await gql(preview, { id, email: { subject: "a\nb" } })).result.previewHtml, null);
    assert.equal(await db.$count(outbox), before);
    const key = "copy-draft";
    const result = (await gql(duplicate, { id }, ADMIN_TOKEN, key)).result;
    assert.deepEqual(result.userErrors, []);
    const copy = result.draftOrder;
    assert.notEqual(copy.id, id);
    assert.notEqual(copy.name, original.name);
    assert.equal(copy.status, "OPEN");
    assert.deepEqual(copy.shippingAddress, original.shippingAddress);
    assert.deepEqual(copy.totalPriceSet, original.totalPriceSet);
    assert.deepEqual(copy.tags, original.tags);
    assert.equal(copy.email, original.email);
    assert.deepEqual((await gql(duplicate, { id }, ADMIN_TOKEN, key)).result, result);
    assert.deepEqual((await gql(get, { id: copy.id })).draftOrder, copy);
    assert.deepEqual((await gql(get, { id })).draftOrder, original);
    const requests = await db.select().from(govRequests).where(eq(govRequests.idempotencyKey, key));
    assert.deepEqual(requests.map(row => row.action), ["cm.draft_order.create"]);
    assert.equal((await gql(duplicate, { id: copy.id }, ADMIN_TOKEN, key)).result.draftOrder, null);
  });

  test("pending tax is explicit and a calculation never contacts the tax provider", async () => {
    const { id } = (await gql(create, { input: { lineItems: [custom] } })).result.draftOrder;
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    const invoice = (await gql(preview, { id })).result;
    assert.equal(invoice.previewHtml, null);
    assert.match(invoice.userErrors[0].message, /Tax is pending/);
    const before = w.stripe.taxCalls.length;
    const input = { lineItems: [custom], shippingAddress: { countryCode: "CA", provinceCode: "ON", zip: "K1A 0B1" } };
    const pending = (await gql(calculate, { input })).result;
    assert.equal(pending.calculatedDraftOrder, null);
    assert.match(pending.userErrors[0].message, /Tax is pending/);
    const exempt = (await gql(calculate, { input: { ...input, taxExempt: true } })).result.calculatedDraftOrder;
    assert.deepEqual(exempt.warnings, []);
    assert.equal(w.stripe.taxCalls.length, before);
  });
});
