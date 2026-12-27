import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { metafieldDefinitions, taxonomyCategories } from "../db/schema.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "./test-support.ts";

const path = "/metafield-definitions";
const category = (id: string) => gid("TaxonomyCategory", id);
const definition = { namespace: "details", key: "laces", name: "Laces", type: "single_line_text_field", ownerType: "PRODUCT" };

describe("Product category constraints through the merchant API", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("definitioncategories");
    const other = await seedShop(s.db);
    await s.db.insert(taxonomyCategories).values([
      { orgId: s.orgId, id: "local-boots", name: "Boots" },
      { orgId: s.orgId, id: "local-shoes", name: "Shoes" },
      { orgId: s.orgId, id: "local-laces", name: "Shoelaces" },
      { orgId: s.orgId, id: "retired", name: "Retired", isArchived: true },
      { orgId: other.orgId, id: "other-sandals", name: "Sandals" },
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("create, edit and clear preserve stored values, version checks, stable order and once-only events", async () => {
    const created = await s.ok("POST", path, {
      ...definition, constraints: { key: "category", values: ["gid://archway/TaxonomyCategory/local-shoes", category("local-boots")] },
    }, 201);
    const url = path + "/" + created.id;
    const read = () => s.ok("GET", url);
    assert.deepEqual((await read()).categoryIds, ["local-shoes", "local-boots"]);
    const { id: ownerId } = await s.one("select id from base.cm__products where org_id=$1 limit 1", [s.orgId]);
    await s.ok("PUT", "/metafields", { metafields: [{
      ownerId, ownerType: "PRODUCT", namespace: "details", key: "laces", value: "linen",
    }] });
    const values = [{ create: category("local-laces") }, { delete: category("local-shoes") }];
    const edit = { expectedVersion: created.version, constraintsUpdates: { values } };
    const token = randomUUID();
    const send = () => s.app.request("/admin/v1/orgs/" + s.orgId + url, {
      method: "PATCH", headers: { authorization: "Bearer " + ADMIN_TOKEN, "content-type": "application/json", "idempotency-key": token },
      body: JSON.stringify(edit),
    });
    const first = await send();
    assert.equal(first.status, 200);
    const once = await first.json();
    assert.deepEqual(await (await send()).json(), once);
    assert.equal((await s.admin("PATCH", url, edit)).status, 409);
    const changed = await read();
    assert.deepEqual(changed.categoryIds, ["local-boots", "local-laces"]);
    assert.equal(changed.version, created.version + 1);
    assert.equal((await s.topics()).filter(t => t === "metafield_definitions/update").length, 1);
    const renamed = await s.ok("PATCH", url, { expectedVersion: changed.version, name: "Lace material" });
    assert.deepEqual((await read()).categoryIds, changed.categoryIds);
    await s.ok("PATCH", url, { expectedVersion: renamed.version, constraintsUpdates: { key: null, values: null } });
    assert.deepEqual((await read()).categoryIds, []);
    const value = await s.one("select value from base.cm__metafields where org_id=$1 and owner_id=$2 and namespace='details' and key='laces'", [s.orgId, ownerId]);
    assert.equal(value.value, "linen");
  });

  test("unsupported owners, invalid IDs, duplicates and another shop's categories return nested user errors", async () => {
    const invalid: [string, unknown, string[]][] = [
      ["PRODUCT", { key: "other", values: [category("local-boots")] }, ["key"]],
      ["SHOP", { key: "category", values: [category("local-boots")] }, ["key"]],
      ["PRODUCT", { key: "category", values: [] }, ["values"]],
      ["PRODUCT", { key: "category", values: Array(251).fill(category("local-boots")) }, ["values"]],
      ["PRODUCT", { key: "category", values: ["local-boots"] }, ["values", "0"]],
      ["PRODUCT", { key: "category", values: ["gid://shopify/Product/42"] }, ["values", "0"]],
      ["PRODUCT", { key: "category", values: [category("retired")] }, ["values", "0"]],
      ["PRODUCT", { key: "category", values: [category("other-sandals")] }, ["values", "0"]],
      ["PRODUCT", { key: "category", values: [category("local-boots"), "gid://archway/TaxonomyCategory/local-boots"] }, ["values", "1"]],
    ];
    for (const [ownerType, constraints, at] of invalid) {
      const result = await s.admin("POST", path, { ...definition, key: "bad_field", ownerType, constraints });
      assert.equal(result.status, 400, JSON.stringify(result.json));
      assert.equal(result.json.userErrors[0].code, "INVALID_CONSTRAINTS");
      assert.deepEqual(result.json.userErrors[0].field, ["definition", "constraints", ...at]);
    }
    assert.equal((await s.one("select count(*)::int n from base.cm__metafield_definitions where org_id=$1 and key='bad_field'", [s.orgId])).n, 0);
  });

  test("merchants cannot constrain an app's namespace", async () => {
    const boot = category("local-boots");
    const constraints = { key: "category", values: [boot] };
    const constraintsUpdates = { key: "category", values: [{ create: boot }] };
    const reserved = { ...definition, namespace: "app--314" };
    assert.equal((await s.admin("POST", path, { ...reserved, constraints })).status, 403);
    const [owned] = await s.db.insert(metafieldDefinitions).values({
      ...reserved, ownerType: "PRODUCT", id: randomUUID(), orgId: s.orgId, legacyId: 314n,
    }).returning();
    const edit = await s.admin("PATCH", path + "/" + owned.id, { expectedVersion: owned.version, constraintsUpdates });
    assert.equal(edit.status, 403);
    assert.equal((await s.admin("POST", path, reserved)).status, 403);
    const target = path + "/" + owned.id;
    const body = { expectedVersion: owned.version };
    assert.equal((await s.admin("PATCH", target, { ...body, name: "Rename" })).status, 403);
    assert.equal((await s.admin("POST", target + "/pin", body)).status, 403);
    assert.equal((await s.admin("POST", target + "/unpin", body)).status, 403);
    assert.equal((await s.admin("DELETE", target, body)).status, 403);
    assert.equal((await s.ok("GET", target)).version, owned.version);
  });

  test("rejects the wrong constraint input for each operation", async () => {
    const boot = category("local-boots");
    const constraints = { key: "category", values: [boot] };
    const constraintsUpdates = { key: "category", values: [{ create: boot }] };
    const item = { ...definition, key: "category_shape" };
    const badCreate = await s.admin("POST", path, { ...item, constraintsUpdates });
    assert.equal(badCreate.status, 400);
    assert.deepEqual(badCreate.json.userErrors[0].field, ["definition", "constraintsUpdates"]);
    const made = await s.ok("POST", path, item, 201);
    const badUpdate = await s.admin("PATCH", path + "/" + made.id, { expectedVersion: made.version, constraints });
    assert.equal(badUpdate.status, 400);
    assert.deepEqual(badUpdate.json.userErrors[0].field, ["definition", "constraints"]);
  });

  test("first constraint needs a key, edits are atomic and only an authorized staff member may change settings", async () => {
    const created = await s.ok("POST", path, { ...definition, key: "colour" }, 201);
    const url = path + "/" + created.id;
    const boot = category("local-boots");
    const add = { values: [{ create: boot }] };
    const first = { expectedVersion: created.version, constraintsUpdates: { key: "category", ...add } };
    const reader = await createKey(s.db, { kind: "person", orgId: s.orgId, role: "staff", display: "Reader", access: { permissionMode: "scoped", scopes: ["read_settings"] } });
    assert.equal((await s.admin("PATCH", url, first, reader.key)).status, 403);
    const missing = await s.admin("PATCH", url, { expectedVersion: created.version, constraintsUpdates: add });
    assert.equal(missing.status, 400);
    assert.deepEqual(missing.json.userErrors[0].field, ["definition", "constraintsUpdates", "key"]);
    const row = await s.ok("PATCH", url, first);
    const invalid: [unknown, string[]][] = [
      [{ key: null, ...add }, ["values"]],
      [{ values: [{ create: boot, delete: boot }] }, ["values", "0"]],
      [{ values: [{ create: boot }] }, ["values", "0", "create"]],
      [{ values: [{ delete: category("local-shoes") }] }, ["values", "0", "delete"]],
      [{ values: [{ delete: boot }, { create: category("other-sandals") }] }, ["values", "1", "create"]],
    ];
    for (const [constraintsUpdates, at] of invalid) {
      const result = await s.admin("PATCH", url, { expectedVersion: row.version, name: "Uncommitted", constraintsUpdates });
      assert.equal(result.status, 400, JSON.stringify(result.json));
      assert.equal(result.json.userErrors[0].code, "INVALID_CONSTRAINTS");
      assert.deepEqual(result.json.userErrors[0].field, ["definition", "constraintsUpdates", ...at]);
    }
    const unchanged = await s.ok("GET", url);
    assert.deepEqual(unchanged.categoryIds, ["local-boots"]);
    assert.equal(unchanged.name, definition.name);
    assert.equal(unchanged.version, row.version);
    await s.ok("PATCH", url, { expectedVersion: row.version, constraintsUpdates: { values: [{ delete: boot }] } });
    assert.deepEqual((await s.ok("GET", url)).categoryIds, []);
  });
});
