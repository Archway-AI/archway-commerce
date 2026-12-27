import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govRequests, metaobjectDefinitions, metaobjects } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const errorSelection = "userErrors { field code message }";
const entry = "id type handle displayName values capabilities { publishable { status } } fields { key type value jsonValue }";
const definition = `id name type metaobjectsCount access { storefront } capabilities { publishable { enabled } }
  fieldDefinitions { key name type { name category supportsDefinitionMigrations supportedValidations { name type } }
    description required validations { name type value } }`;
const define = `mutation ($input: MetaobjectDefinitionCreateInput!) {
  result: metaobjectDefinitionCreate(definition: $input) { metaobjectDefinition { ${definition} } ${errorSelection} }
}`;
const create = `mutation ($input: MetaobjectCreateInput!) {
  result: metaobjectCreate(metaobject: $input) { metaobject { ${entry} } ${errorSelection} }
}`;
const update = `mutation ($id: ID!, $input: MetaobjectUpdateInput!) {
  result: metaobjectUpdate(id: $id, metaobject: $input) { metaobject { ${entry} } ${errorSelection} }
}`;
const upsert = `mutation ($handle: MetaobjectHandleInput!, $input: MetaobjectUpsertInput, $values: JSON) {
  result: metaobjectUpsert(handle: $handle, metaobject: $input, values: $values) { metaobject { ${entry} } ${errorSelection} }
}`;
const remove = `mutation ($id: ID!) { result: metaobjectDelete(id: $id) { deletedId ${errorSelection} } }`;

