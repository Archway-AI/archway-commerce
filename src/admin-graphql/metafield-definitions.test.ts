import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { filterSettings, metafieldDefinitions, orders } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

type Json = Record<string, any>;
const definition = `id name description ownerType namespace key type { name } pinnedPosition validations { name value }
  access { admin storefront } capabilities { uniqueValues { eligible enabled } cartToOrderCopyable { eligible enabled } }`;
const errors = "userErrors { field code message }";
const create = `mutation($input: MetafieldDefinitionInput!) {
  result:metafieldDefinitionCreate(definition:$input) { createdDefinition { ${definition} } ${errors} }
}`;
const edit = `mutation($input: MetafieldDefinitionUpdateInput!) {
  result:metafieldDefinitionUpdate(definition:$input) { updatedDefinition { ${definition} } ${errors} }
}`;
const remove = `mutation($id: ID!, $delete:Boolean!) {
  result:metafieldDefinitionDelete(id:$id,deleteAllAssociatedMetafields:$delete) {
    deletedDefinitionId deletedDefinition { ownerType namespace key } ${errors}
  }
}`;
const set = `mutation($items:[MetafieldsSetInput!]!){
  result:metafieldsSet(metafields:$items) { metafields { key } ${errors} }
}`;
const erase = `mutation($items:[MetafieldIdentifierInput!]!){
  result:metafieldsDelete(metafields:$items) { deletedMetafields { ownerId namespace key } ${errors} }
}`;
const values = `query($identifier:MetafieldDefinitionIdentifierInput!) {
  result:metafieldDefinition(identifier:$identifier) { metafieldsCount metafields(first:5) { nodes { value } } }
}`;

