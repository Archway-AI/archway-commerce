import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { prepareCheckout } from "../checkout/start.ts";
import { newCart, seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { withTx } from "../db/client.ts";
import { inventoryLevels, locations } from "../db/schema.ts";
import { inventoryItemInput } from "../inventory/input.ts";
import { createKey } from "../governance/keys.ts";
import { createShipment as createNativeShipment, shipShipment } from "../inventory/shipments.ts";
import { shipmentCreateInput } from "../inventory/input.ts";
import { cancelTransfer, deleteTransfer, shipTransfer } from "../inventory/transfers.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid, derivedLegacyId, parseAdminGid } from "./gids.ts";

const errorFields = "userErrors { code field message }";
const transfer = `id status name totalQuantity receivedQuantity tags referenceName note createdAt dateCreated
  origin { location { id } } destination { location { id } } lineItemsCount { count }
  lineItems(first: 10) { nodes { id totalQuantity shippedQuantity pickedForShipmentQuantity shippableQuantity processableQuantity inventoryItem { id } } }`;
const shipment = `id name status dateShipped dateReceived lineItemTotalQuantity totalAcceptedQuantity totalRejectedQuantity totalCanceledQuantity totalReceivedQuantity
  tracking { company arrivesAt trackingNumber trackingUrl } lineItemsCount { count }
  lineItems(first: 10) { nodes { id quantity unreceivedQuantity acceptedQuantity canceledQuantity rejectedQuantity inventoryItem { id } } }`;
const create = `mutation($input: InventoryTransferCreateInput!, $key: String!) {
  inventoryTransferCreate(input: $input) @idempotent(key: $key) { inventoryTransfer { ${transfer} } ${errorFields} }
}`;
const createShipment = `mutation($input: InventoryShipmentCreateInput!, $key: String!) {
  inventoryShipmentCreate(input: $input) @idempotent(key: $key) { inventoryShipment { ${shipment} } ${errorFields} }
}`;
const dispatch = `mutation($id: ID!, $date: DateTime) {
  inventoryShipmentMarkInTransit(id: $id, dateShipped: $date) { inventoryShipment { ${shipment} } ${errorFields} }
}`;
const receive = `mutation($id: ID!, $lines: [InventoryShipmentReceiveItemInput!], $bulk: InventoryShipmentReceiveLineItemReason, $key: String!) {
  inventoryShipmentReceive(id: $id, lineItems: $lines, bulkReceiveAction: $bulk) @idempotent(key: $key) {
    inventoryShipment { ${shipment} } ${errorFields}
  }
}`;
const cancel = `mutation($id: ID!) { inventoryTransferCancel(id: $id) { inventoryTransfer { status } ${errorFields} } }`;
const small = adminGid("InventoryItem", 11);
const large = adminGid("InventoryItem", 12);
const line = (inventoryItemId: string, quantity: number) => ({ inventoryItemId, quantity });

describe("Admin inventory transfers and shipments", () => {
  let w: OrderWorld;
  let other: string;
  const annex = randomUUIDv7();

  before(async () => {
    w = await orderWorld("agqltransfer", { stockA: 30 });
    await w.db.insert(locations).values({ orgId: w.shop.orgId, id: annex, name: "Annex" });
    const otherShop = await seedShop(w.db);
    other = (await createKey(w.db, { orgId: otherShop.orgId, kind: "person", role: "owner", display: "Another shop" })).key;
    await w.t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [w.shop.orgId, { "cm.inventory.transfer_delete": { level: 2 }, "cm.inventory_shipment.delete": { level: 2 } }]);
  });
  after(async () => { await w.done(); });

  async function appToken(title: string, scopes: string[]) {
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    return withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
  }

  async function post(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key && { "idempotency-key": key }) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  }

  async function gql(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const response = await post(query, variables, token, key);
    assert.equal(response.errors, undefined, JSON.stringify(response.errors));
    return response.data as Json;
  }

  const input = (quantity = 5, tags = ["west"]) => ({
    originLocationId: adminGid("Location", w.shop.locationId), destinationLocationId: adminGid("Location", annex),
    lineItems: [line(small, quantity)], tags, referenceName: "Spring", dateCreated: "2026-10-02T12:00:00Z",
  });

  async function draft(quantity = 5, tags?: string[]) {
    const result = (await gql(create, { input: input(quantity, tags), key: randomUUID() })).inventoryTransferCreate;
    assert.deepEqual(result.userErrors, []);
    return result.inventoryTransfer as Json;
  }

  async function level(locationId: string) {
    const l = inventoryLevels;
    const [row] = await w.db.select({ onHand: l.onHand, incoming: l.incoming }).from(l)
      .where(and(eq(l.orgId, w.shop.orgId), eq(l.variantId, w.shop.A.id), eq(l.locationId, locationId)));
    return row ?? { onHand: 0, incoming: 0 };
  }

  test("typed draft edits preserve unrelated items, stable line identities, replay deltas, and deletion receipts", async () => {
    const args = { input: { ...input(), lineItems: [line(small, 5), line(large, 2)] }, key: randomUUID() };
    const result = (await gql(create, args)).inventoryTransferCreate;
    assert.deepEqual(result.userErrors, []);
    const original = result.inventoryTransfer;
    const id = original.id;
    assert.equal(original.status, "DRAFT");
    assert.equal(original.origin.location.id, args.input.originLocationId);
    assert.equal(original.destination.location.id, args.input.destinationLocationId);
    assert.equal(original.dateCreated, "2026-10-02T12:00:00.000Z");
    assert.equal(original.totalQuantity, 7);
    assert.equal((await gql(create, args)).inventoryTransferCreate.inventoryTransfer.id, id);
    const changed = (await gql(create, { ...args, input: input(9) })).inventoryTransferCreate;
    assert.equal(changed.userErrors[0].code, "IDEMPOTENCY_KEY_PARAMETER_MISMATCH");
    const copy = (await gql(`mutation($id: ID!, $key: String!) {
      inventoryTransferDuplicate(id: $id) @idempotent(key: $key) { inventoryTransfer { id status totalQuantity } ${errorFields} }
    }`, { id, key: randomUUID() })).inventoryTransferDuplicate.inventoryTransfer;
    assert.notEqual(copy.id, id);
    assert.equal(copy.totalQuantity, 7);
    const edit = (await gql(`mutation($id: ID!) { inventoryTransferEdit(id:$id, input:{note:"Westbound", tags:["new"]}) {
      inventoryTransfer { note tags referenceName } ${errorFields}
    }}`, { id })).inventoryTransferEdit;
    assert.deepEqual(edit.inventoryTransfer, { note: "Westbound", tags: ["new"], referenceName: "Spring" });
    const set = `mutation($input: InventoryTransferSetItemsInput!, $key: String!) {
      inventoryTransferSetItems(input: $input) @idempotent(key: $key) {
        updatedLineItems { inventoryItemId deltaQuantity newQuantity } inventoryTransfer { ${transfer} } ${errorFields}
      }
    }`;
    const setArgs = { input: { id, lineItems: [line(small, 8)] }, key: randomUUID() };
    const update = (await gql(set, setArgs)).inventoryTransferSetItems;
    assert.deepEqual(update.userErrors, []);
    assert.equal(update.inventoryTransfer.totalQuantity, 10);
    assert.deepEqual(update.updatedLineItems, [{ inventoryItemId: small, deltaQuantity: 3, newQuantity: 8 }]);
    assert.deepEqual((await gql(set, setArgs)).inventoryTransferSetItems.updatedLineItems, update.updatedLineItems);
    const getLine = (t: Json, id: string) => t.lineItems.nodes.find((l: Json) => l.inventoryItem.id === id).id;
    assert.equal(getLine(original, small), getLine(update.inventoryTransfer, small));
    const remove = `mutation($input: InventoryTransferRemoveItemsInput!) {
      inventoryTransferRemoveItems(input: $input) { removedQuantities { inventoryItemId deltaQuantity newQuantity }
        inventoryTransfer { ${transfer} } ${errorFields} }
    }`;
    const removed = (await gql(remove, { input: { id, transferLineItemIds: [getLine(original, large)] } })).inventoryTransferRemoveItems;
    assert.deepEqual(removed.removedQuantities, [{ inventoryItemId: large, deltaQuantity: -2, newQuantity: 0 }]);
    assert.equal(removed.inventoryTransfer.totalQuantity, 8);
    assert.equal(getLine(original, small), getLine(removed.inventoryTransfer, small));
    assert.equal((await gql(cancel, { id })).inventoryTransferCancel.inventoryTransfer.status, "CANCELED");
    const del = `mutation($id: ID!) { inventoryTransferDelete(id:$id) { deletedId ${errorFields} } }`;
    const key = randomUUID();
    assert.equal((await gql(del, { id }, ADMIN_TOKEN, key)).inventoryTransferDelete.deletedId, id);
    assert.equal((await gql(del, { id }, ADMIN_TOKEN, key)).inventoryTransferDelete.deletedId, id);
    assert.deepEqual((await gql(create, args)).inventoryTransferCreate, result);
    assert.deepEqual((await gql(set, setArgs)).inventoryTransferSetItems, update);
    assert.equal((await gql("query($id:ID!){ inventoryTransfer(id:$id){id} }", { id })).inventoryTransfer, null);
  });

  test("stock moves once across draft, dispatch, split receipt, refusal and bulk completion", async () => {
    const id = (await draft()).id;
    const before = await level(w.shop.locationId);
    const trackingInput = { company: "Ground", arrivesAt: "2026-12-30T00:00:00.000Z", trackingUrl: "https://carrier.test/42", trackingNumber: "West42" };
    const args = { key: randomUUID(), input: { movementId: id, lineItems: [line(small, 5)], trackingInput } };
    const result = (await gql(createShipment, args)).inventoryShipmentCreate;
    assert.deepEqual(result.userErrors, []);
    const box = result.inventoryShipment;
    const shipmentLineItemId = box.lineItems.nodes[0].id;
    assert.equal(box.status, "DRAFT");
    assert.deepEqual(box.tracking, trackingInput);
    assert.equal((await gql(createShipment, args)).inventoryShipmentCreate.inventoryShipment.id, box.id);
    assert.equal((await gql(createShipment, { ...args, key: randomUUID() })).inventoryShipmentCreate.userErrors[0].code, "INVALID_QUANTITY");
    assert.deepEqual(await level(w.shop.locationId), before);
    const query = `query($id:ID!) { inventoryTransfer(id:$id) { ${transfer} shipments(first:1) { nodes { id status } } } }`;
    const pending = (await gql(query, { id })).inventoryTransfer;
    assert.equal(pending.lineItems.nodes[0].pickedForShipmentQuantity, 5);
    assert.equal(pending.lineItems.nodes[0].processableQuantity, 0);
    assert.equal((await gql(cancel, { id })).inventoryTransferCancel.userErrors[0].code, "SHIPMENT_EXISTS");
    // Same transfer version as before the shipment was added. A queued operation must check again under lock.
    const stored = parseAdminGid(id)!.id;
    await assert.rejects(withTx(w.db, tx => cancelTransfer(tx, w.shop.orgId, stored, 1, undefined, true)), /has shipments/);
    await assert.rejects(withTx(w.db, tx => deleteTransfer(tx, w.shop.orgId, stored, 1, true)), /has shipments/);
    const reroute = `mutation($id:ID!, $input:InventoryTransferEditInput!) {
      inventoryTransferEdit(id:$id,input:$input) { inventoryTransfer { ${transfer} } ${errorFields} }
    }`;
    const swapped = { originId: adminGid("Location", annex), destinationId: adminGid("Location", w.shop.locationId) };
    const refused = (await gql(reroute, { id, input: swapped })).inventoryTransferEdit;
    assert.equal(refused.userErrors[0].code, "TRANSFER_LOCATION_IMMUTABLE");
    const note = { id, input: { note: "Awaiting dispatch" } };
    const noteKey = randomUUID();
    const edited = (await gql(reroute, note, ADMIN_TOKEN, noteKey)).inventoryTransferEdit;
    assert.deepEqual(edited.userErrors, []);
    assert.equal(edited.inventoryTransfer.lineItems.nodes[0].pickedForShipmentQuantity, 5);
    const invalid = (await gql(dispatch, { id: box.id, date: trackingInput.arrivesAt })).inventoryShipmentMarkInTransit;
    assert.equal(invalid.userErrors[0].code, "INVALID");
    const key = randomUUID();
    const ship = async () => (await gql(dispatch, { id: box.id }, ADMIN_TOKEN, key)).inventoryShipmentMarkInTransit;
    const sent = await ship();
    assert.deepEqual(sent.userErrors, []);
    assert.equal(sent.inventoryShipment.status, "IN_TRANSIT");
    assert.ok(sent.inventoryShipment.dateShipped);
    assert.equal((await ship()).inventoryShipment.status, "IN_TRANSIT");
    assert.deepEqual(await level(w.shop.locationId), { onHand: before.onHand - 5, incoming: 0 });
    assert.deepEqual(await level(annex), { onHand: 0, incoming: 5 });
    const lines = [
      { shipmentLineItemId, quantity: 2, reason: "ACCEPTED" }, { shipmentLineItemId, quantity: 1, reason: "REJECTED" },
    ];
    const receipt = { id: box.id, lines, key: randomUUID() };
    const partial = (await gql(receive, receipt)).inventoryShipmentReceive;
    assert.deepEqual(partial.userErrors, []);
    assert.equal(partial.inventoryShipment.status, "PARTIALLY_RECEIVED");
    assert.equal(partial.inventoryShipment.totalAcceptedQuantity, 2);
    assert.equal(partial.inventoryShipment.totalRejectedQuantity, 1);
    assert.equal(partial.inventoryShipment.totalReceivedQuantity, 3);
    assert.ok(partial.inventoryShipment.dateReceived);
    assert.equal(partial.inventoryShipment.lineItems.nodes[0].unreceivedQuantity, 2);
    assert.equal((await gql(receive, receipt)).inventoryShipmentReceive.inventoryShipment.totalReceivedQuantity, 3);
    assert.deepEqual(await level(annex), { onHand: 2, incoming: 2 });
    const over = (await gql(receive, { ...receipt, key: randomUUID() })).inventoryShipmentReceive;
    assert.equal(over.userErrors[0].code, "INVALID_QUANTITY");
    const cancelUnits = (await gql(receive, { id: box.id, key: randomUUID(), bulk: "CANCELED" })).inventoryShipmentReceive;
    assert.equal(cancelUnits.userErrors[0].code, "INVALID_SHIPMENT_INPUT");
    assert.deepEqual(await level(annex), { onHand: 2, incoming: 2 });
    const complete = (await gql(receive, { id: box.id, key: randomUUID(), bulk: "ACCEPTED" })).inventoryShipmentReceive.inventoryShipment;
    assert.equal(complete.status, "RECEIVED");
    assert.equal(complete.dateReceived, partial.inventoryShipment.dateReceived);
    assert.deepEqual(await level(annex), { onHand: 4, incoming: 0 });
    assert.deepEqual((await gql(createShipment, args)).inventoryShipmentCreate, result);
    assert.deepEqual((await gql(reroute, note, ADMIN_TOKEN, noteKey)).inventoryTransferEdit, edited);
    assert.deepEqual(await ship(), sent);
    assert.deepEqual((await gql(receive, receipt)).inventoryShipmentReceive, partial);
    assert.deepEqual(await level(annex), { onHand: 4, incoming: 0 });
    const final = (await gql(query, { id })).inventoryTransfer;
    assert.equal(final.status, "TRANSFERRED");
    assert.equal(final.receivedQuantity, 5);
    assert.equal(final.lineItems.nodes[0].shippedQuantity, 5);
    assert.deepEqual(final.shipments.nodes, [{ id: box.id, status: "RECEIVED" }]);
    const ids = [id, pending.lineItems.nodes[0].id, box.id, shipmentLineItemId];
    const nodes = "query($ids:[ID!]!) { nodes(ids:$ids) { id } }";
    assert.deepEqual((await gql(nodes, { ids })).nodes.map((n: Json) => n.id), ids);
    assert.deepEqual((await gql(nodes, { ids }, other)).nodes, [null, null, null, null]);
    assert.equal((await gql(query, { id }, other)).inventoryTransfer, null);
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });

  test("UUID cursors respect filters, reverse and shop boundaries for transfers and shipments", async () => {
    const a = await draft(2, ["cursor"]);
    const b = await draft(2, ["cursor"]);
    const page = `query($q: String!, $after: String, $reverse: Boolean) {
      inventoryTransfers(first: 1, query: $q, after: $after, reverse: $reverse, sortKey: ORIGIN_NAME) {
        nodes { id lineItemsCount(query: "inventory_item_id:11") { count } }
        pageInfo { endCursor hasNextPage hasPreviousPage }
      }
    }`;
    const q = `product_id:100 AND tag:cursor AND status:draft AND origin_id:${derivedLegacyId(w.shop.locationId)} AND destination_id:${derivedLegacyId(annex)}`;
    const first = (await gql(page, { q })).inventoryTransfers;
    assert.deepEqual(first.nodes, [{ id: a.id, lineItemsCount: { count: 1 } }]);
    assert.equal(first.pageInfo.hasNextPage, true);
    const after = first.pageInfo.endCursor;
    const second = (await gql(page, { q, after })).inventoryTransfers;
    assert.equal(second.nodes[0].id, b.id);
    assert.equal(second.pageInfo.hasPreviousPage, true);
    assert.equal(second.pageInfo.hasNextPage, false);
    assert.equal((await gql(page, { q, reverse: true })).inventoryTransfers.nodes[0].id, b.id);
    assert.deepEqual((await gql(page, { q, after }, other)).inventoryTransfers.nodes, []);
    const shipments = [];
    for (const t of [a, b]) {
      const input = { movementId: t.id, lineItems: [line(small, 1)], trackingInput: { trackingNumber: "PAGE" } };
      shipments.push((await gql(createShipment, { input, key: randomUUID() })).inventoryShipmentCreate.inventoryShipment.id);
    }
    const boxes = `query($before:String) {
      inventoryShipments(last:1,before:$before,sortKey:CREATED_AT,query:"tracking_number:PAGE AND destination_id:${derivedLegacyId(annex)}") {
        nodes { id } pageInfo { startCursor hasPreviousPage }
      }
    }`;
    const last = (await gql(boxes, {})).inventoryShipments;
    assert.equal(last.nodes[0].id, shipments[1]);
    assert.equal(last.pageInfo.hasPreviousPage, true);
    assert.equal((await gql(boxes, { before: last.pageInfo.startCursor })).inventoryShipments.nodes[0].id, shipments[0]);
    assert.deepEqual((await gql(boxes, {}, other)).inventoryShipments.nodes, []);
  });

  test("grants separate transfer, shipment, nested inventory and receipt access", async () => {
    const transfers = await appToken("Transfer desk", ["write_inventory_transfers"]);
    const shipper = await appToken("Shipper", ["write_inventory_shipments"]);
    const receiver = await appToken("Receiver", ["write_inventory_shipments_received_items"]);
    const t = await draft(2);
    const query = `query($id:ID!) {
      inventoryTransfer(id:$id) { id lineItems(first:1) { nodes { inventoryItem { id } } } shipments(first:1) { nodes { id } } }
    }`;
    const nested = await post(query, { id: t.id }, transfers);
    assert.ok(nested.errors.some((e: Json) => e.path.at(-1) === "shipments"));
    const inventory = await post("query($id:ID!){inventoryTransfer(id:$id){lineItems(first:1){nodes{inventoryItem{id}}}}}", { id: t.id }, transfers);
    assert.equal(inventory.errors[0].extensions.code, "ACCESS_DENIED");
    const request = { key: randomUUID(), input: { movementId: t.id, lineItems: [line(small, 2)] } };
    assert.equal((await post(createShipment, request, transfers)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await gql(createShipment, request, other)).inventoryShipmentCreate.userErrors[0].code, "TRANSFER_NOT_FOUND");
    const add = createShipment.replace(shipment, "id status");
    const made = (await gql(add, request, shipper)).inventoryShipmentCreate;
    assert.deepEqual(made.userErrors, []);
    const id = made.inventoryShipment.id;
    const node = "query($id:ID!){ node(id:$id) { id } }";
    assert.equal((await post(node, { id }, transfers)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await post(node, { id: t.id }, shipper)).errors[0].extensions.code, "ACCESS_DENIED");
    const send = dispatch.replace(shipment, "id status");
    assert.equal((await gql(send, { id }, shipper)).inventoryShipmentMarkInTransit.inventoryShipment.status, "IN_TRANSIT");
    const receipt = { id, bulk: "REJECTED", key: randomUUID() };
    const before = await level(annex);
    assert.equal((await post(receive, receipt, shipper)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await gql(receive, receipt, other)).inventoryShipmentReceive.userErrors[0].code, "SHIPMENT_NOT_FOUND");
    assert.deepEqual(await level(annex), before);
    const write = receive.replace(`inventoryShipment { ${shipment} }`, "");
    assert.deepEqual((await gql(write, receipt, receiver)).inventoryShipmentReceive.userErrors, []);
    assert.deepEqual(await level(annex), { incoming: before.incoming - 2, onHand: before.onHand });
    const read = await gql("query($id:ID!) {inventoryShipment(id:$id){status totalRejectedQuantity}}", { id }, shipper);
    assert.deepEqual(read.inventoryShipment, { status: "RECEIVED", totalRejectedQuantity: 2 });
  });

  test("sequential aliases retain earlier line changes and stale shipment plans cannot follow a route change", async () => {
    const t = await draft(2);
    const id = t.id;
    const update = `mutation($id: ID!, $first: String!, $second: String!) {
      a: inventoryTransferSetItems(input:{id:$id,lineItems:[{inventoryItemId:"${large}",quantity:3}]}) @idempotent(key:$first) {
        inventoryTransfer { totalQuantity } ${errorFields}
      }
      b: inventoryTransferSetItems(input:{id:$id,lineItems:[{inventoryItemId:"${small}",quantity:6}]}) @idempotent(key:$second) {
        inventoryTransfer { totalQuantity } ${errorFields}
      }
    }`;
    const pair = await gql(update, { id, first: randomUUID(), second: randomUUID() });
    assert.equal(pair.a.inventoryTransfer.totalQuantity, 5);
    assert.equal(pair.b.inventoryTransfer.totalQuantity, 9);
    const before = await level(w.shop.locationId);
    const edit = `mutation($id: ID!, $input: InventoryTransferEditInput!) {
      inventoryTransferEdit(id:$id, input:$input) { inventoryTransfer { destination { location { id } } } ${errorFields} }
    }`;
    const reverse = { originId: adminGid("Location", annex), destinationId: adminGid("Location", w.shop.locationId) };
    const change = (await gql(edit, { id, input: reverse })).inventoryTransferEdit;
    assert.equal(change.inventoryTransfer.destination.location.id, reverse.destinationId);
    const planned = shipmentCreateInput({ lines: [line(w.shop.A.id, 1)] });
    await assert.rejects(withTx(w.db, tx => createNativeShipment(tx, w.shop.orgId, parseAdminGid(id)!.id, planned, 3)), /Version conflict/);
    const current = await gql("query($id:ID!){ inventoryTransfer(id:$id){shipments(first:1){nodes{id}}} }", { id });
    assert.deepEqual(current.inventoryTransfer.shipments.nodes, []);
    assert.deepEqual(await level(w.shop.locationId), before);
  });

  test("repacking preserves line identities, enforces shared capacity and returns the original receipt on retries", async () => {
    const request = { ...input(), lineItems: [line(small, 4), line(large, 3)] };
    const movementId = (await gql(create, { input: request, key: randomUUID() })).inventoryTransferCreate.inventoryTransfer.id;
    const pack = async (barcode: string) => (await gql(createShipment, {
      input: { movementId, barcode, lineItems: [line(small, 1)] }, key: randomUUID(),
    })).inventoryShipmentCreate;
    const box = (await pack("BOX-1")).inventoryShipment;
    const second = (await pack("BOX-2")).inventoryShipment;
    const id = box.id;
    const smallLine = box.lineItems.nodes[0].id;
    const add = `mutation($id:ID!, $key:String!){
      inventoryShipmentAddItems(id:$id, lineItems:[{inventoryItemId:"${large}",quantity:2}]) @idempotent(key:$key) {
        addedItems { id quantity } inventoryShipment { ${shipment} } ${errorFields}
      }
    }`;
    const args = { id, key: randomUUID() };
    const reader = await appToken("Shipment reader", ["read_inventory_shipments"]);
    assert.ok((await post(add, args, reader)).errors);
    assert.equal((await gql(add, args, other)).inventoryShipmentAddItems.userErrors[0].code, "SHIPMENT_NOT_FOUND");
    const result = (await gql(add, args)).inventoryShipmentAddItems;
    assert.deepEqual(result.userErrors, []);
    await assert.rejects(withTx(w.db, tx => shipShipment(tx, w.shop.orgId, parseAdminGid(id)!.id, "queued", 1)), /Version conflict/);
    assert.equal(result.addedItems.length, 1);
    assert.equal(result.addedItems[0].quantity, 2);
    const largeLine = result.addedItems[0].id;
    assert.equal((await gql(add, { id, key: randomUUID() })).inventoryShipmentAddItems.userErrors[0].code, "DUPLICATE_ITEM");
    const update = `mutation($id:ID!, $line:ID!, $n:Int!){
      inventoryShipmentUpdateItemQuantities(id:$id,items:[{shipmentLineItemId:$line,quantity:$n}]) {
        shipment { lineItemTotalQuantity } updatedLineItems { id quantity } ${errorFields}
      }
    }`;
    const changed = (await gql(update, { id, line: largeLine, n: 1 })).inventoryShipmentUpdateItemQuantities;
    assert.deepEqual(changed.updatedLineItems, [{ id: largeLine, quantity: 1 }]);
    assert.equal(changed.shipment.lineItemTotalQuantity, 2);
    const rivals = await Promise.all([box, second].map(b => gql(update, { id: b.id, line: b.lineItems.nodes[0].id, n: 3 })));
    assert.equal(rivals.filter(r => r.inventoryShipmentUpdateItemQuantities.userErrors.length === 0).length, 1);
    const rejected = rivals.flatMap(r => r.inventoryShipmentUpdateItemQuantities.userErrors);
    assert.equal(rejected[0].code, "INVALID_QUANTITY");
    assert.deepEqual(rejected[0].field, ["items", "0", "quantity"]);
    const remove = `mutation($id:ID!, $line:ID!) {
      inventoryShipmentRemoveItems(id:$id,lineItems:[$line]) { inventoryShipment { ${shipment} } ${errorFields} }
    }`;
    const invalid = (await gql(remove, { id, line: second.lineItems.nodes[0].id })).inventoryShipmentRemoveItems;
    assert.equal(invalid.userErrors[0].code, "ITEM_NOT_FOUND");
    const removed = (await gql(remove, { id, line: largeLine })).inventoryShipmentRemoveItems;
    assert.deepEqual(removed.inventoryShipment.lineItems.nodes.map((l: Json) => l.id), [smallLine]);
    assert.deepEqual((await gql(add, args)).inventoryShipmentAddItems, result);
    const del = `mutation($id:ID!) { inventoryShipmentDelete(id:$id) { id ${errorFields} } }`;
    const deletionKey = randomUUID();
    assert.equal((await gql(del, { id }, ADMIN_TOKEN, deletionKey)).inventoryShipmentDelete.id, id);
    assert.equal((await gql(del, { id }, ADMIN_TOKEN, deletionKey)).inventoryShipmentDelete.id, id);
    assert.equal((await gql("query($id:ID!){inventoryShipment(id:$id){id}}", { id })).inventoryShipment, null);
    assert.deepEqual((await pack("BOX-1")).userErrors, []);
  });

  test("immediate dispatch debits once, rolls back a failed draft and keeps tracking patches separate from item edits", async () => {
    const movementId = (await draft(3)).id;
    const send = createShipment.replace("inventoryShipmentCreate", "inventoryShipmentCreateInTransit").replace("id name", "id barcode name");
    const args = { input: { movementId, barcode: "TRUCK-1", lineItems: [line(small, 2)], trackingInput: { company: "Road" } }, key: randomUUID() };
    const before = await level(w.shop.locationId);
    const result = (await gql(send, args)).inventoryShipmentCreateInTransit;
    assert.deepEqual(result.userErrors, []);
    const box = result.inventoryShipment;
    const id = box.id;
    assert.equal(box.status, "IN_TRANSIT");
    assert.equal(box.barcode, "TRUCK-1");
    assert.deepEqual((await gql(send, args)).inventoryShipmentCreateInTransit, result);
    assert.equal((await level(w.shop.locationId)).onHand, before.onHand - 2);
    const edit = `mutation($id:ID!) {
      inventoryShipmentSetTracking(id:$id,tracking:{trackingNumber:"RD-1"}) { inventoryShipment { tracking { company trackingNumber } } ${errorFields} }
    }`;
    const tracking = (await gql(edit, { id })).inventoryShipmentSetTracking;
    assert.deepEqual(tracking.inventoryShipment.tracking, { company: "Road", trackingNumber: "RD-1" });
    const set = `mutation($id:ID!, $barcode:String!){
      inventoryShipmentSetBarcode(id:$id,barcode:$barcode) { inventoryShipment { barcode } ${errorFields} }
    }`;
    const duplicate = { movementId, barcode: "TRUCK-1", lineItems: [line(small, 1)] };
    assert.equal((await gql(createShipment, { input: duplicate, key: randomUUID() })).inventoryShipmentCreate.userErrors[0].code, "BARCODE_DUPLICATE");
    const otherBox = (await gql(createShipment, { input: { ...duplicate, barcode: "TRUCK-3" }, key: randomUUID() })).inventoryShipmentCreate.inventoryShipment;
    assert.ok(otherBox.id);
    assert.equal((await gql(set, { id, barcode: "TRUCK-3" })).inventoryShipmentSetBarcode.userErrors[0].code, "BARCODE_DUPLICATE");
    assert.equal((await gql(set, { id, barcode: "TRUCK-2" })).inventoryShipmentSetBarcode.inventoryShipment.barcode, "TRUCK-2");
    const lookup = `query($q:String!) { inventoryShipments(first:5,query:$q){ nodes { id } } }`;
    assert.deepEqual((await gql(lookup, { q: "barcode:TRUCK-1" })).inventoryShipments.nodes, []);
    assert.deepEqual((await gql(lookup, { q: "barcode:TRUCK-2" })).inventoryShipments.nodes, [{ id }]);
    const del = `mutation($id:ID!) { inventoryShipmentDelete(id:$id) { id ${errorFields} } }`;
    assert.equal((await gql(del, { id })).inventoryShipmentDelete.userErrors[0].code, "INVALID_SHIPMENT_STATUS");
    const big = (await draft(1000)).id;
    const failed = await gql(send, { input: { movementId: big, lineItems: [line(small, 1000)] }, key: randomUUID() });
    assert.ok(failed.inventoryShipmentCreateInTransit.userErrors.length);
    const live = await gql("query($id:ID!){inventoryTransfer(id:$id){shipments(first:1){nodes{id}}}}", { id: big });
    assert.deepEqual(live.inventoryTransfer.shipments.nodes, []);
    assert.equal((await level(w.shop.locationId)).onHand, before.onHand - 2);
  });

  test("an inventory-scoped update round-trips cost, customs, weight and SKU without granting product edits", async () => {
    const edit = `mutation($id:ID!, $input:InventoryItemInput!) {
      inventoryItemUpdate(id:$id,input:$input) {
        inventoryItem { id sku tracked requiresShipping countryCodeOfOrigin harmonizedSystemCode
          unitCost { amount currencyCode } measurement { weight { value unit } } }
        userErrors { message field }
      }
    }`;
    const input = { cost: "7.25", countryCodeOfOrigin: "CA", sku: "TEE-L", requiresShipping: true, tracked: true,
      harmonizedSystemCode: "610910", measurement: { weight: { value: 0.5, unit: "KILOGRAMS" } } };
    const args = { input, id: large };
    const read = await appToken("Inventory read", ["read_inventory"]);
    const write = await appToken("Inventory write", ["write_inventory"]);
    assert.ok((await post(edit, args, read)).errors);
    const key = randomUUID();
    const result = (await gql(edit, args, write, key)).inventoryItemUpdate;
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual(result.inventoryItem, {
      id: large, sku: "TEE-L", tracked: true, requiresShipping: true, countryCodeOfOrigin: "CA", harmonizedSystemCode: "610910",
      unitCost: { amount: "7.25", currencyCode: "CAD" }, measurement: { weight: { value: 500, unit: "GRAMS" } },
    });
    assert.deepEqual((await gql(edit, args, write, key)).inventoryItemUpdate, result);
    assert.throws(() => inventoryItemInput({ countryHsCodes: { QQ: "610910" } }));
    const codes = [{ countryCode: "US", harmonizedSystemCode: "6109100010" }, { countryCode: "GB", harmonizedSystemCode: "6109100020" }];
    const customs = await gql(edit, { id: large, input: {
      provinceCodeOfOrigin: "ON", countryHarmonizedSystemCodes: [...codes, { countryCode: null, harmonizedSystemCode: "610990" }],
    } });
    assert.deepEqual(customs.inventoryItemUpdate.userErrors, []);
    const details = `query($id:ID!, $after:String) {
      inventoryItem(id:$id) { provinceCodeOfOrigin harmonizedSystemCode duplicateSkuCount trackedEditable { locked reason }
        countryHarmonizedSystemCodes(first:1,after:$after) { nodes { countryCode harmonizedSystemCode } pageInfo { endCursor hasNextPage } }
      }
    }`;
    const savedCustoms = (await gql(details, { id: large }, read)).inventoryItem;
    const history = `query($id:ID!) { inventoryItem(id:$id) {
      inventoryHistoryUrl
      stocked: inventoryLevels(first:10,query:"inventory_item_id:12 AND created_at:>2000-01-01"){nodes{id}}
      other: inventoryLevels(first:10,query:"inventory_item_id:11"){nodes{id}}
      future: inventoryLevels(first:10,query:"updated_at:>2099-01-01"){nodes{id}}
    }}`;
    const previous = process.env.ARCHWAY_ADMIN_ORIGIN;
    try {
      process.env.ARCHWAY_ADMIN_ORIGIN = "https://admin.example.com";
      const saved = (await gql(history, { id: large }, read)).inventoryItem;
      assert.equal(saved.inventoryHistoryUrl, "https://admin.example.com/inventory/items/" + w.shop.B.id);
      assert.ok(saved.stocked.nodes.length);
      assert.deepEqual(saved.other.nodes, []);
      assert.deepEqual(saved.future.nodes, []);
      process.env.ARCHWAY_ADMIN_ORIGIN = "https://admin.example.com/path";
      assert.equal((await gql(history, { id: large }, read)).inventoryItem.inventoryHistoryUrl, null);
    } finally {
      if (previous === undefined) delete process.env.ARCHWAY_ADMIN_ORIGIN;
      else process.env.ARCHWAY_ADMIN_ORIGIN = previous;
    }
    assert.equal(savedCustoms.provinceCodeOfOrigin, "ON");
    assert.equal(savedCustoms.harmonizedSystemCode, "610990");
    assert.equal(savedCustoms.duplicateSkuCount, 0);
    assert.deepEqual(savedCustoms.trackedEditable, { locked: false, reason: null });
    const page = savedCustoms.countryHarmonizedSystemCodes;
    assert.deepEqual(page.nodes, [codes[1]]);
    assert.equal(page.pageInfo.hasNextPage, true);
    const next = (await gql(details, { id: large, after: page.pageInfo.endCursor }, read)).inventoryItem;
    assert.deepEqual(next.countryHarmonizedSystemCodes.nodes, [codes[0]]);
    const rejected = await gql(edit, { id: large, input: { countryHarmonizedSystemCodes: [codes[0], codes[0]], sku: "PARTIAL" } });
    assert.ok(rejected.inventoryItemUpdate.userErrors.length);
    const view = `query($id:ID!) { inventoryItem(id:$id) { sku variants(first:1) { nodes { id } } locationsCount { count } } }`;
    const saved = (await gql(view, { id: large })).inventoryItem;
    assert.equal(saved.sku, "TEE-L");
    assert.deepEqual(saved.variants.nodes, [{ id: adminGid("ProductVariant", 12) }]);
    assert.ok(saved.locationsCount.count > 0);
    const clear = (await gql(edit, { id: large, input: { cost: null, measurement: { weight: null }, provinceCodeOfOrigin: null, countryHarmonizedSystemCodes: [] } })).inventoryItemUpdate;
    const reset = (await gql(details, { id: large })).inventoryItem;
    assert.deepEqual(reset.countryHarmonizedSystemCodes.nodes, []);
    assert.equal(reset.provinceCodeOfOrigin, null);
    assert.equal(reset.harmonizedSystemCode, "610990");
    assert.equal(clear.inventoryItem.unitCost, null);
    assert.equal(clear.inventoryItem.measurement.weight, null);
  });

  test("initial stocking races create one ledger entry and never overwrite an existing count", async () => {
    const site = randomUUIDv7();
    await w.db.insert(locations).values({ orgId: w.shop.orgId, id: site, name: "Pop up" });
    const activate = `mutation($item:ID!, $location:ID!, $n:Int!, $key:String!) {
      inventoryActivate(inventoryItemId:$item,locationId:$location,onHand:$n) @idempotent(key:$key) {
        inventoryLevel { id isActive quantities(names:["available","on_hand"]){ quantity } }
        userErrors { message field }
      }
    }`;
    const location = adminGid("Location", site);
    const args = [7, 11].map(n => ({ item: small, location, n, key: randomUUID() }));
    const writer = await appToken("Stock writer", ["write_inventory"]);
    const outcomes = await Promise.all(args.map(v => gql(activate, v, writer)));
    const results = outcomes.map(r => r.inventoryActivate);
    assert.equal(results.filter(r => r.inventoryLevel).length, 1, JSON.stringify(results));
    const i = results.findIndex(r => r.inventoryLevel);
    const winner = results[i];
    assert.equal(winner.inventoryLevel.isActive, true);
    assert.deepEqual(winner.inventoryLevel.quantities, [{ quantity: args[i].n }, { quantity: args[i].n }]);
    assert.deepEqual((await gql(activate, args[i], writer)).inventoryActivate, winner);
    assert.equal((await level(site)).onHand, args[i].n);
    const db = await w.t.pool.query("select count(*) from base.cm__inventory_adjustments where org_id=$1 and variant_id=$2 and location_id=$3", [w.shop.orgId, w.shop.A.id, site]);
    assert.equal(Number(db.rows[0].count), 1);
    assert.ok((await gql(activate, { ...args[i], key: randomUUID() }, other)).inventoryActivate.userErrors.length);
  });

  const createReady = `mutation($input:InventoryTransferCreateAsReadyToShipInput!, $key:String!) {
    inventoryTransferCreateAsReadyToShip(input:$input) @idempotent(key:$key) { inventoryTransfer { ${transfer} } ${errorFields} }
  }`;
  const markReady = `mutation($id:ID!) {
    inventoryTransferMarkAsReadyToShip(id:$id) { inventoryTransfer { ${transfer} } ${errorFields} }
  }`;
  const readTransfer = "query($id:ID!) { inventoryTransfer(id:$id) { id status } }";

  async function stockAtOrigin() {
    const l = inventoryLevels;
    const [row] = await w.db.select({ onHand: l.onHand, reserved: l.reserved, committed: l.committed }).from(l)
      .where(and(eq(l.orgId, w.shop.orgId), eq(l.variantId, w.shop.A.id), eq(l.locationId, w.shop.locationId)));
    return row;
  }

  async function assertBalanced() {
    const violations = await checkInvariants(w.t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  }

  test("ready stock is held once, split dispatch consumes only its share, and cancellation restores the rest", async () => {
    const before = await stockAtOrigin();
    const destination = await level(annex);
    const { id } = await draft(5);
    const key = randomUUID();
    assert.equal((await gql(markReady, { id }, other)).inventoryTransferMarkAsReadyToShip.userErrors[0].code, "TRANSFER_NOT_FOUND");
    const ready = (await gql(markReady, { id }, ADMIN_TOKEN, key)).inventoryTransferMarkAsReadyToShip;
    assert.deepEqual(ready.userErrors, []);
    assert.equal(ready.inventoryTransfer.status, "READY_TO_SHIP");
    assert.deepEqual((await gql(markReady, { id }, ADMIN_TOKEN, key)).inventoryTransferMarkAsReadyToShip, ready);
    assert.equal((await gql(markReady, { id })).inventoryTransferMarkAsReadyToShip.userErrors[0].code, "INVALID_TRANSFER_STATUS");
    assert.equal((await gql(readTransfer, { id })).inventoryTransfer.status, "READY_TO_SHIP");
    const list = await gql('{ inventoryTransfers(first:10, query:"status:READY_TO_SHIP") { nodes { id status } } }', {});
    assert.deepEqual(list.inventoryTransfers.nodes, [{ id, status: "READY_TO_SHIP" }]);
    const drop = `mutation($id:ID!) { inventoryTransferDelete(id:$id) { deletedId ${errorFields} } }`;
    assert.ok((await gql(drop, { id })).inventoryTransferDelete.userErrors.length);
    assert.deepEqual(await stockAtOrigin(), { ...before, reserved: before.reserved + 5 });
    assert.deepEqual(await level(annex), destination);
    await assertBalanced();
    const packed = await gql(createShipment, { key: randomUUID(), input: { movementId: id, lineItems: [line(small, 2)] } });
    const box = packed.inventoryShipmentCreate.inventoryShipment.id;
    const sent = (await gql(dispatch, { id: box })).inventoryShipmentMarkInTransit;
    assert.deepEqual(sent.userErrors, []);
    assert.deepEqual(await stockAtOrigin(), { ...before, onHand: before.onHand - 2, reserved: before.reserved + 3 });
    assert.deepEqual(await level(annex), { ...destination, incoming: destination.incoming + 2 });
    await assertBalanced();
    await withTx(w.db, tx => cancelTransfer(tx, w.shop.orgId, parseAdminGid(id)!.id, undefined));
    assert.deepEqual(await stockAtOrigin(), before);
    assert.deepEqual(await level(annex), destination);
    await assertBalanced();
  });

  test("competing direct creates never reserve more than available and receipts replay after cancellation", async () => {
    const before = await stockAtOrigin();
    const units = before.onHand - before.reserved - before.committed;
    assert.ok(units > 0);
    const attempts = [randomUUID(), randomUUID()].map(key => ({ input: input(units), key }));
    const reader = await appToken("Ready reader", ["read_inventory_transfers"]);
    assert.equal((await post(createReady, attempts[0], reader)).errors[0].extensions.code, "ACCESS_DENIED");
    const missing = await post(createReady.replace(" @idempotent(key:$key)", "").replace(", $key:String!", ""), { input: input(1) });
    assert.equal(missing.errors[0].extensions.code, "BAD_USER_INPUT");
    const results = await Promise.all(attempts.map(async args => (await gql(createReady, args)).inventoryTransferCreateAsReadyToShip));
    assert.equal(results.filter(r => r.inventoryTransfer).length, 1);
    const i = results.findIndex(r => r.inventoryTransfer);
    const { id, status } = results[i].inventoryTransfer;
    assert.equal(status, "READY_TO_SHIP");
    assert.ok(results[1 - i].userErrors.length);
    assert.deepEqual(await stockAtOrigin(), { ...before, reserved: before.reserved + units });
    await assertBalanced();
    const closed = (await gql(cancel, { id })).inventoryTransferCancel;
    assert.deepEqual(closed.userErrors, []);
    assert.deepEqual((await gql(createReady, attempts[i])).inventoryTransferCreateAsReadyToShip, results[i]);
    assert.equal((await gql(readTransfer, { id })).inventoryTransfer.status, "CANCELED");
    assert.deepEqual(await stockAtOrigin(), before);
    await assertBalanced();
  });

  test("a whole transfer consumes only its reservation alongside an open checkout", async () => {
    const before = await stockAtOrigin();
    const cart = await newCart(w.shop, [{ variant: w.shop.A, quantity: 1 }], [], "buyer@example.com");
    const order = await withOrg(w.shop.orgId, () => prepareCheckout(w.db, { paymentsShop: undefined }, cart.token, cart.key));
    assert.equal(order.kind, "created");
    const response = await gql(createReady, { input: input(3), key: randomUUID() });
    const id = parseAdminGid(response.inventoryTransferCreateAsReadyToShip.inventoryTransfer.id)!.id;
    assert.equal((await stockAtOrigin()).reserved, before.reserved + 4);
    await assertBalanced();
    await withTx(w.db, tx => shipTransfer(tx, w.shop.orgId, id, undefined));
    assert.deepEqual(await stockAtOrigin(), { ...before, reserved: before.reserved + 1, onHand: before.onHand - 3 });
    await assertBalanced();
    await withTx(w.db, tx => cancelTransfer(tx, w.shop.orgId, id, undefined));
    assert.deepEqual(await stockAtOrigin(), { ...before, reserved: before.reserved + 1 });
    assert.ok(await withTx(w.db, tx => releaseCheckout(tx, w.shop.orgId, order.checkout.checkoutId)));
    assert.deepEqual(await stockAtOrigin(), before);
    await assertBalanced();
  });

  test("a merchant's shipping approval rule also gates a reservation without changing stock", async () => {
    const app = await appToken("Reserve", ["write_inventory_transfers"]);
    const { id } = await draft(2);
    const before = await stockAtOrigin();
    await w.t.pool.query("update base.cm__gov_policy set rules = $2 where org_id = $1",
      [w.shop.orgId, { "cm.inventory.transfer_ship": { level: 1 } }]);
    const mutation = `mutation($id:ID!) { inventoryTransferMarkAsReadyToShip(id:$id) { inventoryTransfer { status } ${errorFields} } }`;
    const result = (await gql(mutation, { id }, app)).inventoryTransferMarkAsReadyToShip;
    assert.equal(result.userErrors[0].code, "PENDING_APPROVAL");
    assert.equal((await gql(readTransfer, { id })).inventoryTransfer.status, "DRAFT");
    assert.deepEqual(await stockAtOrigin(), before);
  });

  test("invalid inputs fail closed and pending transfers leave no inventory change", async () => {
    const missing = await post(create.replace("@idempotent(key: $key)", "").replace(", $key: String!", ""), { input: input() });
    assert.match(missing.errors[0].message, /requires @idempotent/);
    const duplicate = { ...input(), lineItems: [line(small, 2), line(adminGid("InventoryItem", w.shop.A.id), 1)] };
    const error = (await gql(create, { input: duplicate, key: randomUUID() })).inventoryTransferCreate.userErrors[0];
    assert.equal(error.code, "DUPLICATE_ITEM");
    assert.deepEqual(error.field, ["input", "lineItems", "1", "inventoryItemId"]);
    const overflow = { ...input(), lineItems: [line(small, 2_147_483_647), line(large, 1)] };
    const invalid = (await gql(create, { input: overflow, key: randomUUID() })).inventoryTransferCreate;
    assert.equal(invalid.userErrors[0].code, "INVALID_QUANTITY");
    const oversized = { ...input(), lineItems: Array.from({ length: 251 }, () => line(small, 1)) };
    assert.equal((await post(create, { input: oversized, key: randomUUID() })).errors[0].extensions.code, "MAX_INPUT_SIZE_EXCEEDED");
    const id = (await draft(1)).id;
    const before = await level(w.shop.locationId);
    const app = await appToken("Queue", ["write_inventory_transfers"]);
    await w.t.pool.query("update base.cm__gov_policy set rules = $2 where org_id = $1",
      [w.shop.orgId, { "cm.inventory.transfer_cancel": { level: 1 } }]);
    const pending = (await gql(cancel, { id }, app)).inventoryTransferCancel;
    assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL");
    assert.equal(pending.inventoryTransfer, null);
    const current = await gql("query($id:ID!){ inventoryTransfer(id:$id){status} }", { id });
    assert.equal(current.inventoryTransfer.status, "DRAFT");
    assert.deepEqual(await level(w.shop.locationId), before);
  });
});
