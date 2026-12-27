import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const templateId = (n: number) => `gid://shopify/StandardMetafieldDefinitionTemplate/${n}`;
const metadata = `id name description namespace key ownerTypes visibleToStorefrontApi
  type { name category supportsDefinitionMigrations } validations { name type value }`;
const definition = `id name ownerType namespace key pinnedPosition type { name } validations { name value }
  access { admin storefront customerAccount } capabilities { uniqueValues { enabled } } standardTemplate { id key }`;
const errors = "userErrors { code field message }";
const set = `mutation($item:MetafieldsSetInput!) { result:metafieldsSet(metafields:[$item]) { ${errors} } }`;
const enable = `mutation($owner:MetafieldOwnerType!=PRODUCT,$id:ID,$namespace:String,$key:String,$pin:Boolean,
  $access:StandardMetafieldDefinitionAccessInput,$capabilities:MetafieldCapabilityCreateInput) {
  result:standardMetafieldDefinitionEnable(ownerType:$owner,id:$id,namespace:$namespace,key:$key,pin:$pin,
    access:$access,capabilities:$capabilities) { createdDefinition { ${definition} } ${errors} }
}`;
const read = `query($identifier:MetafieldDefinitionIdentifierInput!) {
  result:metafieldDefinition(identifier:$identifier) { ${definition} }
}`;
const list = `query($first:Int,$last:Int,$after:String,$before:String,$reverse:Boolean,$exclude:Boolean,
  $status:MetafieldDefinitionConstraintStatus,$category:MetafieldDefinitionConstraintSubtypeIdentifier) {
  result:standardMetafieldDefinitionTemplates(first:$first,last:$last,after:$after,before:$before,reverse:$reverse,
    constraintStatus:$status,constraintSubtype:$category,excludeActivated:$exclude) {
    nodes { id } edges { cursor node { id } } pageInfo { startCursor endCursor hasNextPage hasPreviousPage }
  }
}`;

