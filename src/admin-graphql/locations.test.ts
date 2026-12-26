import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type Json, type World } from "../subscriptions/test-support.ts";
import { parseAdminGid } from "./gids.ts";

const fields = "id name isActive isFulfillmentService fulfillsOnlineOrders address { countryCode city zip }";
const result = `location { ${fields} } userErrors { code field message }`;
const add = `mutation($input: LocationAddInput!) { locationAdd(input: $input) { ${result} } }`;
const edit = `mutation($id: ID!, $input: LocationEditInput!) { locationEdit(id: $id, input: $input) { ${result} } }`;
const read = `query($identifier: LocationIdentifierInput!) { locationByIdentifier(identifier: $identifier) { ${fields} } }`;
const deactivate = `mutation($id: ID!, $to: ID, $key: String!) {
  locationDeactivate(locationId: $id, destinationLocationId: $to) @idempotent(key: $key) {
    location { id isActive } locationDeactivateUserErrors { field code message }
  }
}`;
const activate = `mutation($id: ID!, $key: String!) {
  locationActivate(locationId: $id) @idempotent(key: $key) { location { id isActive } locationActivateUserErrors { field code } }
}`;

describe("Admin merchant locations", () => {
  let w: World;
  let restore: () => void;
  let writer: string;
  let reader: string;
  let outsider: string;

  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlloc", { adminBucketSize: 10000 });
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    writer = await install("Warehouse manager", ["write_locations"]);
    reader = await install("Warehouse viewer", ["read_locations"]);
    const other = await seedShop(w.t.db);
    outsider = (await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  async function post(query: string, variables: Json, token: string, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key && { "idempotency-key": key }) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  }
  async function gql(query: string, variables: Json, token = writer, key?: string) {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }
  async function create(name: string) {
    const { locationAdd } = await gql(add, { input: { name, address: { countryCode: "CA" } } });
    assert.deepEqual(locationAdd.userErrors, []);
    return locationAdd.location.id as string;
  }

  test("a scoped app creates once, edits an address in place, and cannot access a different shop", async () => {
    const args = { input: { name: "East Warehouse", address: { countryCode: "CA", city: "Ottawa" } } };
    assert.equal((await post(add, args, reader)).errors[0].extensions.code, "ACCESS_DENIED");
    const added = (await gql(add, args, writer, "loc-add")).locationAdd;
    assert.deepEqual(added.userErrors, []);
    assert.deepEqual((await gql(add, args, writer, "loc-add")).locationAdd, added);
    const { id } = added.location;
    assert.equal(added.location.fulfillsOnlineOrders, true);
    assert.equal(added.location.isFulfillmentService, false);
    const changes = { id, input: { name: "Capital", address: { zip: "K1A 0B1" }, fulfillsOnlineOrders: false } };
    const updated = (await gql(edit, changes)).locationEdit;
    assert.deepEqual(updated.userErrors, []);
    assert.deepEqual(updated.location.address, { countryCode: "CA", city: "Ottawa", zip: "K1A 0B1" });
    assert.equal(updated.location.fulfillsOnlineOrders, false);
    assert.equal((await gql(edit, changes, outsider)).locationEdit.userErrors[0].code, "NOT_FOUND");
    assert.equal((await gql(read, { identifier: { id } }, outsider)).locationByIdentifier, null);
    assert.deepEqual((await gql(read, { identifier: { id } }, reader)).locationByIdentifier, updated.location);
    const bad = (await gql(edit, { id, input: { name: " ", address: { city: "Toronto" } } })).locationEdit;
    assert.deepEqual(bad.userErrors[0].field, ["input", "name"]);
    assert.deepEqual((await gql(read, { identifier: { id } })).locationByIdentifier, updated.location);
  });

  test("unique custom IDs and inline metafields stay on the right owner, including on a refused edit", async () => {
    const definition = { ownerType: "LOCATION", namespace: "warehouse", key: "external_id", name: "External ID",
      type: "id", capabilities: { uniqueValues: { enabled: true } } };
    const created = await w.admin("/metafield-definitions", definition);
    assert.equal(created.status, 201, await created.text());
    const customId = { namespace: "warehouse", key: "external_id", value: "warehouse-west" };
    const made = (await gql(add, { input: { name: "West", address: { countryCode: "CA" }, metafields: [customId] } })).locationAdd;
    assert.deepEqual(made.userErrors, []);
    const { id } = made.location;
    assert.equal((await gql(read, { identifier: { customId } }, outsider)).locationByIdentifier, null);
    const found = (await gql(`query($identifier: LocationIdentifierInput!) {
      locationByIdentifier(identifier: $identifier) {
        id metafield(namespace: "warehouse", key: "external_id") { id value }
        metafields(first: 1, keys: ["warehouse.external_id"]) { nodes { id value } }
      }
    }`, { identifier: { customId } }, reader)).locationByIdentifier;
    assert.equal(found.id, id);
    assert.equal(found.metafield.value, customId.value);
    assert.deepEqual(found.metafields.nodes, [found.metafield]);
    const other = await create("Another warehouse");
    const field = { id: found.metafield.id, value: "west-2" };
    const wrongOwner = (await gql(edit, { id: other, input: { name: "Wrong", metafields: [field] } })).locationEdit;
    assert.equal(wrongOwner.userErrors[0].code, "INVALID");
    const duplicate = (await gql(edit, { id: other, input: { name: "Wrong", metafields: [customId] } })).locationEdit;
    assert.equal(duplicate.userErrors[0].code, "TAKEN");
    assert.equal((await gql(read, { identifier: { id: other } })).locationByIdentifier.name, "Another warehouse");
    const reserved = (await gql(edit, { id, input: { metafields: [{ ...customId, namespace: "app--123" }] } })).locationEdit;
    assert.equal(reserved.userErrors[0].code, "APP_NOT_AUTHORIZED");
    assert.deepEqual((await gql(edit, { id, input: { metafields: [field] } })).locationEdit.userErrors, []);
    assert.equal((await gql(read, { identifier: { customId } })).locationByIdentifier, null);
    const changed = { customId: { ...customId, value: field.value } };
    assert.equal((await gql(read, { identifier: changed })).locationByIdentifier.id, id);
    await w.t.pool.query(`update base.cm__metafield_definitions set app_id = (select id from base.cm__apps where org_id = $1 limit 1)
      where org_id = $1 and owner_type = 'LOCATION' and namespace = 'warehouse' and key = 'external_id'`, [w.shop.orgId]);
    assert.equal((await gql(read, { identifier: changed })).locationByIdentifier, null);
    const privateFields = (await gql(`query($id: ID!) {
      location(id: $id) {
        metafield(namespace: "warehouse", key: "external_id") { value }
        metafields(first: 5) { nodes { value } }
      }
    }`, { id }, reader)).location;
    assert.deepEqual(privateFields, { metafield: null, metafields: { nodes: [] } });
    const owned = (await gql(edit, { id, input: { metafields: [customId] } })).locationEdit;
    assert.equal(owned.userErrors[0].code, "APP_NOT_AUTHORIZED");
  });

  test("physical stock includes all unavailable states and discovery tracks their use", async () => {
    const id = await create("Inspection");
    const locationId = parseAdminGid(id)!.id;
    for (const [name, delta] of [["on_hand", 7], ["damaged", 2], ["quality_control", 3], ["safety_stock", 4], ["other_unavailable", 1], ["incoming", 8]]) {
      const received = await w.admin("/inventory/adjustments", { reason: "received", name,
        changes: [{ locationId, inventoryItemId: w.shop.B.id, delta }] });
      assert.equal(received.status, 200, await received.text());
    }
    const query = `query($id: ID!) {
      inventoryProperties { quantityNames { name belongsTo comprises isInUse } }
      location(id: $id) { inventoryLevels(first: 5) { nodes {
        quantities(names: ["available", "on_hand", "damaged", "quality_control", "safety_stock", "other_unavailable", "incoming"]) { name quantity }
      } } }
    }`;
    const result = await gql(query, { id }, ADMIN_TOKEN);
    const names: Json[] = result.inventoryProperties.quantityNames;
    const total = names.find((n) => n.name === "on_hand")!;
    assert.ok(total.comprises.includes("damaged"));
    assert.equal(total.comprises.includes("incoming"), false);
    assert.deepEqual(names.find((n) => n.name === "safety_stock"), {
      name: "safety_stock", isInUse: true, belongsTo: ["on_hand"], comprises: [],
    });
    const values = result.location.inventoryLevels.nodes[0].quantities;
    assert.deepEqual(Object.fromEntries(values.map((v: Json) => [v.name, v.quantity])), {
      available: 7, on_hand: 17, damaged: 2, quality_control: 3, safety_stock: 4, other_unavailable: 1, incoming: 8,
    });
    assert.equal((await post(query, { id }, reader)).errors[0].extensions.code, "ACCESS_DENIED");
  });

  test("deactivation relocates stock once, protects the default, and reactivation restores a listing", async () => {
    const id = await create("Origin");
    const to = await create("Receiving");
    const origin = parseAdminGid(id)!.id;
    const destination = parseAdminGid(to)!.id;
    const received = await w.admin("/inventory/adjustments", { reason: "received", name: "on_hand",
      changes: [{ locationId: origin, inventoryItemId: w.shop.B.id, delta: 7 }] });
    assert.equal(received.status, 200, await received.text());
    const failed = async (source: string, dest?: string) => {
      const response = (await gql(deactivate, { id: source, to: dest, key: randomUUID() }, ADMIN_TOKEN)).locationDeactivate;
      assert.equal(response.location, null);
      return response.locationDeactivateUserErrors[0].code;
    };
    assert.equal(await failed(gid("Location", w.shop.locationId)), "PERMANENTLY_BLOCKED_FROM_DEACTIVATION_ERROR");
    assert.equal(await failed(id), "HAS_ACTIVE_INVENTORY_ERROR");
    assert.equal(await failed(id, id), "DESTINATION_LOCATION_IS_THE_SAME_LOCATION");
    assert.equal(await failed(id, gid("Location", randomUUID())), "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE");
    const pending = await post(deactivate, { id, to, key: randomUUID() }, writer);
    assert.equal(pending.data.locationDeactivate.locationDeactivateUserErrors[0].code, "PENDING_APPROVAL");
    assert.equal(pending.extensions.governance[0].action, "cm.location.deactivate");
    assert.equal((await gql(read, { identifier: { id } })).locationByIdentifier.isActive, true);
    const args = { id, to, key: randomUUID() };
    const done = (await gql(deactivate, args, ADMIN_TOKEN)).locationDeactivate;
    assert.deepEqual(done, { location: { id, isActive: false }, locationDeactivateUserErrors: [] });
    assert.deepEqual((await gql(deactivate, args, ADMIN_TOKEN)).locationDeactivate, done);
    const conflict = (await gql(deactivate, { id: to, key: args.key }, ADMIN_TOKEN)).locationDeactivate;
    assert.equal(conflict.locationDeactivateUserErrors[0].code, "IDEMPOTENCY_KEY_PARAMETER_MISMATCH");
    const moved = await w.t.pool.query(`select location_id, on_hand_delta from base.cm__inventory_adjustments
      where org_id = $1 and variant_id = $2 and reason = 'movement_updated' order by on_hand_delta`, [w.shop.orgId, w.shop.B.id]);
    assert.deepEqual(moved.rows, [{ location_id: origin, on_hand_delta: -7 }, { location_id: destination, on_hand_delta: 7 }]);
    assert.equal((await gql(read, { identifier: { id } })).locationByIdentifier.isActive, false);
    const missing = await post("mutation($id: ID!) { locationActivate(locationId: $id) { location { id } } }", { id }, writer);
    assert.equal(missing.errors[0].extensions.code, "BAD_USER_INPUT");
    assert.deepEqual((await gql(activate, { id, key: randomUUID() })).locationActivate,
      { location: { id, isActive: true }, locationActivateUserErrors: [] });
    assert.equal((await gql(read, { identifier: { id } })).locationByIdentifier.isActive, true);
  });

  test("fulfillment-service locations cannot be changed through merchant actions or receive relocated stock", async () => {
    const service = (await gql(`mutation {
      fulfillmentServiceCreate(name: "Managed service") { fulfillmentService { location { id isFulfillmentService } } userErrors { message } }
    }`, {}, ADMIN_TOKEN)).fulfillmentServiceCreate;
    assert.deepEqual(service.userErrors, []);
    const { id, isFulfillmentService } = service.fulfillmentService.location;
    assert.equal(isFulfillmentService, true);
    const refused = (await gql(edit, { id, input: { fulfillsOnlineOrders: false } })).locationEdit;
    assert.equal(refused.userErrors[0].code, "CANNOT_MODIFY_ONLINE_ORDER_FULFILLMENT_FOR_FS_LOCATION");
    const close = (await gql(deactivate, { id, key: randomUUID() })).locationDeactivate;
    assert.equal(close.locationDeactivateUserErrors[0].code, "PERMANENTLY_BLOCKED_FROM_DEACTIVATION_ERROR");
    const into = (await gql(deactivate, { id: await create("Merchant"), to: id, key: randomUUID() })).locationDeactivate;
    assert.equal(into.locationDeactivateUserErrors[0].code, "DESTINATION_LOCATION_NOT_SHOPIFY_MANAGED");
    assert.equal((await gql(read, { identifier: { id } })).locationByIdentifier.isActive, true);
  });
});
