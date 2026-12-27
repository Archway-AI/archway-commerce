import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { metafieldDefinitions } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { standardTemplate, STANDARD_METAFIELD_TEMPLATES } from "./standard-metafields.ts";
import { ADMIN_TOKEN, mockShop } from "./test-support.ts";
import { checkValidationInput, validationProblem } from "./validations.ts";

test("the definition editor discovers only matching templates and activation state for its shop and owner", async t => {
  const s = await mockShop("std-list");
  t.after(() => s.dropAll());
  const endpoint = "/standard-metafield-definition-templates";
  const products = endpoint + "?ownerType=PRODUCT";
  const variants = endpoint + "?ownerType=PRODUCTVARIANT";
  const reader = await createKey(s.db, { kind: "person", orgId: s.orgId, role: "staff", display: "Reader", access: { permissionMode: "scoped", scopes: ["read_settings"] } });
  const agent = await createKey(s.db, { kind: "agent", orgId: s.orgId, display: "Assistant", onBehalfOf: reader.id });
  const writer = await createKey(s.db, { kind: "person", orgId: s.orgId, role: "staff", display: "Writer", access: { permissionMode: "scoped", scopes: ["write_content"] } });
  assert.equal((await s.admin("GET", products, undefined, writer.key)).status, 403);
  assert.equal((await s.admin("GET", endpoint)).status, 400);
  assert.equal((await s.admin("GET", endpoint + "?ownerType=INVALID")).status, 400);
  assert.deepEqual((await s.ok("GET", endpoint + "?ownerType=PAGE")).templates, []);
  const before = (await s.ok("GET", products)).templates;
  assert.equal(before.length, 15);
  assert.deepEqual(before[0], { ...standardTemplate("1"), activated: false, existingDefinitionId: null });
  const body = { ownerType: "PRODUCT", standardTemplateId: "1" };
  const { id } = await s.ok("POST", "/metafield-definitions", body, 201);
  for (const key of [reader.key, agent.key]) {
    const response = await s.admin("GET", products, undefined, key);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.templates[0], { ...before[0], activated: true, existingDefinitionId: id });
  }
  const { orgId } = await seedShop(s.db);
  const other = await createKey(s.db, { kind: "person", orgId, role: "owner", display: "Another merchant" });
  const independent = await s.app.request("/admin/v1/orgs/" + orgId + products, { headers: { authorization: "Bearer " + other.key } });
  assert.deepEqual(await independent.json(), { templates: before });
  const customId = randomUUID();
  await s.db.insert(metafieldDefinitions).values({
    orgId: s.orgId, id: customId, legacyId: 87654n, ownerType: "PRODUCTVARIANT",
    namespace: "descriptors", key: "subtitle", name: "Prior definition", type: "single_line_text_field",
  });
  const list = (await s.ok("GET", variants)).templates;
  assert.equal(list.length, 11);
  assert.deepEqual(list[0], { ...before[0], activated: false, existingDefinitionId: customId });
});

test("staff can activate only for owners they manage and retries keep the original deletion choice", async t => {
  const s = await mockShop("std-retry");
  t.after(() => s.dropAll());
  const path = "/metafield-definitions";
  const body = { ownerType: "PRODUCT", standardTemplateId: "1" };
  const staff = async (scope: "write_products" | "write_customers" | "write_settings") => (await createKey(s.db, {
    kind: "person", orgId: s.orgId, role: "staff", display: scope, access: { permissionMode: "scoped", scopes: ["read_settings", scope] },
  })).key;
  const settings = await staff("write_settings");
  const products = await staff("write_products");
  assert.equal((await s.admin("POST", path, body, settings)).status, 403);
  const result = await s.admin("POST", path, body, products);
  assert.equal(result.status, 201);
  const customer = { ownerType: "CUSTOMER", standardTemplateId: "19" };
  assert.equal((await s.admin("POST", path, customer, products)).status, 403);
  assert.equal((await s.admin("POST", path, customer, await staff("write_customers"))).status, 201);
  const url = "/admin/v1/orgs/" + s.orgId + path + "/" + result.json.id + "?expectedVersion=" + result.json.version;
  const remove = (suffix = "") => s.app.request(url + suffix, {
    method: "DELETE", headers: { authorization: "Bearer " + ADMIN_TOKEN, "idempotency-key": "delete-subtitle" },
  });
  const first = await remove();
  assert.equal(first.status, 200);
  const repeat = await remove();
  assert.equal(repeat.status, 200);
  assert.equal(repeat.headers.get("x-governance-request"), first.headers.get("x-governance-request"));
  assert.equal((await remove("&deleteValues=true")).status, 409);
});

test("published template constraints run in the same validator used for merchant writes", () => {
  for (const t of STANDARD_METAFIELD_TEMPLATES) checkValidationInput(t.type, t.validations);
  for (const [id, good, bad] of [
    ["1", "x".repeat(70), "x".repeat(71)],
    ["3", "0-123-45678-9", "12345678901"],
    ["3", "978-1-123-45678-9", "0--123456789"],
    ["4", "123456789012", "123456789123"],
    ["4", "012345678901", "0123456789"],
    ["5", "1234567890123", "123456789012a"],
    ["15", "only manual", "manual"],
    ["22", "Letters234", "Letters!"],
  ]) {
    const { type, validations } = standardTemplate(id)!;
    assert.equal(validationProblem(type, validations, good), null, good);
    assert.ok(validationProblem(type, validations, bad), bad);
  }
});
