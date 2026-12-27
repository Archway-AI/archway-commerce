import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { filePlan, manageFiles } from "../content/file-batches.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { customers, files } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";

const fields = `id alt fileStatus fileErrors { code } createdAt updatedAt __typename
  ...on GenericFile { url mimeType } ...on MediaImage { image { url altText } preview { image { url } } originalSource { url fileSize } }`;
const errors = "userErrors { code field message }";
const create = `mutation($files:[FileCreateInput!]!){ result:fileCreate(files:$files){ files { ${fields} } ${errors} } }`;
const update = `mutation($files:[FileUpdateInput!]!){ result:fileUpdate(files:$files){ files { ${fields} } ${errors} } }`;
const remove = `mutation($ids:[ID!]!){ result:fileDelete(fileIds:$ids){ deletedFileIds ${errors} } }`;
const list = `query($q:String,$after:String){ files(first:1,after:$after,query:$q,sortKey:FILENAME) {
  nodes { ${fields} } pageInfo { hasNextPage endCursor } } }`;
const set = `mutation($items:[MetafieldsSetInput!]!){ result:metafieldsSet(metafields:$items){
  metafields { id key owner { __typename ...on Product { id } } } ${errors} } }`;
const read = `query($id:ID!,$after:String){ node(id:$id){ ...on Metafield {
  owner { __typename ...on Product { id } } reference { __typename ...on File { id } }
  references(first:2,after:$after) { nodes { __typename ...on File { id } ...on Product { id } } pageInfo { endCursor hasNextPage } }
} } }`;
const source = (name: string) => "https://cdn.example.test/" + name;