describe("Admin merchant metafield definitions and deletion", () => {
  let w: OrderWorld;
  let owner: { key: string; id: string };
  before(async () => {
    w = await orderWorld("agqldefinitions", {
      events: { key: "test-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
    });
    owner = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Installer" });
  });
  after(async () => { await w.done(); });

  const install = (title: string, scopes: string[]) => withTx(w.db, async (tx) => {
    const app = await createApp(tx, w.shop.orgId, { title, kind: "custom", scopes }, "test");
    const result = await installApp(tx, w.shop.orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
    return { id: app.id, token: result.token!.token };
  });
  async function post(query: string, variables: Json, token = owner.key, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as Json;
    assert.equal(response.status, 200, JSON.stringify(body.errors));
    return body;
  }
  async function gql(query: string, variables: Json, token = owner.key, key?: string) {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }

  test("an app with product access can manage merchant definitions and delete only the requested values", async () => {
    const { token } = await install("Product writer", ["write_products"]);
    const identifier = { ownerType: "PRODUCT", namespace: "warehouse", key: "aisle" };
    const input = { ...identifier, name: "Aisle", type: "single_line_text_field", validations: [{ name: "max", value: "16" }] };
    const made = (await gql(create, { input }, token, "add-aisle")).result;
    assert.deepEqual(made.userErrors, []);
    assert.deepEqual((await gql(create, { input }, token, "add-aisle")).result, made);
    const { id } = made.createdDefinition;
    assert.equal(made.createdDefinition.access.storefront, "NONE");
    assert.deepEqual(made.createdDefinition.validations, input.validations);
    const edited = (await gql(edit, { input: { ...identifier, name: "Storage aisle",
      capabilities: { uniqueValues: { enabled: true } }, access: { storefront: "PUBLIC_READ" } } }, token)).result;
    assert.deepEqual(edited.userErrors, []);
    assert.equal(edited.updatedDefinition.name, "Storage aisle");
    assert.equal(edited.updatedDefinition.access.storefront, "PUBLIC_READ");
    assert.equal(edited.updatedDefinition.capabilities.uniqueValues.enabled, true);
    const pin = `mutation($id:ID!) { result:metafieldDefinitionPin(definitionId:$id) { pinnedDefinition { pinnedPosition } ${errors} } }`;
    assert.deepEqual((await gql(pin, { id }, token)).result, { pinnedDefinition: { pinnedPosition: 1 }, userErrors: [] });
    assert.equal((await gql(pin, { id }, token)).result.userErrors[0].code, "ALREADY_PINNED");
    const read = await gql(`query($identifier:MetafieldDefinitionIdentifierInput!, $id:ID!) {
      metafieldDefinition(identifier:$identifier){ ${definition} }
      node(id:$id) { ... on MetafieldDefinition { ${definition} } }
      metafieldDefinitions(ownerType:PRODUCT, first:1, query:"namespace:warehouse key:aisle", pinnedStatus:PINNED, sortKey:PINNED_POSITION){nodes{id}}
      match:metafieldDefinitions(ownerType:PRODUCT,first:1,query:"aisle",sortKey:RELEVANCE){nodes{id}}
      metafieldDefinitionTypes { name }
    }`, { identifier, id }, token);
    assert.deepEqual(read.node, { ...edited.updatedDefinition, pinnedPosition: 1 });
    assert.deepEqual(read.metafieldDefinition, read.node);
    assert.deepEqual(read.metafieldDefinitions.nodes, [{ id }]);
    assert.deepEqual(read.match.nodes, [{ id }]);
    assert.ok(read.metafieldDefinitionTypes.some((row: Json) => row.name === "single_line_text_field"));
    const unpin = `mutation($identifier:MetafieldDefinitionIdentifierInput!) {
      result:metafieldDefinitionUnpin(identifier:$identifier) { unpinnedDefinition { pinnedPosition } ${errors} }
    }`;
    assert.deepEqual((await gql(unpin, { identifier }, token)).result, { unpinnedDefinition: { pinnedPosition: null }, userErrors: [] });
    const target = { ownerId: "gid://shopify/Product/100", namespace: identifier.namespace, key: identifier.key };
    assert.deepEqual((await gql(set, { items: [{ ...target, value: "AB" }] }, token)).result.userErrors, []);
    assert.deepEqual((await gql(values, { identifier }, token)).result, { metafieldsCount: 1, metafields: { nodes: [{ value: "AB" }] } });
    const mixed = await post(erase, { items: [target, { ...target, ownerId: "gid://shopify/Page/17" }] }, token);
    assert.equal(mixed.errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await gql(values, { identifier }, token)).result.metafieldsCount, 1);
    const items = [target, { ...target, key: "missing" }, target];
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await gql(erase, { items }, token, "erase-aisle")).result, { deletedMetafields: [target, null, null], userErrors: [] });
    }
    assert.equal((await gql(values, { identifier }, token)).result.metafieldsCount, 0);
    assert.equal((await gql(remove, { id, delete: false }, token)).result.userErrors[0].code, "PENDING_APPROVAL");
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await gql(remove, { id, delete: false }, owner.key, "remove-aisle")).result,
        { deletedDefinitionId: id, deletedDefinition: identifier, userErrors: [] });
    }
    assert.equal((await gql(values, { identifier })).result, null);
  });

  test("owner scopes, tenant boundaries, private namespaces and app-owned definitions apply to IDs as well as lists", async () => {
    const app = await install("Blog editor", ["write_content"]);
    const outsider = await install("Other catalog", ["write_products"]);
    const identifier = { ownerType: "BLOG", namespace: "archive", key: "shelf" };
    const input = { ...identifier, name: "Shelf", type: "number_integer" };
    const made = (await gql(create, { input }, app.token)).result;
    assert.deepEqual(made.userErrors, []);
    const { id } = made.createdDefinition;
    const node = "query($id:ID!){node(id:$id){... on MetafieldDefinition { name }}}";
    const pin = `mutation($id:ID!){metafieldDefinitionPin(definitionId:$id){${errors}}}`;
    for (const [query, args] of [[node, { id }], [pin, { id }], [edit, { input: { ...identifier, name: "Rename" } }],
      [remove, { id, delete: false }], [values, { identifier }]] as const) {
      assert.equal((await post(query, args, outsider.token)).errors[0].extensions.code, "ACCESS_DENIED", query);
    }
    assert.equal((await gql(create, { input: { ...input, namespace: "$app" } }, app.token)).result.userErrors[0].code, "RESERVED_NAMESPACE_KEY");
    const other = await seedShop(w.db);
    const otherKey = (await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    assert.equal((await gql(node, { id }, otherKey)).node, null);
    assert.equal((await gql(remove, { id, delete: true }, otherKey)).result.userErrors[0].code, "NOT_FOUND");
    await w.db.update(metafieldDefinitions).set({ appId: app.id }).where(and(eq(metafieldDefinitions.orgId, w.shop.orgId), eq(metafieldDefinitions.namespace, "archive")));
    assert.equal((await gql(node, { id }, app.token)).node, null);
    assert.equal((await gql(values, { identifier }, app.token)).result, null);
    assert.equal((await gql(remove, { id, delete: true })).result.userErrors[0].code, "NOT_FOUND");
  });

  test("deleting associated values leaves unrelated owners and storefront filters intact", async () => {
    const orgId = w.shop.orgId;
    const common = { namespace: "shared", key: "material", name: "Material", type: "single_line_text_field" };
    const make = async (ownerType: string) => (await gql(create, { input: { ...common, ownerType } })).result.createdDefinition.id;
    const blog = await make("BLOG");
    const product = await make("PRODUCT");
    const variant = await make("PRODUCTVARIANT");
    const target = { ownerId: "gid://shopify/Product/100", namespace: common.namespace, key: common.key, value: "Cotton" };
    assert.deepEqual((await gql(set, { items: [target] })).result.userErrors, []);
    const keys = ["metafield:shared.material", "variant_metafield:shared.material"];
    await w.db.insert(filterSettings).values(keys.map((key) => ({ orgId, key })));
    const filters = async () => (await w.db.select().from(filterSettings).where(eq(filterSettings.orgId, orgId)))
      .map((r) => r.key).filter((key) => keys.includes(key)).sort();
    const drop = async (id: string) => assert.deepEqual((await gql(remove, { id, delete: true })).result.userErrors, []);
    await drop(blog);
    assert.deepEqual(await filters(), keys);
    const identifier = { ownerType: "PRODUCT", namespace: common.namespace, key: common.key };
    assert.equal((await gql(values, { identifier })).result.metafieldsCount, 1);
    await drop(product);
    assert.deepEqual(await filters(), [keys[1]]);
    await drop(variant);
    assert.deepEqual(await filters(), []);
    await make("PRODUCT");
    assert.equal((await gql(values, { identifier })).result.metafieldsCount, 0);
  });

  test("private order values require personal data access and respect the app's order window", async () => {
    const reader = await install("Recent orders", ["read_orders", "read_customers"]);
    const limited = await install("Order totals", ["read_orders"]);
    const identifier = { ownerType: "ORDER", namespace: "survey", key: "answer" };
    const made = await gql(create, { input: { ...identifier, name: "Answer", type: "single_line_text_field" } });
    assert.deepEqual(made.result.userErrors, []);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const target = { ownerId: `gid://shopify/Order/${order.legacyId}`, namespace: identifier.namespace, key: identifier.key };
    assert.deepEqual((await gql(set, { items: [{ ...target, value: "Survey" }] })).result.userErrors, []);
    assert.equal((await post(values, { identifier }, limited.token)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await gql(values, { identifier }, reader.token)).result.metafieldsCount, 1);
    await w.db.update(orders).set({ createdAt: new Date("2019-01-01") }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.deepEqual((await gql(values, { identifier }, reader.token)).result, { metafieldsCount: 0, metafields: { nodes: [] } });
    assert.equal((await gql(values, { identifier })).result.metafieldsCount, 1);
  });
});
