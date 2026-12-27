import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type World, type Json } from "../subscriptions/test-support.ts";
import { adminGid, derivedLegacyId } from "./gids.ts";

const fields = "id name status orderedAt createdAt currency origin { supplierName }";
const read = `query($id:ID!) { result:inventoryPurchaseOrder(id:$id) { ${fields} } }`;
const page = `query($q:String,$first:Int,$last:Int,$after:String,$before:String) {
  result:inventoryPurchaseOrders(query:$q,first:$first,last:$last,after:$after,before:$before) {
    nodes { ${fields} } pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
  }
}`;
const lines = `query($id:ID!,$q:String,$item:ID,$after:String,$first:Int,$reverse:Boolean) {
  result:inventoryPurchaseOrder(id:$id) {
    destination { location { id name } }
    lineItems(first:$first, after:$after, lineItemId:$item, query:$q, reverse:$reverse, sortKey:CREATED_AT) {
      nodes { id createdAt title variantTitle totalQuantity unitCost { amount currencyCode } subtotal { amount currencyCode }
        inventoryItem { id } purchaseOrder { id } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;
const nodes = "query($ids:[ID!]!) { result:nodes(ids:$ids) { id __typename } }";
const orderId = (id: string) => adminGid("InventoryPurchaseOrder", id);
const lineId = (id: string) => adminGid("InventoryPurchaseOrderLineItem", id);

describe("Admin inventory purchase orders", () => {
  let w: World;
  let restore: () => void;
  const other = testKey("po-other-shop");
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("admin_purchase_orders", { adminBucketSize: 10_000 });
    const second = await seedShop(w.t.db);
    await seedKey(w.t.db, second.orgId, other);
  });
  after(async () => { restore(); await w.t.drop(); });

  async function call(query: string, variables: Json, token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  }
  async function gql(query: string, variables: Json, token = ADMIN_TOKEN) {
    const body = await call(query, variables, token);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }
  async function native(path: string, body: Json, status = 200) {
    const response = await w.admin("/purchase-orders" + path, body);
    const result = await response.json() as Json;
    assert.equal(response.status, status, JSON.stringify(result));
    assert.deepEqual(result.userErrors, []);
    return result.purchaseOrder as Json;
  }
  const line = (inventoryItemId: string, quantity: number, amount: string) => ({ inventoryItemId, quantity, unitCost: { amount } });
  const draft = (supplier: string, currencyCode = "CAD", lineItems = [line(w.shop.A.id, 3, "12.50")]) =>
    native("", { supplier: { name: supplier }, currencyCode, destinationLocationId: w.shop.locationId, lineItems }, 201);
  const tokenWith = (scopes: string[]) => withTx(w.t.db, async tx => {
    const app = await createApp(tx, w.shop.orgId, { title: `PO ${scopes.join(" ")}`, kind: "custom", scopes }, "test");
    return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
  });

  test("reads the supplier, destination, catalog items, exact unit costs and line subtotals with typed nodes", async () => {
    const po = await draft("West Coast", "USD", [line(w.shop.A.id, 3, "1.23"), line(w.shop.B.id, 99999, "9999999999.99")]);
    const id = orderId(po.id);
    const item = lineId(po.lineItems.find((l: Json) => l.inventoryItemId === w.shop.A.id).id);
    assert.deepEqual(await gql(read, { id }), {
      id, name: po.name, currency: "USD", origin: { supplierName: "West Coast" },
      status: "DRAFT", createdAt: po.createdAt, orderedAt: null,
    });
    const result = await gql(lines, { id, first: 1 });
    assert.deepEqual(result.destination.location, { id: adminGid("Location", w.shop.locationId), name: "Warehouse" });
    assert.equal(result.lineItems.pageInfo.hasNextPage, true);
    const tail = (await gql(lines, { id, after: result.lineItems.pageInfo.endCursor })).lineItems.nodes;
    assert.deepEqual((await gql(lines, { id, first: 1, reverse: true })).lineItems.nodes, tail);
    const both = [...result.lineItems.nodes, ...tail];
    assert.deepEqual(both.map(l => l.id), po.lineItems.map((l: Json) => lineId(l.id)).sort());
    const small = both.find(l => l.id === item);
    assert.ok(Number.isFinite(Date.parse(small.createdAt)));
    assert.equal(small.title, "Tee");
    assert.equal(small.variantTitle, "Small");
    assert.equal(small.totalQuantity, 3);
    assert.equal(small.inventoryItem.id, adminGid("InventoryItem", 11));
    assert.equal(small.purchaseOrder.id, id);
    assert.deepEqual(small.unitCost, { amount: "1.23", currencyCode: "USD" });
    assert.deepEqual(small.subtotal, { amount: "3.69", currencyCode: "USD" });
    const large = both.find(l => l.variantTitle === "Large");
    assert.deepEqual(large.subtotal, { amount: "999989999999000.01", currencyCode: "USD" });
    assert.deepEqual((await gql(lines, { id, item })).lineItems.nodes, [small]);
    const q = "title:Tee variant_id:11 unit_cost:>=1.23 unit_cost:<1.24 created_at:<now";
    assert.deepEqual((await gql(lines, { id, q })).lineItems.nodes, [small]);
    assert.deepEqual(await gql(nodes, { ids: [id, item] }), [
      { id, __typename: "InventoryPurchaseOrder" }, { id: item, __typename: "InventoryPurchaseOrderLineItem" },
    ]);
    const yen = await draft("Japan", "JPY", [line(w.shop.A.id, 3, "495")]);
    const yenId = orderId(yen.id);
    assert.deepEqual((await gql(lines, { id: yenId })).lineItems.nodes[0].subtotal, { amount: "1485.0", currencyCode: "JPY" });
    assert.deepEqual((await gql(lines, { id: yenId, item })).lineItems.nodes, []);
    assert.equal((await call(lines, { id: yenId, q: "unit_cost:495.5" })).errors[0].extensions.code, "BAD_USER_INPUT");
    assert.equal((await call(lines, { id, after: (await gql(lines, { id: yenId })).lineItems.pageInfo.endCursor })).errors[0].extensions.code, "BAD_USER_INPUT");
    assert.equal(await gql(read, { id: item }), null);
  });

  test("the open order status and incoming quantities track ordering, split receipts and closure", async () => {
    const po = await draft("Receipt");
    const id = orderId(po.id);
    const item = lineId(po.lineItems[0].id);
    const incoming = async (n: number) => (await gql(lines, { id, q: `incoming_quantity:${n}` })).lineItems.nodes.length;
    assert.equal(await incoming(0), 1);
    const ordered = await native(`/${po.id}/order`, {});
    const view = await gql(read, { id });
    assert.equal(view.status, "ORDERED");
    assert.equal(view.orderedAt, ordered.orderedAt);
    assert.equal(await incoming(3), 1);
    const receipt = await native(`/${po.id}/receive`, { lineItems: [
      { purchaseOrderLineItemId: po.lineItems[0].id, quantity: 1 },
      { purchaseOrderLineItemId: po.lineItems[0].id, quantity: 1, reason: "REJECTED" },
    ] });
    assert.equal(receipt.status, "PARTIALLY_RECEIVED");
    assert.equal(await incoming(1), 1);
    assert.equal(await incoming(3), 0);
    const listed = async () => (await gql(page, { q: "status:ordered Receipt" })).nodes;
    assert.deepEqual(await listed(), [view]);
    const complete = await native(`/${po.id}/receive`, {});
    assert.equal(complete.status, "RECEIVED");
    assert.equal(await incoming(0), 1);
    assert.deepEqual(await listed(), [view]);
    await native(`/${po.id}/close`, {});
    assert.equal(await gql(read, { id }), null);
    assert.deepEqual(await listed(), []);
    assert.deepEqual(await gql(nodes, { ids: [id, item] }), [null, null]);
  });

  test("destination and status filters page both ways and isolate orders, lines and cursors by shop", async () => {
    const one = await draft("Paged One");
    const two = await draft("Paged Two");
    const q = `destination_id:${derivedLegacyId(w.shop.locationId)} status:draft Paged`;
    const first = await gql(page, { q, first: 1 });
    assert.equal(first.nodes[0].id, orderId(one.id));
    assert.equal(first.pageInfo.hasNextPage, true);
    const after = first.pageInfo.endCursor;
    const second = await gql(page, { q, first: 1, after });
    assert.equal(second.nodes[0].id, orderId(two.id));
    assert.equal(second.pageInfo.hasPreviousPage, true);
    assert.deepEqual((await gql(page, { q, last: 1, before: second.pageInfo.startCursor })).nodes, first.nodes);
    const byId = `destination_id:${w.shop.locationId} id:>${one.id} Paged`;
    assert.deepEqual((await gql(page, { q: byId })).nodes, second.nodes);
    assert.deepEqual((await gql(page, { after }, other)).nodes, []);
    const id = orderId(one.id);
    const item = lineId(one.lineItems[0].id);
    assert.equal(await gql(read, { id }, other), null);
    assert.deepEqual(await gql(nodes, { ids: [id, item] }, other), [null, null]);
    assert.equal((await call(page, { q: "status:CLOSED" })).errors[0].extensions.code, "BAD_USER_INPUT");
    assert.equal((await call(lines, { id, q: "supplier_sku:111" })).errors[0].extensions.code, "BAD_USER_INPUT");
  });

  test("purchase order access is independent of transfer, inventory and location access", async () => {
    const po = await draft("Scope");
    const id = orderId(po.id);
    const item = lineId(po.lineItems[0].id);
    const outsider = await tokenWith(["read_inventory", "read_inventory_transfers"]);
    for (const query of [page, read, nodes]) {
      assert.equal((await call(query, { id, ids: [item] }, outsider)).errors[0].extensions.code, "ACCESS_DENIED");
    }
    const reader = await tokenWith(["read_inventory_purchase_orders"]);
    assert.equal((await gql(read, { id }, reader)).origin.supplierName, "Scope");
    assert.equal((await gql(nodes, { ids: [id, item] }, reader))[1].id, item);
    const partial = await call(lines, { id }, reader);
    assert.equal(partial.errors.length, 2);
    assert.ok(partial.errors.every((e: Json) => e.extensions.code === "ACCESS_DENIED"));
    assert.equal(partial.data.result.destination.location, null);
    assert.equal(partial.data.result.lineItems.nodes[0].inventoryItem, null);
    assert.equal(partial.data.result.lineItems.nodes[0].unitCost.amount, "12.5");
    const stock = await tokenWith(["read_inventory_purchase_orders", "read_inventory"]);
    const full = await gql(lines, { id }, stock);
    assert.equal(full.destination.location.id, adminGid("Location", w.shop.locationId));
    assert.equal(full.lineItems.nodes[0].inventoryItem.id, adminGid("InventoryItem", 11));
  });
});