describe("Shop files and Admin metafield targets", () => {
  let shop: MockShop;
  before(async () => { shop = await mockShop("agqlfiles"); });
  after(async () => shop.dropAll());

  async function request(query: string, variables: Record<string, unknown>, token = ADMIN_TOKEN, key = randomUUID()) {
    const res = await shop.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    return await res.json() as { data: Record<string, any>; errors?: { extensions: { code: string } }[] };
  }
  async function gql(...args: Parameters<typeof request>) {
    const result = await request(...args);
    assert.equal(result.errors, undefined, JSON.stringify(result));
    return result.data;
  }

  async function register(name: string) {
    const { result } = await gql(create, { files: [{ originalSource: source(name) }] });
    assert.deepEqual(result.userErrors, []);
    return result.files[0].id as string;
  }

  test("create and retry return stable typed files, duplicate modes, search cursors, atomic rename and stale deletion", async () => {
    const key = randomUUID();
    const payload = { files: [{ originalSource: source("guide-book.pdf"), alt: "Guide" }, { originalSource: source("guide-cover.png") }] };
    const { result } = await gql(create, payload, ADMIN_TOKEN, key);
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual((await gql(create, payload, ADMIN_TOKEN, key)).result, result);
    const [pdf, image] = result.files;
    assert.equal(pdf.url, source("guide-book.pdf"));
    assert.equal(image.preview.image.url, source("guide-cover.png"));
    assert.equal(image.fileStatus, "READY");
    assert.deepEqual(image.originalSource, { url: source("guide-cover.png"), fileSize: null });
    assert.equal((await gql(list, { q: `id:'${pdf.id}'` })).files.nodes[0].id, pdf.id);
    assert.deepEqual((await gql(list, { q: `id:'${pdf.id.replace("GenericFile", "MediaImage")}'` })).files.nodes, []);
    const q = "filename:guide*";
    const first = (await gql(list, { q })).files;
    assert.equal(first.nodes[0].id, pdf.id);
    assert.ok(first.pageInfo.hasNextPage);
    assert.equal((await gql(list, { q, after: first.pageInfo.endCursor })).files.nodes[0].id, image.id);
    const conflict = await gql(create, { files: [{ originalSource: source("guide-book.pdf"), duplicateResolutionMode: "RAISE_ERROR" }] });
    assert.equal(conflict.result.userErrors[0].code, "FILENAME_ALREADY_EXISTS");
    const second = await register("guide-book.pdf");
    assert.notEqual(second, pdf.id);
    const replacement = await gql(create, { files: [{ filename: "guide-book.pdf", originalSource: source("new.pdf"), duplicateResolutionMode: "REPLACE" }] });
    assert.equal(replacement.result.files[0].id, pdf.id);
    assert.equal(replacement.result.files[0].url, source("new.pdf"));
    const failed = await gql(update, { files: [{ id: pdf.id, alt: "No" }, { id: image.id, filename: "image.jpg" }] });
    assert.equal(failed.result.userErrors[0].code, "INVALID_FILENAME_EXTENSION");
    const [row] = await shop.db.select().from(files).where(eq(files.url, source("new.pdf")));
    assert.equal(row.alt, null);
    const { body } = await filePlan(shop.db, shop.orgId, "delete", [{ type: "GenericFile", id: row.id }]);
    const updated = await gql(update, { files: [{ id: pdf.id, alt: "Yes", filename: "revised.pdf" }] });
    assert.equal(updated.result.files[0].alt, "Yes");
    await assert.rejects(withTx(shop.db, (tx) => manageFiles(tx, shop.orgId, body)), /changed since selection/);
    const deletionKey = randomUUID();
    const deleted = await gql(remove, { ids: [pdf.id, second] }, ADMIN_TOKEN, deletionKey);
    assert.deepEqual(deleted.result.deletedFileIds, [pdf.id, second]);
    assert.deepEqual(await gql(remove, { ids: [pdf.id, second] }, ADMIN_TOKEN, deletionKey), deleted);
    assert.equal((await gql(create, payload, ADMIN_TOKEN, key)).result.files[0].alt, "Guide");
  });

  test("one registration batch handles the 250 boundary and checks conflicts inside the batch", async () => {
    const inputs = Array.from({ length: 250 }, (_, index) => ({ originalSource: source(`boundary-${index}.pdf`) }));
    const many = await gql(create, { files: inputs });
    assert.deepEqual(many.result.userErrors, []);
    assert.deepEqual(many.result.files.map((item: any) => item.url), inputs.map((item) => item.originalSource));
    const over = await gql(create, { files: [...inputs, inputs[0]] });
    assert.equal(over.result.userErrors[0].code, "TOO_MANY_ARGUMENTS");
    const conflict = { originalSource: source("duplicate-in-batch.png"), duplicateResolutionMode: "RAISE_ERROR" };
    const failed = await gql(create, { files: [conflict, conflict] });
    assert.equal(failed.result.userErrors[0].code, "FILENAME_ALREADY_EXISTS");
    assert.deepEqual((await gql(list, { q: "filename:duplicate-in-batch*" })).files.nodes, []);
    const race = await Promise.all([gql(create, { files: [conflict] }), gql(create, { files: [conflict] })]);
    assert.equal(race.filter((response) => response.result.files?.length).length, 1);
    assert.deepEqual(race.flatMap((response) => response.result.userErrors.map((error: any) => error.code)), ["FILENAME_ALREADY_EXISTS"]);
  });

  test("metadata and file references supply typed thumbnails until the asset is removed", async () => {
    const id = await register("october.jpg");
    const type = "parity_sample";
    await shop.ok("POST", "/metaobject-definitions", { type, name: "Sample", fieldDefinitions: [
      { key: "swatch", name: "Swatch", type: "color" }, { key: "photo", name: "Photo", type: "file_reference" },
    ] }, 201);
    await shop.ok("POST", "/metaobjects", { type, handle: "october", fields: { swatch: "#AA8822", photo: id } }, 201);
    const readback = `{ metaobjectByHandle(handle:{type:"parity_sample",handle:"october"}) {
      swatch:field(key:"swatch"){ thumbnail { hex file { id } } }
      photo:field(key:"photo"){ definition { key } thumbnail { file { id } hex } reference { ... on MediaImage { id } } }
    } }`;
    const obj = (await gql(readback, {})).metaobjectByHandle;
    assert.deepEqual(obj.swatch.thumbnail, { hex: "#AA8822", file: null });
    assert.deepEqual(obj.photo, { definition: { key: "photo" }, thumbnail: { file: { id }, hex: null }, reference: { id } });
    await gql(remove, { ids: [id] });
    const after = (await gql(readback, {})).metaobjectByHandle;
    assert.equal(after.photo.thumbnail, null);
    assert.equal(after.photo.reference, null);
  });

  test("an encoded source basename and its decoded name follow one duplicate policy", async () => {
    await register("My%20Guide.pdf");
    const files = [{ filename: "My Guide.pdf", originalSource: source("original.pdf"), duplicateResolutionMode: "RAISE_ERROR" }];
    assert.equal((await gql(create, { files })).result.userErrors[0].code, "FILENAME_ALREADY_EXISTS");
    const malformed = await gql(create, { files: [{ originalSource: source("bad%ZZ.pdf") }] });
    assert.equal(malformed.result.userErrors[0].code, "INVALID_FILENAME");
  });

  test("native duplicate basenames allow editing a specific registration without changing its sibling", async () => {
    const ids = [];
    for (const language of ["en", "fr"]) {
      const item = await shop.ok("POST", "/files", { kind: "generic_file", url: source(language + "/manual.pdf") }, 201);
      ids.push(item.gid);
    }
    const { result } = await gql(update, { files: [{ id: ids[0], alt: "English" }] });
    assert.deepEqual(result.userErrors, []);
    assert.equal(result.files[0].alt, "English");
    assert.equal((await gql(list, { q: `id:'${ids[1]}'` })).files.nodes[0].alt, null);
  });

  test("a product reference preserves order across cursors and omits deleted targets", async () => {
    const a = await register("first.jpg");
    const b = await register("second.pdf");
    const c = await register("third.jpg");
    const product = await shop.one("select legacy_id::text from base.cm__products where org_id=$1 order by legacy_id limit 1", [shop.orgId]);
    const ownerId = "gid://shopify/Product/" + product.legacy_id;
    const base = { namespace: "library", ownerId };
    const { result } = await gql(set, { items: [
      { ...base, key: "gallery", type: "list.file_reference", value: JSON.stringify([c, b, a]) },
      { ...base, key: "lead", type: "file_reference", value: b },
      { ...base, key: "related", type: "list.product_reference", value: JSON.stringify([ownerId]) },
    ] });
    assert.deepEqual(result.userErrors, []);
    const [gallery, lead, related] = result.metafields;
    assert.equal(gallery.owner.id, ownerId);
    const one = (await gql(read, { id: lead.id })).node;
    assert.equal(one.reference.id, b);
    assert.equal(one.references, null);
    const page = (await gql(read, { id: gallery.id })).node;
    assert.equal(page.reference, null);
    assert.deepEqual(page.references.nodes.map((node: any) => node.id), [c, b]);
    assert.equal((await gql(read, { id: gallery.id, after: page.references.pageInfo.endCursor })).node.references.nodes[0].id, a);
    assert.equal((await gql(read, { id: related.id })).node.references.nodes[0].id, ownerId);
    const byKeys = await gql(`query($id:ID!){ product(id:$id) { metafields(first:5, keys:["library.gallery","library.related"]) { nodes { key } } } }`, { id: ownerId });
    assert.deepEqual(byKeys.product.metafields.nodes.map((n: any) => n.key).sort(), ["gallery", "related"]);
    await gql(remove, { ids: [b] });
    assert.equal((await gql(read, { id: lead.id })).node.reference, null);
    assert.deepEqual((await gql(read, { id: gallery.id })).node.references.nodes.map((n: any) => n.id), [c, a]);
  });

  test("app scopes distinguish file reads from merchant product data and isolate a second shop", async () => {
    const { db, orgId } = shop;
    const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Install" });
    const install = (title: string, scopes: string[]) => withTx(db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const result = await installApp(tx, orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
      return result.token!.token;
    });
    const reader = await install("Files", ["read_files"]);
    const catalog = await install("Product reader", ["read_products"]);
    const id = await register("private.png");
    const get = `query($id:ID!){node(id:$id){ ...on File { ${fields} } }}`;
    assert.equal((await gql(get, { id }, reader)).node.id, id);
    assert.equal((await gql(get, { id }, catalog)).node, null);
    assert.equal((await request(list, {}, catalog)).errors?.[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await request(remove, { ids: [id] }, reader)).errors?.[0].extensions.code, "ACCESS_DENIED");
    const other = await seedShop(db);
    const outsider = await createKey(db, { orgId: other.orgId, kind: "person", role: "owner", display: "Outside" });
    assert.equal((await gql(get, { id }, outsider.key)).node, null);
    assert.deepEqual((await gql(list, { q: "filename:private*" }, outsider.key)).files.nodes, []);
    assert.deepEqual((await gql(list, { q: `id:'${id}'` }, outsider.key)).files.nodes, []);
    assert.equal((await gql(list, { q: "filename:private*" }, reader)).files.nodes[0].id, id);
    assert.equal((await gql(remove, { ids: [id] }, outsider.key)).result.userErrors[0].code, "FILE_DOES_NOT_EXIST");
    assert.equal((await gql(get, { id }, reader)).node.id, id);
  });

  test("customer erasure hides merchant metafields on direct and nested reads", async () => {
    const orgId = shop.orgId;
    const id = randomUUID();
    await shop.db.insert(customers).values({ orgId, id, legacyId: 941976n, email: "customer@example.test" });
    const ownerId = "gid://shopify/Customer/941976";
    await shop.ok("PUT", "/metafields", { metafields: [{
      ownerType: "CUSTOMER", ownerId: id, namespace: "profile", key: "pref", type: "single_line_text_field", value: "hidden",
    }] });
    const customer = `query($id:ID!){customer(id:$id){
      metafield(namespace:"profile",key:"pref"){id} metafields(first:3){nodes{value}} }}`;
    const before = (await gql(customer, { id: ownerId })).customer.metafield;
    assert.ok(before.id);
    await shop.db.update(customers).set({ redactedAt: new Date() }).where(eq(customers.id, id));
    const after = (await gql(customer, { id: ownerId })).customer;
    assert.equal(after?.metafield ?? null, null);
    assert.deepEqual(after?.metafields.nodes ?? [], []);
    assert.equal((await gql(read, { id: before.id })).node, null);
  });
});
