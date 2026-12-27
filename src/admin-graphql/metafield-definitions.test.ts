import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { filterSettings, metafieldDefinitions, orders, taxonomyCategories } from "../db/schema.ts";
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

  test("a product definition returns ordered categories, keeps saved values on edits and replays without a second write", async () => {
    const editor = await install("Category editor", ["write_products"]);
    const identifier = { ownerType: "PRODUCT", namespace: "sizing", key: "width" };
    const category = (id: string) => "gid://shopify/TaxonomyCategory/" + id;
    await w.db.insert(taxonomyCategories).values(["shoes", "boots", "sneakers"].map(id => ({ orgId: w.shop.orgId, id, name: id })));
    const fields = "id constraints {key values(first:3){ nodes {value} }}";
    const add = create.replace(definition, fields);
    const change = edit.replace(definition, fields);
    const input = { ...identifier, name: "Width", type: "number_integer", constraints: {
      key: "category", values: [category("shoes"), "gid://archway/TaxonomyCategory/boots"],
    } };
    const made = (await gql(add, { input }, editor.token, "footwear-width")).result;
    assert.deepEqual(made.userErrors, []);
    const { id } = made.createdDefinition;
    const expected = (...ids: string[]) => ({ id, constraints: {
      key: ids.length ? "category" : null, values: { nodes: ids.map(value => ({ value: category(value) })) },
    } });
    assert.deepEqual(made.createdDefinition, expected("shoes", "boots"));
    assert.deepEqual((await gql(add, { input }, editor.token, "footwear-width")).result, made);
    const page = `query($id:ID!,$after:String,$before:String) {
      node(id:$id) { ... on MetafieldDefinition { constraints {
        values(first:1,after:$after){ edges{cursor node{value}} pageInfo{endCursor hasNextPage hasPreviousPage} }
        back:values(last:1,before:$before){ nodes{value} }
        reverse:values(first:1,reverse:true){ nodes{value} }
      }}}
    }`;
    const first = (await gql(page, { id }, editor.token)).node.constraints;
    assert.equal(first.values.pageInfo.hasNextPage, true);
    assert.deepEqual(first.values.edges, [{ cursor: first.values.pageInfo.endCursor, node: { value: category("shoes") } }]);
    assert.deepEqual(first.reverse.nodes, [{ value: category("boots") }]);
    const second = (await gql(page, { id, after: first.values.pageInfo.endCursor }, editor.token)).node.constraints.values;
    assert.equal(second.pageInfo.hasPreviousPage, true);
    assert.equal(second.pageInfo.hasNextPage, false);
    assert.equal(second.edges[0].node.value, category("boots"));
    const back = (await gql(page, { id, before: second.pageInfo.endCursor }, editor.token)).node.constraints.back;
    assert.deepEqual(back.nodes, [{ value: category("shoes") }]);
    const other = (await gql(add, { input: { ...input, key: "length" } }, editor.token)).result.createdDefinition;
    const wrongCursor = await post(page, { id: other.id, after: first.values.pageInfo.endCursor }, editor.token);
    assert.equal(wrongCursor.errors[0].extensions.code, "BAD_USER_INPUT");
    const target = { ownerId: "gid://shopify/Product/100", namespace: identifier.namespace, key: identifier.key, value: "42" };
    assert.deepEqual((await gql(set, { items: [target] }, editor.token)).result.userErrors, []);
    const patch = { ...identifier, constraintsUpdates: { values: [{ delete: category("shoes") }, { create: category("sneakers") }] } };
    const changed = (await gql(change, { input: patch }, editor.token, "width-adjust")).result;
    assert.deepEqual(changed, { updatedDefinition: expected("boots", "sneakers"), userErrors: [] });
    assert.deepEqual((await gql(change, { input: patch }, editor.token, "width-adjust")).result, changed);
    const clear = { ...identifier, constraintsUpdates: { key: null, values: null } };
    const conflict = (await gql(change, { input: clear }, editor.token, "width-adjust")).result;
    assert.equal(conflict.updatedDefinition, null);
    assert.equal(conflict.userErrors[0].code, "GOVERNANCE_DENIED");
    const [stored] = await w.db.select({ version: metafieldDefinitions.version }).from(metafieldDefinitions).where(and(
      eq(metafieldDefinitions.orgId, w.shop.orgId), eq(metafieldDefinitions.namespace, identifier.namespace), eq(metafieldDefinitions.key, identifier.key)));
    assert.equal(stored.version, 2);
    const cleared = (await gql(change, { input: clear }, editor.token)).result;
    assert.deepEqual(cleared, { updatedDefinition: expected(), userErrors: [] });
    const read = await gql(values.replace("nodes { value }", "nodes { value definition { " + fields + " } }"), { identifier }, editor.token);
    assert.deepEqual(read.result.metafields.nodes, [{ value: "42", definition: expected() }]);
  });

  test("subtype and status select exact categories and global definitions before paging or reversing", async () => {
    const { token } = await install("Category reader", ["read_products"]);
    const orgId = w.shop.orgId;
    const parent = "gid://shopify/TaxonomyCategory/outer";
    const child = "gid://shopify/TaxonomyCategory/outer-1";
    await w.db.insert(taxonomyCategories).values([{ orgId, id: "outer", name: "Outerwear" }, { orgId, id: "outer-1", parentId: "outer", name: "Coats" }]);
    for (const [key, category] of [["buckle", parent], ["height", null], ["lining", child]] as const) {
      const input = { key, name: key, namespace: "clothing", ownerType: "PRODUCT", type: "single_line_text_field",
        constraints: category ? { key: "category", values: [category] } : null };
      assert.deepEqual((await gql(create, { input })).result.userErrors, []);
    }
    const list = `query($status:MetafieldDefinitionConstraintStatus,$subtype:MetafieldDefinitionConstraintSubtypeIdentifier,
      $first:Int=10,$after:String,$reverse:Boolean=false){
      result:metafieldDefinitions(ownerType:PRODUCT,namespace:"clothing",first:$first,after:$after,reverse:$reverse,
        constraintStatus:$status,constraintSubtype:$subtype) {
        nodes {key} pageInfo {hasNextPage endCursor}
      }
    }`;
    const subtype = { key: "category", value: child };
    const names = async (vars: Json, key = token) => (await gql(list, vars, key)).result.nodes.map((d: Json) => d.key);
    assert.deepEqual(await names({}), ["buckle", "height", "lining"]);
    assert.deepEqual(await names({ status: "CONSTRAINED_ONLY", reverse: true }), ["lining", "buckle"]);
    assert.deepEqual(await names({ subtype, status: "UNCONSTRAINED_ONLY" }), ["height"]);
    assert.deepEqual(await names({ subtype, status: "CONSTRAINED_ONLY" }), ["lining"]);
    assert.deepEqual(await names({ subtype, status: "CONSTRAINED_AND_UNCONSTRAINED" }), ["height", "lining"]);
    const first = (await gql(list, { subtype, first: 1 }, token)).result;
    assert.deepEqual(first.nodes, [{ key: "height" }]);
    assert.equal(first.pageInfo.hasNextPage, true);
    assert.deepEqual(await names({ subtype, first: 1, after: first.pageInfo.endCursor }), ["lining"]);
    for (const bad of [{ key: "color", value: child }, { key: "category", value: "gid://shopify/Product/10" }]) {
      assert.equal((await post(list, { subtype: bad }, token)).errors[0].extensions.code, "BAD_USER_INPUT");
    }
    const other = await seedShop(w.db);
    const otherKey = (await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    assert.deepEqual(await names({ subtype }, otherKey), []);
    const outside = await install("Content editor", ["write_content"]);
    assert.equal((await post(list, { subtype }, outside.token)).errors[0].extensions.code, "ACCESS_DENIED");
    const input = { ownerType: "PRODUCT", namespace: "clothing", key: "lining", constraintsUpdates: { key: null } };
    assert.equal((await post(edit, { input }, token)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.deepEqual(await names({ subtype, status: "CONSTRAINED_ONLY" }), ["lining"]);
  });

  test("invalid categories have indexed errors and a mixed invalid change leaves the definition intact", async () => {
    const orgId = w.shop.orgId;
    const identifier = { ownerType: "PRODUCT", namespace: "materials", key: "finish" };
    const category = "gid://shopify/TaxonomyCategory/paint";
    const missing = "gid://shopify/TaxonomyCategory/unknown";
    await w.db.insert(taxonomyCategories).values({ orgId, id: "paint", name: "Paint" });
    const input = { ...identifier, type: "single_line_text_field", name: "Finish", constraints: { key: "category", values: [category] } };
    const invalid = async (op: string, data: Json, field: string[]) => {
      const result = (await gql(op, { input: data })).result;
      assert.equal(result[op === create ? "createdDefinition" : "updatedDefinition"], null);
      assert.equal(result.userErrors[0].code, "INVALID_CONSTRAINTS");
      assert.deepEqual(result.userErrors[0].field, ["definition", ...field]);
    };
    await invalid(create, { ...input, ownerType: "COLLECTION" }, ["constraints", "key"]);
    await invalid(create, { ...input, constraints: { key: "category", values: [missing] } }, ["constraints", "values", "0"]);
    await invalid(create, { ...input, constraints: { key: "category", values: [category, category] } }, ["constraints", "values", "1"]);
    const tooMany = { ...input, constraints: { key: "category", values: Array(251).fill(category) } };
    assert.equal((await post(create, { input: tooMany })).errors[0].extensions.code, "MAX_INPUT_SIZE_EXCEEDED");
    assert.deepEqual((await gql(create, { input })).result.userErrors, []);
    const tooManyChanges = { ...identifier, constraintsUpdates: { values: Array(251).fill({ delete: category }) } };
    assert.equal((await post(edit, { input: tooManyChanges })).errors[0].extensions.code, "MAX_INPUT_SIZE_EXCEEDED");
    const badChange = { ...identifier, name: "Wrong", constraintsUpdates: { values: [{ delete: category }, { create: missing }] } };
    await invalid(edit, badChange, ["constraintsUpdates", "values", "1", "create"]);
    const query = `query($identifier:MetafieldDefinitionIdentifierInput!) {
      metafieldDefinition(identifier:$identifier) {name constraints { key values(first:2){nodes{value}} }}
    }`;
    assert.deepEqual((await gql(query, { identifier })).metafieldDefinition, {
      name: input.name, constraints: { key: "category", values: { nodes: [{ value: category }] } },
    });
  });

  test("type discovery describes value and list validations in Shopify's wire types", async () => {
    const { metafieldDefinitionTypes } = await gql(`{
      metafieldDefinitionTypes { name category supportsDefinitionMigrations supportedValidations { name type } }
    }`, {});
    const types = new Map<string, Json>(metafieldDefinitionTypes.map((t: Json) => [t.name, t]));
    assert.equal(types.size, metafieldDefinitionTypes.length);
    assert.deepEqual(types.get("boolean"), {
      name: "boolean", category: "TRUE_FALSE", supportsDefinitionMigrations: true, supportedValidations: [],
    });
    assert.deepEqual(types.get("list.number_decimal"), {
      name: "list.number_decimal", category: "NUMBER", supportsDefinitionMigrations: true, supportedValidations: [
        { name: "min", type: "number_decimal" }, { name: "max", type: "number_decimal" },
        { name: "max_precision", type: "number_integer" }, { name: "list.min", type: "number_integer" }, { name: "list.max", type: "number_integer" },
      ],
    });
    assert.equal(types.get("list.weight")?.supportedValidations[0].type, "weight");
    assert.equal(types.get("list.metaobject_reference")?.category, "REFERENCE");
    assert.equal(types.get("date")?.category, "DATE_TIME");
    assert.equal(types.get("link")?.supportedValidations[0].type, "list.single_line_text_field");
    for (const type of types.values()) {
      for (const rule of type.supportedValidations) assert.ok(types.has(rule.type), `${type.name}.${rule.name}`);
    }
  });

  test("a definition adopts only valid values and exposes invalid ones separately within one shop and owner type", async () => {
    const app = await install("Definition editor", ["write_products"]);
    const other = await seedShop(w.db);
    const otherKey = (await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    const selector = { namespace: "parts", key: "length" };
    const identifier = { ...selector, ownerType: "PRODUCTVARIANT" };
    const item = (ownerId: string, value: string) => ({ ownerId, ...selector, value, type: "single_line_text_field" });
    const items = [item(w.shop.A.gid, "11"), item(w.shop.B.gid, "30"), item("gid://shopify/Product/100", "19")];
    for (const token of [app.token, otherKey]) assert.deepEqual((await gql(set, { items }, token)).result.userErrors, []);
    const fields = 'type value definition { id type { name category } validations { name value type } }';
    const read = `query($identifier:MetafieldDefinitionIdentifierInput!){
      result:metafieldDefinition(identifier:$identifier) {
        all:metafieldsCount valid:metafieldsCount(validationStatus:VALID) invalid:metafieldsCount(validationStatus:INVALID)
        good:metafields(first:2,validationStatus:VALID) { nodes { ${fields} } }
        bad:metafields(first:2,validationStatus:INVALID) { nodes { ${fields} } }
      }
      product(id:"gid://shopify/Product/100"){metafield(namespace:"parts",key:"length"){ ${fields} }}
      productVariant(id:"gid://shopify/ProductVariant/11"){metafield(namespace:"parts",key:"length"){ ${fields} }}
    }`;
    const query = (token = app.token) => gql(read, { identifier }, token);
    const original = { type: "single_line_text_field", value: "11", definition: null };
    assert.deepEqual((await query()).productVariant.metafield, original);
    const input = { ...identifier, name: "Length", type: "number_integer", validations: [{ name: "max", value: "20" }] };
    const made = (await gql(create, { input }, app.token, "adopt-values")).result;
    assert.deepEqual(made.userErrors, []);
    assert.deepEqual((await gql(create, { input }, app.token, "adopt-values")).result, made);
    const expected = {
      type: "number_integer", value: "11", definition: { id: made.createdDefinition.id,
        type: { name: "number_integer", category: "NUMBER" }, validations: [{ name: "max", type: "number_integer", value: "20" }] },
    };
    const migrated = await query();
    assert.deepEqual(migrated.productVariant.metafield, expected);
    assert.deepEqual(migrated.product.metafield, { ...original, value: "19" });
    assert.deepEqual(migrated.result, { all: 2, valid: 1, invalid: 1, good: { nodes: [expected] }, bad: { nodes: [{ ...original, value: "30" }] } });
    assert.deepEqual((await query(otherKey)).productVariant.metafield, original);
    assert.deepEqual((await gql(edit, { input: { ...identifier, validations: [{ name: "max", value: "9" }] } }, app.token)).result.userErrors, []);
    const tightened = await query();
    assert.equal(tightened.productVariant.metafield.definition, null);
    assert.equal(tightened.result.invalid, 2);
    assert.equal(tightened.result.good.nodes.length, 0);
    const page = async (after?: string) => (await gql(`query($identifier:MetafieldDefinitionIdentifierInput!,$after:String) {
      result:metafieldDefinition(identifier:$identifier){
        page:metafields(first:1,after:$after,validationStatus:INVALID) { nodes { value definition { id } } pageInfo { endCursor hasNextPage } }
      }
    }`, { identifier, after }, app.token)).result.page;
    const first = await page();
    assert.equal(first.pageInfo.hasNextPage, true);
    const last = await page(first.pageInfo.endCursor);
    assert.equal(last.pageInfo.hasNextPage, false);
    assert.deepEqual([...first.nodes, ...last.nodes], [{ value: "11", definition: null }, { value: "30", definition: null }]);
    const fix = set.replace("metafields { key }", "metafields { definition { id } }");
    const fixed = await gql(fix, { items: [{ ownerId: w.shop.A.gid, ...selector, value: "8" }] }, app.token);
    assert.deepEqual(fixed.result.metafields, [{ definition: { id: made.createdDefinition.id } }]);
    assert.equal((await query()).result.valid, 1);
    await w.db.update(metafieldDefinitions).set({ appId: app.id }).where(and(eq(metafieldDefinitions.orgId, w.shop.orgId),
      eq(metafieldDefinitions.namespace, selector.namespace), eq(metafieldDefinitions.key, selector.key)));
    const privateField = await query();
    assert.equal(privateField.result, null);
    assert.equal(privateField.productVariant.metafield, null);
  });

  test("migration stores canonical reference lists and rolls back if normalization makes two values identical", async () => {
    const selector = { namespace: "repair", key: "replacement" };
    const item = (ownerId: string, value: string) => ({ ...selector, ownerId, type: "single_line_text_field", value });
    const raw = '[ "gid://archway/Product/100" ]';
    const canonical = '["gid://shopify/Product/100"]';
    const items = [item(w.shop.A.gid, raw), item(w.shop.B.gid, canonical)];
    assert.deepEqual((await gql(set, { items })).result.userErrors, []);
    const input = { ...selector, ownerType: "PRODUCTVARIANT", type: "list.product_reference", name: "Replacement",
      capabilities: { uniqueValues: { enabled: true } } };
    const read = async () => (await gql(`{
      productVariant(id:"gid://shopify/ProductVariant/11"){
        metafield(namespace:"repair",key:"replacement"){ type value compareDigest definition { id } }
      }
    }`, {})).productVariant.metafield;
    const before = await read();
    assert.equal(before.value, raw);
    const conflict = (await gql(create, { input })).result;
    assert.equal(conflict.userErrors[0]?.code, "INVALID_CAPABILITY");
    assert.equal(conflict.createdDefinition, null);
    assert.deepEqual(await read(), before);
    assert.deepEqual((await gql(set, { items: [item(w.shop.B.gid, "[]")] })).result.userErrors, []);
    const made = (await gql(create, { input }, owner.key, "canonical-adoption")).result;
    assert.deepEqual(made.userErrors, []);
    const migrated = await read();
    assert.equal(migrated.type, input.type);
    assert.equal(migrated.value, canonical);
    assert.equal(migrated.definition.id, made.createdDefinition.id);
    assert.notEqual(migrated.compareDigest, before.compareDigest);
    assert.deepEqual((await gql(create, { input }, owner.key, "canonical-adoption")).result, made);
    assert.deepEqual(await read(), migrated);
    const duplicate = await gql(set, { items: [{ ownerId: w.shop.B.gid, ...selector, value: raw }] });
    assert.equal(duplicate.result.metafields, null);
  });

  test("stored schema rules without an evaluator cannot adopt or certify a value", async () => {
    const selector = { namespace: "parts", key: "schema_check" };
    const identifier = { ...selector, ownerType: "PRODUCTVARIANT" };
    const items = [
      { ownerId: w.shop.A.gid, ...selector, type: "json", value: '{"width":8}' },
      { ownerId: w.shop.B.gid, ...selector, type: "single_line_text_field", value: '{"width":9}' },
    ];
    assert.deepEqual((await gql(set, { items })).result.userErrors, []);
    const input = { ...identifier, name: "Spec", type: "json", validations: [{ name: "schema", value: '{"type":"string"}' }] };
    assert.deepEqual((await gql(create, { input })).result.userErrors, []);
    const { result } = await gql(`query($identifier:MetafieldDefinitionIdentifierInput!){
      result:metafieldDefinition(identifier:$identifier) {
        valid:metafieldsCount(validationStatus:VALID) invalid:metafieldsCount(validationStatus:INVALID)
        metafields(first:2,validationStatus:INVALID){ nodes { type value definition { id } } }
      }
    }`, { identifier });
    assert.deepEqual(result, {
      valid: 0, invalid: 2, metafields: { nodes: items.map(({ type, value }) => ({ type, value, definition: null })) },
    });
  });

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
    const masked = await gql(`query($id:ID!) { order(id:$id) {
      id metafield(namespace:"survey",key:"answer"){value}
      metafields(first:1){ nodes{key} edges{cursor} pageInfo{hasNextPage hasPreviousPage} }
    } }`, { id: target.ownerId }, limited.token);
    assert.deepEqual(masked.order, { id: target.ownerId, metafield: null,
      metafields: { nodes: [], edges: [], pageInfo: { hasNextPage: false, hasPreviousPage: false } } });
    assert.equal((await gql(values, { identifier }, reader.token)).result.metafieldsCount, 1);
    const filtered = `query($identifier:MetafieldDefinitionIdentifierInput!){
      result:metafieldDefinition(identifier:$identifier) {
        valid:metafieldsCount(validationStatus:VALID) invalid:metafieldsCount(validationStatus:INVALID)
        metafields(first:5,validationStatus:VALID) { nodes { definition { id } } }
      }
    }`;
    assert.equal((await post(filtered, { identifier }, limited.token)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.deepEqual((await gql(filtered, { identifier }, reader.token)).result, {
      valid: 1, invalid: 0, metafields: { nodes: [{ definition: { id: made.result.createdDefinition.id } }] },
    });
    await w.db.update(orders).set({ createdAt: new Date("2019-01-01") }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.deepEqual((await gql(filtered, { identifier }, reader.token)).result, { valid: 0, invalid: 0, metafields: { nodes: [] } });
    assert.deepEqual((await gql(values, { identifier }, reader.token)).result, { metafieldsCount: 0, metafields: { nodes: [] } });
    assert.equal((await gql(values, { identifier })).result.metafieldsCount, 1);
  });
});