describe("Admin standard metafield definitions", () => {
  let w: OrderWorld;
  let owner: { key: string; id: string };
  before(async () => {
    w = await orderWorld("agqlstandards");
    owner = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Installer" });
  });
  after(async () => { await w.done(); });

  const install = (title: string, scopes: string[]) => withTx(w.db, async tx => {
    const app = await createApp(tx, w.shop.orgId, { title, kind: "custom", scopes }, "test");
    const result = await installApp(tx, w.shop.orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
    return result.token!.token;
  });
  async function post(query: string, variables: Json, token = owner.key, key?: string, status = 200) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as Json;
    assert.equal(response.status, status, JSON.stringify(body.errors));
    return body;
  }
  async function gql(query: string, variables: Json, token = owner.key, key?: string) {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }

  test("pin capacity identifies the pin argument, rolls back activation and permits an unpinned retry", async () => {
    const { orgId } = await seedShop(w.db);
    const key = (await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Pin limit" })).key;
    for (let i = 0; i < 20; i++) {
      const res = await w.app.request("/admin/v1/orgs/" + orgId + "/metafield-definitions", {
        method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        body: JSON.stringify({ ownerType: "PRODUCT", namespace: "custom", key: "pin_" + i, type: "single_line_text_field", pin: true }),
      });
      assert.equal(res.status, 201);
    }
    const id = templateId(1);
    const failed = await gql(enable, { id, pin: true }, key);
    assert.equal(failed.createdDefinition, null);
    assert.deepEqual(failed.userErrors.map(({ field, code }: Json) => ({ field, code })), [{ field: ["pin"], code: "LIMIT_EXCEEDED" }]);
    const retried = await gql(enable, { id, pin: false }, key);
    assert.deepEqual(retried.userErrors, []);
    assert.equal(retried.createdDefinition.pinnedPosition, null);
  });

  test("the template connection and node return typed validations and stable template IDs", async () => {
    const page = await gql(`{ result:standardMetafieldDefinitionTemplates(first:1) { nodes { ${metadata} } } }`, {});
    const [first] = page.nodes;
    assert.equal(first.id, templateId(1));
    assert.equal(first.namespace, "descriptors");
    assert.equal(first.key, "subtitle");
    assert.deepEqual(first.ownerTypes, ["PRODUCT", "PRODUCTVARIANT"]);
    assert.equal(first.visibleToStorefrontApi, false);
    assert.deepEqual(first.validations, [{ name: "max", type: "number_integer", value: "70" }]);
    assert.deepEqual(first.type, { name: "single_line_text_field", category: "TEXT", supportsDefinitionMigrations: true });
    const nodes = await gql(`query($ids:[ID!]!) {
      result:nodes(ids:$ids) { ... on StandardMetafieldDefinitionTemplate { ${metadata} } }
    }`, { ids: [first.id, templateId(999), first.id + "?owner=1"] });
    assert.deepEqual(nodes, [first, null, null]);
  });

  test("filters run before forward, backward and reverse pagination, and cursors stay in their filter", async () => {
    const category = { key: "category", value: "gid://shopify/TaxonomyCategory/boots" };
    const page = await gql(list, { category, first: 2 });
    assert.deepEqual(page.nodes, [{ id: templateId(1) }, { id: templateId(2) }]);
    assert.equal(page.pageInfo.hasNextPage, true);
    assert.equal(page.pageInfo.hasPreviousPage, false);
    const after = page.pageInfo.endCursor;
    assert.deepEqual(page.edges[1], { cursor: after, node: page.nodes[1] });
    const next = await gql(list, { category, first: 1, after });
    assert.deepEqual(next.nodes, [{ id: templateId(3) }]);
    assert.equal(next.pageInfo.hasPreviousPage, true);
    const previous = await gql(list, { category, last: 1, before: next.pageInfo.startCursor });
    assert.deepEqual(previous.nodes, [{ id: templateId(2) }]);
    const reverse = await gql(list, { reverse: true, first: 1 });
    assert.deepEqual(reverse.nodes, [{ id: templateId(28) }]);
    assert.deepEqual((await gql(list, { reverse: true, first: 1, after: reverse.pageInfo.endCursor })).nodes, [{ id: templateId(27) }]);
    assert.deepEqual((await gql(list, { category, status: "CONSTRAINED_ONLY" })).nodes, []);
    assert.deepEqual((await gql(list, { category, first: 2, status: "UNCONSTRAINED_ONLY" })).nodes, page.nodes);
    for (const variables of [{ after }, { after, category, reverse: true }, { after, category, exclude: true },
      { category: { ...category, key: "brand" } }, { category: { ...category, value: "boots" } }, { first: -1 }]) {
      assert.equal((await post(list, variables)).errors[0].extensions.code, "BAD_USER_INPUT");
    }
  });

  test("activation by namespace and key links existing values, pins, and safely replays a governed request", async () => {
    const editor = await install("Product editor", ["write_products"]);
    const pair = { namespace: "descriptors", key: "subtitle" };
    const identifier = { ownerType: "PRODUCT", ...pair };
    const item = { ...pair, type: "single_line_text_field", ownerId: "gid://shopify/Product/100", value: "Cotton twill" };
    assert.deepEqual((await gql(set, { item }, editor)).userErrors, []);
    const input = { ...pair, pin: true, access: { storefront: "PUBLIC_READ" }, capabilities: { uniqueValues: { enabled: true } } };
    const made = await gql(enable, input, editor, "enable-subtitle");
    assert.deepEqual(made.userErrors, []);
    const created = made.createdDefinition;
    assert.deepEqual(created.standardTemplate, { id: templateId(1), key: pair.key });
    assert.deepEqual(created.validations, [{ name: "max", value: "70" }]);
    assert.equal(created.pinnedPosition, 1);
    assert.equal(created.access.storefront, "PUBLIC_READ");
    assert.equal(created.capabilities.uniqueValues.enabled, true);
    assert.deepEqual(await gql(read, { identifier }, editor), created);
    const existing = await gql(`query($id:ID!) { result:node(id:$id) { ... on MetafieldDefinition {
      metafields(first:1) { nodes { value definition { standardTemplate { id } } } }
    } } }`, { id: created.id }, editor);
    assert.deepEqual(existing.metafields.nodes, [{ value: item.value, definition: { standardTemplate: { id: templateId(1) } } }]);
    assert.deepEqual(await gql(enable, input, editor, "enable-subtitle"), made);
    const conflict = await gql(enable, { ...input, pin: false }, editor, "enable-subtitle");
    assert.equal(conflict.createdDefinition, null);
    assert.equal(conflict.userErrors[0].code, "GOVERNANCE_DENIED");
    assert.equal((await w.events("metafield_definitions/create")).filter(event => event.key === pair.key).length, 1);
    const duplicate = await gql(enable, { id: templateId(1) }, editor);
    assert.equal(duplicate.userErrors[0].code, "TAKEN");
    assert.deepEqual(duplicate.userErrors[0].field, ["id"]);
    const variant = await gql(enable, { owner: "PRODUCTVARIANT", id: templateId(1), access: null, capabilities: null, pin: null }, editor);
    assert.deepEqual(variant.userErrors, []);
    assert.notEqual(variant.createdDefinition.id, created.id);
    assert.equal(variant.createdDefinition.access.storefront, "NONE");
    assert.equal(variant.createdDefinition.pinnedPosition, null);
  });

  test("incompatible unstructured values block activation without changing the saved value", async () => {
    const pair = { namespace: "facts", key: "ean" };
    const item = { ...pair, type: "single_line_text_field", ownerId: "gid://shopify/Product/100", value: "Unverified" };
    assert.deepEqual((await gql(set, { item })).userErrors, []);
    for (const [input, field] of [[{ id: templateId(5) }, "id"], [pair, "key"]] as const) {
      const result = await gql(enable, input);
      assert.equal(result.createdDefinition, null);
      assert.equal(result.userErrors[0].code, "UNSTRUCTURED_ALREADY_EXISTS");
      assert.deepEqual(result.userErrors[0].field, [field]);
    }
    const product = await gql(`{ result:product(id:"gid://shopify/Product/100") {
      metafield(namespace:"facts",key:"ean") { value definition { id } }
    } }`, {});
    assert.deepEqual(product.metafield, { value: item.value, definition: null });
  });

  test("activating the last template on a page keeps the cursor at that position", async () => {
    const shop = await seedShop(w.db);
    const { key } = await createKey(w.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Catalog manager" });
    const page = await gql(list, { exclude: true, first: 2 }, key);
    const id = page.nodes[1].id;
    const activated = await gql(enable, { id, access: { storefront: null, admin: null } }, key);
    assert.deepEqual(activated.userErrors, []);
    assert.equal(activated.createdDefinition.access.storefront, "NONE");
    const after = page.pageInfo.endCursor;
    assert.deepEqual((await gql(list, { exclude: true, after, first: 1 }, key)).nodes, [{ id: templateId(3) }]);
    assert.deepEqual((await gql(list, { exclude: true, before: after, last: 1 }, key)).nodes, [{ id: templateId(1) }]);
    assert.deepEqual((await gql(list, { exclude: true, first: 2 }, key)).nodes, [{ id: templateId(1) }, { id: templateId(3) }]);
  });

  test("malformed selectors, invalid owners, and unsupported access and capability settings identify the actual argument", async () => {
    const id = templateId(2);
    const pair = { namespace: "descriptors", key: "care_guide" };
    const cases: [Json, string, string[]][] = [
      [{}, "INVALID_INPUT_COMBINATION", ["id"]],
      [{ id, ...pair }, "INVALID_INPUT_COMBINATION", ["id"]],
      [{ key: pair.key }, "INVALID_INPUT_COMBINATION", ["namespace"]],
      [{ namespace: pair.namespace }, "INVALID_INPUT_COMBINATION", ["key"]],
      [{ namespace: "wrong", key: pair.key }, "TEMPLATE_NOT_FOUND", ["key"]],
      [{ id: "gid://shopify/MetafieldDefinition/2" }, "TEMPLATE_NOT_FOUND", ["id"]],
      [{ id: id + "?owner=1" }, "TEMPLATE_NOT_FOUND", ["id"]],
      [{ id: templateId(999) }, "TEMPLATE_NOT_FOUND", ["id"]],
      [{ id, owner: "COMPANY" }, "INVALID", ["ownerType"]],
      [{ id, owner: "CUSTOMER" }, "INVALID", ["ownerType"]],
      [{ id: templateId(27) }, "INVALID", ["ownerType"]],
      [{ id, access: { admin: "MERCHANT_READ" } }, "ADMIN_ACCESS_INPUT_NOT_ALLOWED", ["access", "admin"]],
      [{ id, access: { customerAccount: "READ_WRITE" } }, "INVALID_INPUT_COMBINATION", ["access", "customerAccount"]],
      [{ id, capabilities: { cartToOrderCopyable: { enabled: true } } }, "INVALID_CAPABILITY", ["capabilities", "cartToOrderCopyable"]],
      [{ id: templateId(19), owner: "CUSTOMER", access: { storefront: "PUBLIC_READ" } }, "INVALID_INPUT_COMBINATION", ["access", "storefront"]],
    ];
    for (const [args, code, field] of cases) {
      const result = await gql(enable, args);
      assert.equal(result.createdDefinition, null, JSON.stringify(args));
      assert.equal(result.userErrors[0].code, code, JSON.stringify(args));
      assert.deepEqual(result.userErrors[0].field, field, JSON.stringify(args));
    }
    assert.equal(await gql(read, { identifier: { ...pair, ownerType: "PRODUCT" } }), null);
  });

  test("app scopes, private access, staff restrictions and shop boundaries also apply to activation state", async () => {
    const products = await install("Product reader", ["read_products"]);
    const customers = await install("Customer editor", ["write_customers"]);
    const customer = { owner: "CUSTOMER", id: templateId(19), access: { customerAccount: "READ" } };
    const product = { id: templateId(28) };
    for (const [input, token] of [[customer, products], [product, products], [product, customers]] as const) {
      assert.equal((await post(enable, input, token)).errors[0].extensions.code, "ACCESS_DENIED");
    }
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Scoped staff",
      access: { permissionMode: "scoped", scopes: ["write_products"] } });
    assert.equal((await post(enable, product, staff.key, undefined, 403)).errors[0].extensions.code, "ACCESS_DENIED");
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Assistant", onBehalfOf: owner.id });
    assert.equal((await post(enable, customer, agent.key)).errors[0].extensions.code, "ACCESS_DENIED");
    const enabled = await gql(enable, customer, customers);
    assert.deepEqual(enabled.userErrors, []);
    assert.equal(enabled.createdDefinition.access.customerAccount, "READ");
    assert.equal(enabled.createdDefinition.access.storefront, "NONE");
    assert.deepEqual((await gql(enable, product)).userErrors, []);
    const identifier = { ownerType: "CUSTOMER", namespace: "facts", key: "birth_date" };
    assert.equal((await post(read, { identifier }, products)).errors[0].extensions.code, "ACCESS_DENIED");
    const other = await seedShop(w.db);
    const otherKey = (await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    assert.equal(await gql(read, { identifier }, otherKey), null);
    const available = async (token: string) => (await gql(list, { exclude: true }, token)).nodes.map((n: Json) => n.id)
      .filter((id: string) => [customer.id, product.id].includes(id));
    assert.deepEqual(await available(owner.key), []);
    assert.deepEqual(await available(products), [customer.id]);
    assert.deepEqual(await available(customers), [product.id]);
    assert.deepEqual(await available(otherKey), [customer.id, product.id]);
    const page = await gql(list, { first: 1, exclude: true }, products);
    for (const token of [customers, otherKey]) {
      const response = await post(list, { after: page.pageInfo.endCursor, exclude: true }, token);
      assert.equal(response.errors[0].extensions.code, "BAD_USER_INPUT");
    }
  });

  test("competing requests by ID and by key make one definition and emit one create event", async () => {
    const pair = { namespace: "reviews", key: "rating_count" };
    const results = await Promise.all([gql(enable, { id: templateId(7) }), gql(enable, pair)]);
    const made = results.filter(result => result.createdDefinition);
    assert.equal(made.length, 1);
    assert.deepEqual(results.flatMap(result => result.userErrors.map((error: Json) => error.code)), ["TAKEN"]);
    assert.equal((await w.events("metafield_definitions/create")).filter(event => event.key === pair.key).length, 1);
    assert.deepEqual(await gql(read, { identifier: { ownerType: "PRODUCT", ...pair } }), made[0].createdDefinition);
  });

  test("merchant definitions stay custom and callers cannot override admin permissions or reserved pairs", async () => {
    const create = `mutation($input:MetafieldDefinitionInput!) {
      result:metafieldDefinitionCreate(definition:$input) { createdDefinition { standardTemplate { id } } ${errors} }
    }`;
    const update = `mutation($input:MetafieldDefinitionUpdateInput!) {
      result:metafieldDefinitionUpdate(definition:$input) { ${errors} }
    }`;
    const identifier = { namespace: "custom", key: "isbn", ownerType: "PRODUCT" };
    const input = { ...identifier, type: "single_line_text_field", name: "Internal identifier" };
    const access = { admin: "MERCHANT_READ_WRITE" };
    const denied = await gql(create, { input: { ...input, access } });
    assert.equal(denied.userErrors[0].code, "ADMIN_ACCESS_INPUT_NOT_ALLOWED");
    assert.deepEqual(denied.userErrors[0].field, ["definition", "access", "admin"]);
    const custom = await gql(create, { input });
    assert.deepEqual(custom, { createdDefinition: { standardTemplate: null }, userErrors: [] });
    assert.equal((await gql(read, { identifier })).access.storefront, "NONE");
    const edited = await gql(update, { input: { ...identifier, access } });
    assert.equal(edited.userErrors[0].code, "ADMIN_ACCESS_INPUT_NOT_ALLOWED");
    assert.deepEqual(edited.userErrors[0].field, ["definition", "access", "admin"]);
    const reserved = await gql(create, { input: { ...input, namespace: "facts" } });
    assert.equal(reserved.userErrors[0].code, "RESERVED_NAMESPACE_KEY");
    assert.deepEqual(reserved.userErrors[0].field, ["definition", "key"]);
  });
});
