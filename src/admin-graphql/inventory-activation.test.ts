import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { seedShop, setTestOnHand } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { fulfillmentServices, locations } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid, derivedLegacyId, inventoryLevelGid } from "./gids.ts";

const small = adminGid("InventoryItem", 11);
const large = adminGid("InventoryItem", 12);
const location = (id: string) => adminGid("Location", id);
const change = (id: string, activate = true) => ({ locationId: location(id), activate });
const toggle = `mutation($item:ID!, $updates:[InventoryBulkToggleActivationInput!]!){
  result:inventoryBulkToggleActivation(inventoryItemId:$item,inventoryItemUpdates:$updates){
    inventoryItem { id }
    inventoryLevels { id isActive canDeactivate quantities(names:["available","on_hand"]) { quantity } }
    userErrors { field message code }
  }
}`;
const deactivate = `mutation($id:ID!){ result:inventoryDeactivate(inventoryLevelId:$id){userErrors{field message}} }`;
const view = `query($id:ID!){ result:inventoryLevel(id:$id){id canDeactivate quantities(names:["on_hand"]){quantity}} }`;

describe("inventory activation through Admin GraphQL", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("inv_toggle", { stockA: 0 }); });
  after(async () => { await w.done(); });

  async function site(active = true) {
    const id = randomUUID();
    await w.db.insert(locations).values({ orgId: w.shop.orgId, id, name: id, active });
    return id;
  }

  async function appToken(scope: string) {
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    return withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title: scope, kind: "custom", scopes: [scope] }, "test");
      const installed = await installApp(tx, orgId, app.id, [scope], { display: "Installer", keyId: owner.id }, { merge: false });
      return installed.token!.token;
    });
  }

  async function post(query: string, variables: Json, key: string = randomUUID(), token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as Json;
    return { errors: body.errors, result: body.data?.result, request: response.headers.get("x-governance-request") };
  }

  async function run(query: string, variables: Json, key?: string, token?: string) {
    const output = await post(query, variables, key, token);
    assert.equal(output.errors, undefined, JSON.stringify(output.errors));
    return output.result;
  }

  test("a level ID includes both the item and the stocking location", async () => {
    const id = inventoryLevelGid(w.shop.locationId, 11);
    const levels = await run(`query($id:ID!, $query:String!) {
      result: location(id:$id) { inventoryLevels(first:10,query:$query) { nodes { id } } }
    }`, { id: location(w.shop.locationId), query: 'id:"' + id + '"' });
    assert.deepEqual(levels.inventoryLevels.nodes, [{ id }]);
  });

  test("toggles atomically, returns activated levels in request order and never resets existing stock", async () => {
    const a = await site(), b = await site();
    const args = { item: large, updates: [change(a), change(w.shop.locationId)] };
    const before = (await w.events("inventory_levels/update")).length;
    const key = randomUUID();
    const first = await run(toggle, args, key);
    assert.deepEqual(first.userErrors, []);
    assert.equal(first.inventoryItem.id, large);
    const id = inventoryLevelGid(a, 12);
    assert.deepEqual(first.inventoryLevels, [
      { id, canDeactivate: true, isActive: true, quantities: [{ quantity: 0 }, { quantity: 0 }] },
      { id: inventoryLevelGid(w.shop.locationId, 12), canDeactivate: false, isActive: true, quantities: [{ quantity: 1000 }, { quantity: 1000 }] },
    ]);
    const info = `query($id:ID!){result:inventoryLevel(id:$id){ createdAt updatedAt canDeactivate deactivationAlert }}`;
    const initial = await run(info, { id });
    assert.equal(initial.deactivationAlert, null);
    assert.equal(initial.canDeactivate, true);
    assert.deepEqual(await run(info, { id }), initial);
    const stocked = await run(info, { id: inventoryLevelGid(w.shop.locationId, 12) });
    assert.match(stocked.deactivationAlert, /stock/);
    assert.equal(stocked.canDeactivate, false);
    assert.deepEqual(await run(toggle, args, key), first);
    assert.deepEqual(await run(toggle, args), first);
    assert.equal((await w.events("inventory_levels/update")).length, before + 1);
    const next = { item: large, updates: [change(a, false), change(b)] };
    assert.ok((await run(toggle, next, key)).userErrors.length);
    const mixed = await run(toggle, next);
    assert.deepEqual(mixed.userErrors, []);
    assert.deepEqual(mixed.inventoryLevels.map((row: Json) => row.id), [inventoryLevelGid(b, 12)]);
    assert.equal(await run(view, { id }), null);
    const remove = { id: inventoryLevelGid(b, 12) };
    const retry = randomUUID();
    assert.deepEqual((await run(deactivate, remove, retry)).userErrors, []);
    assert.equal(await run(view, remove), null);
    assert.deepEqual((await run(deactivate, remove, retry)).userErrors, []);
    assert.deepEqual((await run(deactivate, remove)).userErrors[0].field, ["inventoryLevelId"]);
    assert.equal((await w.events("inventory_levels/update")).length, before + 2);
  });

  test("keeps a final active location even during simultaneous removals", async () => {
    const id = w.shop.locationId;
    const second = await site();
    const only = { item: small, updates: [change(id, false)] };
    assert.equal((await run(toggle, only)).userErrors[0].code, "CANNOT_DEACTIVATE_FROM_ONLY_LOCATION");
    assert.equal((await run(view, { id: inventoryLevelGid(id, 11) })).canDeactivate, false);
    assert.deepEqual((await run(toggle, { item: small, updates: [change(second)] })).userErrors, []);
    const results = await Promise.all([id, second].map(siteId => run(deactivate, { id: inventoryLevelGid(siteId, 11) })));
    assert.equal(results.filter(r => !r.userErrors.length).length, 1);
    const remaining = await Promise.all([id, second].map(siteId => run(view, { id: inventoryLevelGid(siteId, 11) })));
    assert.equal(remaining.filter(Boolean).length, 1);
    assert.equal(remaining.find(Boolean).canDeactivate, false);
  });

  test("rejects nonzero, historical and duplicate levels without applying valid siblings", async () => {
    const target = await site(), another = await site();
    const invalid = await site(false);
    const tryBatch = (updates: Json[]) => run(toggle, { item: large, updates: [change(target), ...updates] });
    const stock = await tryBatch([change(w.shop.locationId, false)]);
    assert.equal(stock.userErrors[0].code, "FAILED_TO_UNSTOCK_FROM_LOCATION");
    assert.equal((await tryBatch([change(invalid)])).userErrors[0].code, "LOCATION_NOT_FOUND");
    assert.ok((await tryBatch([{ locationId: location(derivedLegacyId(target)), activate: false }])).userErrors.length);
    await run(toggle, { item: large, updates: [change(another)] });
    for (const quantity of [1, 0]) await setTestOnHand(w.db, w.shop.orgId, w.shop.B.id, another, quantity);
    const level = { id: inventoryLevelGid(another, 12) };
    assert.equal((await run(view, level)).canDeactivate, false);
    assert.match((await tryBatch([change(another, false)])).userErrors[0].message, /history/);
    assert.equal(await run(view, { id: inventoryLevelGid(target, 12) }), null);
    assert.equal((await run(view, level)).quantities[0].quantity, 0);
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });

  test("refuses invalid batch sizes, malformed level IDs and service-managed stock", async () => {
    const managed = await site();
    await w.db.insert(fulfillmentServices).values({
      orgId: w.shop.orgId, id: randomUUID(), legacyId: 1n, locationId: managed,
      name: "Test warehouse", handle: "test-warehouse", inventoryManagement: true,
    });
    const updates = [change(managed)];
    const invalid = await run(toggle, { item: large, updates });
    assert.equal(invalid.userErrors[0].code, "INVENTORY_MANAGED_BY_3RD_PARTY");
    assert.equal(await run(view, { id: inventoryLevelGid(managed, 12) }), null);
    for (const size of [0, 251]) {
      const result = await run(toggle, { item: large, updates: Array(size).fill(change(managed)) });
      assert.deepEqual(result.userErrors[0].field, ["inventoryItemUpdates"]);
    }
    assert.deepEqual((await run(deactivate, { id: large })).userErrors[0].field, ["inventoryLevelId"]);
  });

  test("protects locations on draft transfers and purchase orders before incoming stock posts", async () => {
    const transfer = await site(), purchase = await site();
    assert.deepEqual((await run(toggle, { item: large, updates: [change(transfer), change(purchase)] })).userErrors, []);
    const line = { inventoryItemId: w.shop.B.id, quantity: 2 };
    await w.ok("POST", "/inventory/transfers", {
      originLocationId: w.shop.locationId, destinationLocationId: transfer, lineItems: [line],
    }, 201);
    await w.ok("POST", "/purchase-orders", {
      supplier: { name: "Supplier" }, destinationLocationId: purchase, currencyCode: "CAD",
      lineItems: [{ ...line, unitCost: { amount: "3.00" } }],
    }, 201);
    for (const id of [transfer, purchase]) {
      const level = { id: inventoryLevelGid(id, 12) };
      assert.equal((await run(view, level)).canDeactivate, false);
      assert.match((await run(deactivate, level)).userErrors[0].message, /open transfer or purchase order/);
      assert.equal((await run(view, level)).quantities[0].quantity, 0);
    }
  });

  test("scopes both mutations and refuses stale approval even for a recreated level with the same version", async () => {
    const target = await site();
    const source = { item: large, updates: [change(target)] };
    const level = { id: inventoryLevelGid(target, 12) };
    const otherShop = await seedShop(w.db);
    const other = (await createKey(w.db, { orgId: otherShop.orgId, kind: "person", role: "owner", display: "Other" })).key;
    const reader = await appToken("read_inventory");
    for (const [query, args] of [[toggle, source], [deactivate, level]] as const) {
      assert.equal((await post(query, args, undefined, reader)).errors[0].extensions.code, "ACCESS_DENIED");
      assert.ok((await run(query, args, undefined, other)).userErrors.length);
    }
    assert.deepEqual((await run(toggle, source)).userErrors, []);
    const writer = await appToken("write_inventory");
    const pending = await post(toggle, { item: large, updates: [change(target, false)] }, undefined, writer);
    assert.equal(pending.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.ok(pending.request);
    assert.deepEqual((await run(deactivate, level)).userErrors, []);
    assert.deepEqual((await run(toggle, source)).userErrors, []);
    await w.ok("POST", `/approvals/${pending.request}/approve`, {});
    const saved = await w.t.pool.query("select status from base.cm__gov_requests where org_id=$1 and id=$2", [w.shop.orgId, pending.request]);
    assert.equal(saved.rows[0].status, "failed");
    assert.equal((await run(view, level)).id, level.id);
  });
});
