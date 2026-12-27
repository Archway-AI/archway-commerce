import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { apps, metafieldDefinitions, metafields } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { STANDARD_METAFIELD_TEMPLATES } from "./standard-metafields.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "./test-support.ts";

const path = "/metafield-definitions";
const subtitle = { ownerType: "PRODUCT", standardTemplateId: "1" };
const field = { ownerType: "PRODUCT", namespace: "descriptors", key: "subtitle", type: "single_line_text_field" } as const;

describe("Standard definitions through the merchant API", () => {
  let s: MockShop;
  let product: { id: string; handle: string };
  before(async () => {
    s = await mockShop("standarddefinitions");
    product = await s.one("select id, handle from base.cm__products where org_id=$1 and combined_listing_parent_id is null order by legacy_id limit 1", [s.orgId]);
  });
  after(async () => { await s.dropAll(); });

  test("all general-purpose templates activate privately for every supported owner in a separate shop", async () => {
    const { orgId } = await seedShop(s.db);
    const owner = await createKey(s.db, { kind: "person", role: "owner", orgId, display: "Second shop" });
    const headers = { authorization: "Bearer " + owner.key, "content-type": "application/json" };
    const url = "/admin/v1/orgs/" + orgId + path;
    assert.equal(STANDARD_METAFIELD_TEMPLATES.length, 17);
    for (const template of STANDARD_METAFIELD_TEMPLATES) {
      for (const ownerType of template.ownerTypes) {
        const body = JSON.stringify({ ownerType, standardTemplateId: template.id });
        const response = await s.app.request(url, { method: "POST", headers, body });
        assert.equal(response.status, 201, body);
        const { id } = await response.json() as { id: string };
        const row = await (await s.app.request(url + "/" + id, { headers })).json() as Record<string, unknown>;
        assert.equal(row.standardTemplateId, template.id);
        assert.equal(row.ownerType, ownerType);
        for (const key of ["name", "description", "namespace", "key", "type", "validations"] as const) {
          assert.deepEqual(row[key], template[key]);
        }
        assert.deepEqual(row.categoryIds, []);
        assert.equal(row.appId, null);
        assert.equal(row.pinnedPosition, null);
        assert.equal(row.storefrontAccess, false);
        assert.equal(row.customerAccountAccess, "NONE");
        assert.equal((await s.admin("GET", path + "/" + id)).status, 404);
      }
    }
  });

  test("the route rejects impersonation, owner mismatches and unsupported access and capabilities", async () => {
    const invalid: [object, string][] = [
      [{ standardTemplateId: "999" }, "TEMPLATE_NOT_FOUND"],
      [{ ownerType: "COLLECTION" }, "INVALID"],
      [{ access: { admin: "MERCHANT_READ_WRITE" } }, "ADMIN_ACCESS_INPUT_NOT_ALLOWED"],
      [{ access: { customerAccount: "READ_WRITE" } }, "INVALID_INPUT_COMBINATION"],
      [{ access: { secret: true } }, "INVALID_INPUT_COMBINATION"],
      [{ capabilities: { adminFilterable: { enabled: true } } }, "INVALID_CAPABILITY"],
      [{ capabilities: { uniqueValues: {} } }, "INVALID_CAPABILITY"],
      [{ capabilities: { uniqueValues: { enabled: true, other: true } } }, "INVALID_CAPABILITY"],
      [{ capabilities: { cartToOrderCopyable: { enabled: true } } }, "INVALID_CAPABILITY"],
    ];
    for (const key of ["type", "name", "description", "namespace", "key", "appId", "validations", "constraints", "constraintsUpdates", "storefrontAccess"]) {
      invalid.push([{ [key]: "override" }, "INVALID_INPUT_COMBINATION"]);
    }
    const before = await s.topics();
    for (const [input, code] of invalid) {
      const result = await s.admin("POST", path, { ...subtitle, ...input });
      assert.equal(result.status, 400, JSON.stringify(input));
      assert.equal(result.json.userErrors[0].code, code);
    }
    const reader = await createKey(s.db, { kind: "person", orgId: s.orgId, role: "staff", display: "Reader", access: { permissionMode: "scoped", scopes: ["read_settings"] } });
    assert.equal((await s.admin("POST", path, subtitle, reader.key)).status, 403);
    assert.deepEqual(await s.topics(), before);
  });

  test("activation, retries, edits and deletion preserve the value until the merchant explicitly removes it", async () => {
    const set = (value: string) => s.admin("PUT", "/metafields", { metafields: [{ ...field, ownerId: product.id, value }] });
    const rows = () => s.t_pool_rows("select id, type, value, version from base.cm__metafields where org_id=$1 and owner_id=$2 and namespace='descriptors' and key='subtitle'", [s.orgId, product.id]);
    const visible = async () => {
      const result = await s.gql('query ($handle: String!) { product(handle: $handle) { metafield(namespace:"descriptors",key:"subtitle"){value} } }', { handle: product.handle });
      assert.equal(result.errors, undefined);
      return result.data.product.metafield;
    };
    assert.equal((await set("Soft wool")).status, 200);
    const original = await rows();
    const before = (await s.topics()).length;
    const token = randomUUID();
    const send = () => s.app.request("/admin/v1/orgs/" + s.orgId + path, {
      method: "POST", headers: { authorization: "Bearer " + ADMIN_TOKEN, "content-type": "application/json", "idempotency-key": token },
      body: JSON.stringify({ ...subtitle, access: { admin: null }, pin: true, capabilities: { uniqueValues: { enabled: true } } }),
    });
    const first = await send();
    assert.equal(first.status, 201);
    const made = await first.json() as { id: string; version: number };
    assert.deepEqual(await (await send()).json(), made);
    assert.equal((await s.admin("POST", path, subtitle)).json.userErrors[0].code, "TAKEN");
    const url = path + "/" + made.id;
    const read = () => s.ok("GET", url);
    const row = await read();
    assert.equal(row.pinnedPosition, 1);
    assert.equal(row.uniqueValues, true);
    assert.deepEqual(row.validations, [{ name: "max", value: "70" }]);
    assert.equal(await visible(), null);
    assert.equal((await set("x".repeat(71))).json.userErrors[0].code, "INVALID_VALUE");
    const edit = (body: object) => s.admin("PATCH", url, { expectedVersion: made.version, ...body });
    for (const change of [
      { name: "New" }, { description: null }, { type: "number_integer" }, { key: "other" }, { namespace: "other" },
      { validations: [] }, { constraintsUpdates: { key: null } }, { standardTemplateId: "2" }, { standardTemplateId: null },
    ]) {
      assert.equal((await edit(change)).status, 400, JSON.stringify(change));
    }
    assert.deepEqual(await read(), row);
    const saved = await edit({ ...field, name: row.name, description: row.description, validations: row.validations, access: { storefront: "PUBLIC_READ" }, pin: false });
    assert.equal(saved.status, 200);
    assert.equal((await read()).pinnedPosition, null);
    assert.equal((await edit({ pin: true })).status, 409);
    assert.deepEqual(await visible(), { value: "Soft wool" });
    await s.ok("DELETE", url, { expectedVersion: saved.json.version });
    assert.deepEqual(await rows(), original);
    assert.equal(await visible(), null);
    assert.deepEqual((await s.topics()).slice(before), ["metafield_definitions/create", "metafield_definitions/update", "metafield_definitions/delete"]);
    const again = await s.ok("POST", path, subtitle, 201);
    assert.notEqual(again.id, made.id);
    await s.ok("DELETE", path + "/" + again.id, { expectedVersion: again.version, deleteValues: true });
    assert.deepEqual(await rows(), []);
  });

  test("a different type, invalid content or a missing reference prevents activation without modifying the existing data", async () => {
    const cases = [
      { id: "7", namespace: "reviews", key: "rating_count", type: "single_line_text_field", value: "424242424242424242" },
      { id: "5", namespace: "facts", key: "ean", type: "single_line_text_field", value: "invalid-ean" },
      { id: "14", namespace: "shopify--discovery--product_recommendation", key: "related_products", type: "list.product_reference", value: '["gid://shopify/Product/999999999"]' },
    ];
    for (const [index, { id: standardTemplateId, ...item }] of cases.entries()) {
      const id = randomUUID();
      await s.db.insert(metafields).values({ ...item, orgId: s.orgId, ownerType: "PRODUCT", ownerId: product.id, id, legacyId: BigInt(901000 + index) });
      const before = await s.topics();
      const result = await s.admin("POST", path, { ownerType: "PRODUCT", standardTemplateId });
      assert.equal(result.status, 409);
      assert.equal(result.json.userErrors[0].code, "UNSTRUCTURED_ALREADY_EXISTS");
      assert.ok(!JSON.stringify(result.json).includes(JSON.stringify(item.value)));
      assert.deepEqual(await s.one("select type,value,version from base.cm__metafields where id=$1", [id]), { type: item.type, value: item.value, version: 1 });
      assert.deepEqual(await s.topics(), before);
      assert.equal((await s.one("select count(*)::int n from base.cm__metafield_definitions where org_id=$1 and standard_template_id=$2", [s.orgId, standardTemplateId])).n, 0);
    }
  });

  test("reserved pairs are owner-specific and existing merchant definitions stay custom", async () => {
    assert.equal((await s.admin("POST", path, field)).json.userErrors[0].code, "RESERVED_NAMESPACE_KEY");
    const made = await s.ok("POST", path, { ...field, ownerType: "PAGE" }, 201);
    assert.equal((await s.ok("GET", path + "/" + made.id)).standardTemplateId, null);
    const link = await s.admin("PATCH", path + "/" + made.id + "?expectedVersion=" + made.version, { standardTemplateId: "1" });
    assert.equal(link.json.userErrors[0].code, "INVALID_INPUT_COMBINATION");
    const [legacy] = await s.db.insert(metafieldDefinitions).values({
      ...field, ownerType: "PRODUCTVARIANT", name: "Older custom name", orgId: s.orgId, id: randomUUID(), legacyId: 901001n,
    }).returning();
    const result = await s.admin("POST", path, { ...subtitle, ownerType: "PRODUCTVARIANT" });
    assert.equal(result.json.userErrors[0].code, "TAKEN");
    const url = path + "/" + legacy.id;
    await s.ok("PATCH", url, { expectedVersion: legacy.version, name: "Still editable" });
    assert.equal((await s.ok("GET", url)).standardTemplateId, null);
  });

  test("activation cannot take over a definition installed by an app", async () => {
    const orgId = s.orgId;
    const appId = randomUUID();
    await s.db.insert(apps).values({
      id: appId, orgId, legacyId: 901002n, title: "Care", kind: "custom", handle: "care", clientId: randomUUID(), createdBy: "Owner",
    });
    const [owned] = await s.db.insert(metafieldDefinitions).values({
      id: randomUUID(), orgId, appId, legacyId: 901002n, ownerType: "PRODUCT", namespace: "descriptors",
      key: "care_guide", name: "Wash instructions", type: "multi_line_text_field",
    }).returning();
    const result = await s.admin("POST", path, { ownerType: "PRODUCT", standardTemplateId: "2" });
    assert.equal(result.json.userErrors[0].code, "TAKEN");
    const url = path + "/" + owned.id;
    assert.equal((await s.admin("PATCH", url, { expectedVersion: owned.version, name: "New name" })).status, 403);
    assert.equal((await s.admin("DELETE", url, { expectedVersion: owned.version })).status, 403);
    const stored = await s.ok("GET", url);
    assert.equal(stored.standardTemplateId, null);
    assert.equal(stored.appId, appId);
  });

  test("customer data stays private and competing activations create exactly one definition", async () => {
    const customer = { ownerType: "CUSTOMER", standardTemplateId: "19" };
    const attempt = await s.admin("POST", path, { ...customer, access: { storefront: "PUBLIC_READ" } });
    assert.equal(attempt.json.userErrors[0].code, "INVALID_INPUT_COMBINATION");
    const owner = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Without personal access", onBehalfOf: owner.id });
    const access = { customerAccount: "READ" };
    assert.equal((await s.admin("POST", path, { ...customer, access }, agent.key)).status, 403);
    const before = (await s.topics()).length;
    const activate = () => s.admin("POST", path, { ...customer, access });
    const results = await Promise.all([activate(), activate()]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    const row = await s.ok("GET", path + "/" + results.find(r => r.status === 201)!.json.id);
    assert.equal(row.customerAccountAccess, "READ");
    assert.equal(row.storefrontAccess, false);
    const url = path + "/" + row.id;
    assert.equal((await s.admin("PATCH", url, { expectedVersion: row.version, access: { customerAccount: "READ_WRITE" } }, agent.key)).status, 403);
    assert.equal((await s.admin("DELETE", url, { expectedVersion: row.version, deleteValues: true }, agent.key)).status, 403);
    assert.deepEqual((await s.topics()).slice(before), ["metafield_definitions/create"]);
  });
});