describe("Admin GraphQL merchant metaobjects", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlobjects", { adminBucketSize: 10000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  const post = async (query: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  };
  const gql = async (query: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const inputFor = (type: string) => ({
    type, name: "Preferences", displayNameKey: "label",
    fieldDefinitions: [
      { key: "label", type: "single_line_text_field", required: true, validations: [{ name: "min", value: "2" }] },
      { key: "enabled", type: "boolean" }, { key: "config", type: "json" },
    ],
  });

  test("definition lookups, additive edits, idempotent retries and deletion", async () => {
    const type = "portal_options";
    const made = (await gql(define, { input: inputFor(type) })).result;
    assert.deepEqual(made.userErrors, []);
    const def = made.metaobjectDefinition;
    assert.equal(def.access.storefront, "NONE");
    assert.equal(def.capabilities.publishable.enabled, false);
    assert.deepEqual(def.fieldDefinitions[0], {
      key: "label", name: "label", required: true, description: null, validations: [{ name: "min", type: "number_integer", value: "2" }],
      type: { name: "single_line_text_field", category: "TEXT", supportsDefinitionMigrations: true, supportedValidations: [
        { name: "min", type: "number_integer" }, { name: "max", type: "number_integer" },
        { name: "regex", type: "single_line_text_field" }, { name: "choices", type: "list.single_line_text_field" },
      ] },
    });
    const id = def.id;
    const read = await gql(`query ($type: String!, $id: ID!) {
      byType: metaobjectDefinitionByType(type: $type) { ${definition} }
      byId: metaobjectDefinition(id: $id) { ${definition} }
      viaNode: node(id: $id) { ... on MetaobjectDefinition { ${definition} } }
      metaobjectDefinitions(first: 10) { nodes { id } }
    }`, { id, type });
    for (const field of ["byType", "byId", "viaNode"]) assert.deepEqual(read[field], def);
    assert.ok(read.metaobjectDefinitions.nodes.some((row: Json) => row.id === id));

    const edit = `mutation ($id: ID!, $input: MetaobjectDefinitionUpdateInput!) {
      result: metaobjectDefinitionUpdate(id: $id, definition: $input) { metaobjectDefinition { ${definition} } ${errorSelection} }
    }`;
    const ops = { id, input: { fieldDefinitions: [
      { update: { key: "label", description: "Visible name" } }, { create: { key: "limit", type: "number_integer" } },
    ] } };
    const edited = (await gql(edit, ops, ADMIN_TOKEN, "edit-definition")).result;
    assert.deepEqual(edited.userErrors, []);
    assert.equal(edited.metaobjectDefinition.fieldDefinitions.length, 4);
    assert.deepEqual(edited.metaobjectDefinition.fieldDefinitions[0], { ...def.fieldDefinitions[0], description: "Visible name" });
    assert.deepEqual((await gql(edit, ops, ADMIN_TOKEN, "edit-definition")).result, edited);
    const duplicate = (await gql(edit, ops)).result;
    assert.equal(duplicate.userErrors[0].code, "OBJECT_FIELD_TAKEN");
    const deleted = await gql(`mutation ($id: ID!) { result: metaobjectDefinitionDelete(id: $id) { deletedId ${errorSelection} } }`, { id });
    assert.deepEqual(deleted.result, { deletedId: id, userErrors: [] });
  });

  test("field filters follow the definition across creation, edits, pagination and existing entries", async () => {
    const type = "featured_author";
    const enabled = { adminFilterable: { enabled: true } };
    const flags = "capabilities { adminFilterable { eligible enabled } }";
    const fields = "id fieldDefinitions { key " + flags + " }";
    const make = `mutation ($input: MetaobjectDefinitionCreateInput!) {
      metaobjectDefinitionCreate(definition:$input) { metaobjectDefinition { ${fields} } ${errorSelection} }
    }`;
    const edit = `mutation ($id:ID!, $input: MetaobjectDefinitionUpdateInput!) {
      metaobjectDefinitionUpdate(id:$id,definition:$input) { metaobjectDefinition { ${fields} } ${errorSelection} }
    }`;
    const fieldDefinitions = [
      { key: "full_name", type: "single_line_text_field", capabilities: enabled },
      { key: "first_published", type: "number_integer", capabilities: enabled },
      { key: "rating", type: "number_decimal", capabilities: enabled },
      { key: "genres", type: "list.single_line_text_field", capabilities: enabled },
      { key: "on_sale", type: "boolean" },
      { key: "notes", type: "json" },
    ];
    const made = (await gql(make, { input: { type, fieldDefinitions } })).metaobjectDefinitionCreate;
    assert.deepEqual(made.userErrors, []);
    const { id, fieldDefinitions: definitions } = made.metaobjectDefinition;
    const active = { eligible: true, enabled: true };
    const off = { eligible: true, enabled: false };
    assert.deepEqual(definitions.map((f: Json) => f.capabilities.adminFilterable),
      [active, active, active, active, off, { eligible: false, enabled: false }]);

    for (const [handle, values] of [
      ["austen", { full_name: "Jane Austen", first_published: 1811, rating: 9.5, genres: ["Comedy", "Romance"], on_sale: false }],
      ["doe", { full_name: "Jane Doe", first_published: 2020, rating: 10.2, genres: ["Mystery"], on_sale: true }],
      ["anonymous", { full_name: "Anonymous" }],
    ] as const) {
      const result = (await gql(create, { input: { type, handle, values } })).result;
      assert.deepEqual(result.userErrors, []);
    }
    const search = `query ($query:String!, $after:String, $first:Int!) {
      metaobjects(type:"featured_author", first:$first, query:$query, after:$after) {
        nodes { handle field(key:"on_sale") { definition { ${flags} } } }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    const page = async (query: string, first = 10, after?: string) => (await gql(search, { query, first, after })).metaobjects;
    const handles = async (query: string) => (await page(query)).nodes.map((row: Json) => row.handle);
    assert.deepEqual(await handles("fields.on_sale:true"), []);
    assert.deepEqual(await handles("fields.unknown:*"), []);
    assert.deepEqual(await handles("fields.first_published:<=1900"), ["austen"]);
    assert.deepEqual(await handles("fields.first_published:>invalid"), []);
    assert.deepEqual(await handles("fields.genres:romance AND fields.rating:<10"), ["austen"]);
    assert.deepEqual(await handles("fields.rating:>=10"), ["doe"]);
    assert.deepEqual(await handles('fields.full_name:"Jane Doe"'), ["doe"]);
    const first = await page("fields.full_name:Jane*", 1);
    assert.equal(first.nodes[0].handle, "austen");
    assert.equal(first.pageInfo.hasNextPage, true);
    const next = await page("fields.full_name:Jane*", 1, first.pageInfo.endCursor);
    assert.equal(next.nodes[0].handle, "doe");
    assert.equal(next.pageInfo.hasNextPage, false);

    const change = async (...updates: Json[]) => (await gql(edit, {
      id, input: { fieldDefinitions: updates.map((update) => ({ update })) },
    })).metaobjectDefinitionUpdate;
    const invalid = await change({ key: "on_sale", capabilities: enabled }, { key: "notes", capabilities: enabled });
    assert.equal(invalid.userErrors[0].code, "FIELD_TYPE_INVALID");
    assert.deepEqual(invalid.userErrors[0].field, ["definition", "fieldDefinitions", "1", "update", "capabilities", "adminFilterable", "enabled"]);
    assert.deepEqual(await handles("fields.on_sale:true"), []);
    const edited = await change({ key: "on_sale", capabilities: enabled }, { key: "full_name", description: "Pen name" });
    assert.deepEqual(edited.userErrors, []);
    assert.deepEqual(edited.metaobjectDefinition.fieldDefinitions[0].capabilities.adminFilterable, active);
    assert.deepEqual(await handles("fields.on_sale:false"), ["austen"]);
    assert.deepEqual(await handles("fields.on_sale:*"), ["austen", "doe"]);
    const filtered = await page("fields.on_sale:true AND fields.full_name:Jane*");
    assert.deepEqual(filtered.nodes, [{ handle: "doe", field: { definition: { capabilities: { adminFilterable: active } } } }]);
    // The settings form submits all fields on a rename but omits filter configuration.
    const list = await w.admin("/metaobject-definitions", {}, "GET");
    const saved = (await list.json() as Json).definitions.find((d: Json) => d.gid === id);
    const rename = await w.admin(`/metaobject-definitions/${saved.id}`, {
      expectedVersion: saved.version, name: "Authors",
      fieldDefinitions: saved.fieldDefinitions.map(({ key, type, name }: Json) => ({ key, type, name })),
    }, "PATCH");
    assert.equal(rename.status, 200, await rename.text());
    assert.deepEqual(await handles("fields.on_sale:true AND fields.full_name:Jane*"), ["doe"]);
    const disabled = await change({ key: "on_sale", capabilities: { adminFilterable: { enabled: false } } });
    assert.deepEqual(disabled.userErrors, []);
    assert.deepEqual(await handles("fields.on_sale:true"), []);
    assert.deepEqual((await page("handle:doe")).nodes[0].field.definition.capabilities.adminFilterable, off);
  });

  test("typed filters preserve large integers, list membership and UTC dates", async () => {
    const type = "book_launch";
    const fieldDefinitions = Object.entries({
      code: "number_integer", tags: "list.single_line_text_field", birthday: "date", starts: "date_time",
      accent: "color", landing: "url", blurb: "multi_line_text_field",
    }).map(([key, type]) => ({ key, type, capabilities: { adminFilterable: { enabled: true } } }));
    assert.deepEqual((await gql(define, { input: { type, fieldDefinitions } })).result.userErrors, []);
    const insert = async (handle: string, values: Record<string, string>) => {
      const fields = Object.entries(values).map(([key, value]) => ({ key, value }));
      const saved = (await gql(create, { input: { type, handle, fields } })).result;
      assert.deepEqual(saved.userErrors, []);
    };
    await insert("east", {
      code: "999999999999999998", tags: '["Spring","Adventure"]', birthday: "2024-02-29",
      starts: "2026-10-01T01:30:00+02:00", accent: "#101ABC", landing: "https://example.org/books", blurb: "Hello\nSpring",
    });
    await insert("west", { code: "999999999999999999", tags: "[]", birthday: "2024-03-01", starts: "2026-10-01T00:00:00" });
    const find = async (query: string) => {
      const data = await gql(`query ($type:String!, $query:String!) {
        metaobjects(first:10, type:$type, query:$query) { nodes { handle } }
      }`, { type, query });
      return data.metaobjects.nodes.map((m: Json) => m.handle);
    };
    assert.deepEqual(await find("fields.code:>999999999999999998"), ["west"]);
    assert.deepEqual(await find("fields.tags:*"), ["east"]);
    assert.deepEqual(await find("fields.tags:Adv*"), ["east"]);
    assert.deepEqual(await find("fields.birthday:<2024-03-01"), ["east"]);
    assert.deepEqual(await find("fields.birthday:<=2024-02-31"), []);
    assert.deepEqual(await find("fields.starts:0000-01-01"), []);
    assert.deepEqual(await find("fields.starts:0001-01-01T00:00:01+03:00"), []);
    assert.deepEqual(await find("fields.starts:2026-09-30"), ["east"]);
    assert.deepEqual(await find("fields.starts:>=2026-10-01T00:00:00Z"), ["west"]);
    assert.deepEqual(await find('fields.accent:#101abc AND fields.landing:"https://example.org/books"'), ["east"]);
    assert.deepEqual(await find("fields.blurb:Spr*"), ["east"]);
  });

  test("draft visibility, field patches, full JSON replacement, SQL pages, upserts and deletion", async () => {
    const type = "portal_cards";
    const handle = { type, handle: "early" };
    const made = (await gql(define, { input: { ...inputFor(type), capabilities: { publishable: { enabled: true } } } })).result;
    assert.deepEqual(made.userErrors, []);
    const input = { ...handle, values: { label: "Alpha", enabled: false, config: { picks: [1, 2] } }, capabilities: { publishable: { status: "DRAFT" } } };
    const created = (await gql(create, { input }, ADMIN_TOKEN, "create-card")).result;
    assert.deepEqual(created.userErrors, []);
    assert.deepEqual(created.metaobject.values, input.values);
    assert.equal(created.metaobject.capabilities.publishable.status, "DRAFT");
    assert.deepEqual((await gql(create, { input }, ADMIN_TOKEN, "create-card")).result, created);
    const id = created.metaobject.id;
    const read = await gql(`query ($id: ID!, $handle: MetaobjectHandleInput!) {
      byHandle: metaobjectByHandle(handle: $handle) { ${entry} }
      byId: metaobject(id: $id) { ${entry} }
      viaNode: node(id: $id) { ... on Metaobject { ${entry} } }
      card: metaobject(id: $id) { flag: field(key: "enabled") { value jsonValue } absent: field(key: "unknown") { key } }
    }`, { id, handle });
    for (const field of ["byHandle", "byId", "viaNode"]) assert.deepEqual(read[field], created.metaobject);
    assert.deepEqual(read.card, { flag: { value: "false", jsonValue: false }, absent: null });
    const patch = { id, input: { fields: [{ key: "enabled", value: "true" }] } };
    const patched = (await gql(update, patch, ADMIN_TOKEN, "patch-card")).result;
    assert.deepEqual(patched.metaobject.values, { ...input.values, enabled: true });
    assert.deepEqual((await gql(update, patch, ADMIN_TOKEN, "patch-card")).result, patched);
    const replaced = (await gql(upsert, { handle, values: { label: "Beta" } })).result;
    assert.equal(replaced.metaobject.id, id);
    assert.deepEqual(replaced.metaobject.values, { label: "Beta" });
    assert.deepEqual((await gql(update, { id, input: { values: { label: "Beta", enabled: false } } })).result.metaobject.values, { label: "Beta", enabled: false });
    const other = (await gql(upsert, { handle: { type, handle: "later" }, input: { fields: [{ key: "label", value: "Gamma" }] } })).result;
    assert.deepEqual(other.userErrors, []);
    const list = `query ($type: String!, $after: String, $query: String) {
      metaobjects(type: $type, first: 1, sortKey: "display_name", reverse: true, after: $after, query: $query) {
        edges { node { id } } pageInfo { hasNextPage endCursor }
      }
      metaobjectDefinitionByType(type: $type) { metaobjectsCount }
    }`;
    const first = await gql(list, { type });
    assert.equal(first.metaobjectDefinitionByType.metaobjectsCount, 2);
    assert.equal(first.metaobjects.edges[0].node.id, other.metaobject.id);
    assert.equal(first.metaobjects.pageInfo.hasNextPage, true);
    const second = await gql(list, { type, after: first.metaobjects.pageInfo.endCursor });
    assert.equal(second.metaobjects.edges[0].node.id, id);
    assert.equal(second.metaobjects.pageInfo.hasNextPage, false);
    assert.equal((await gql(list, { type, query: "handle:early" })).metaobjects.edges[0].node.id, id);
    assert.equal((await gql(update, { id, input: { values: { label: "X" } } })).result.userErrors[0].code, "INVALID_VALUE");
    assert.equal((await gql(upsert, { handle, input: {}, values: {} })).result.userErrors[0].code, "INVALID");
    const removed = (await gql(remove, { id }, ADMIN_TOKEN, "remove-card")).result;
    assert.deepEqual(removed, { deletedId: id, userErrors: [] });
    assert.deepEqual((await gql(remove, { id }, ADMIN_TOKEN, "remove-card")).result, removed);
    assert.equal((await gql(list, { type, query: "handle:early" })).metaobjects.edges.length, 0);
  });

  test("shop isolation, app scopes, reserved definitions and approval gates", async () => {
    const type = "portal_labels";
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Install" });
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const result = await installApp(tx, orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
      return result.token!.token;
    });
    const entries = await install("Entries", ["write_metaobjects"]);
    const definitions = await install("Definitions", ["write_metaobject_definitions"]);
    assert.equal((await post(define, { input: inputFor(type) }, entries)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.deepEqual((await gql(define, { input: inputFor(type) }, definitions)).result.userErrors, []);
    const fieldAccess = `query($type:String!) { metaobjectDefinitionByType(type:$type) {
      fieldDefinitions { capabilities { adminFilterable { enabled eligible } } }
    } }`;
    assert.equal((await post(fieldAccess, { type }, entries)).errors[0].extensions.code, "ACCESS_DENIED");
    const read = (await gql(fieldAccess, { type }, definitions)).metaobjectDefinitionByType;
    assert.deepEqual(read.fieldDefinitions[0].capabilities.adminFilterable, { eligible: true, enabled: false });
    const input = { type, handle: "name", values: { label: "My label" } };
    assert.equal((await post(create, { input }, definitions)).errors[0].extensions.code, "ACCESS_DENIED");
    const disabled = await gql(create, { input: { ...input, capabilities: { publishable: { status: "ACTIVE" } } } }, entries);
    assert.equal(disabled.result.userErrors[0].code, "CAPABILITY_NOT_ENABLED");
    const created = (await gql(create, { input }, entries)).result;
    assert.deepEqual(created.userErrors, []);
    const id = created.metaobject.id;
    const nested = `query($id:ID!) { metaobject(id:$id) {
      field(key:"label") { definition { capabilities { adminFilterable { enabled } } } }
    } }`;
    assert.equal((await post(nested, { id }, entries)).errors[0].extensions.code, "ACCESS_DENIED");
    const other = await seedShop(w.t.db);
    const outsider = (await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    const query = `query ($id: ID!, $type: String!) {
      metaobject(id: $id) { id } metaobjectDefinitionByType(type: $type) { id } metaobjects(type: $type, first: 5) { nodes { id } }
    }`;
    const empty = { metaobject: null, metaobjectDefinitionByType: null, metaobjects: { nodes: [] } };
    assert.deepEqual(await gql(query, { id, type }, outsider), empty);
    assert.equal((await gql(remove, { id }, outsider)).result.userErrors[0].code, "RECORD_NOT_FOUND");
    assert.equal((await gql(remove, { id }, entries)).result.userErrors[0].code, "PENDING_APPROVAL");
    const [stored] = await w.t.db.select().from(metaobjects).where(and(eq(metaobjects.orgId, orgId), eq(metaobjects.handle, input.handle)));
    assert.ok(stored);
    for (const reserved of ["$app:labels", "app--123--labels", "section_hero"]) {
      assert.equal((await gql(define, { input: inputFor(reserved) }, definitions)).result.userErrors[0].code, "RESERVED_NAME");
    }
    const privateType = "app--123--labels";
    await w.t.db.update(metaobjectDefinitions).set({ type: privateType }).where(eq(metaobjectDefinitions.id, stored.definitionId));
    assert.deepEqual(await gql(query, { id, type: privateType }), empty);
    const before = await w.t.db.select().from(govRequests);
    assert.equal((await gql(update, { id, input: { handle: "other" } }, entries)).result.userErrors[0].code, "RECORD_NOT_FOUND");
    assert.equal((await w.t.db.select().from(govRequests)).length, before.length);
  });
});
