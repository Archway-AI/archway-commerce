// Metafields, metaobjects, files and the brand through the real app: what an operator defines and sets with the admin API is what the
// storefront reads, in Shopify's shapes, and only what the definitions allow.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { mockShop } from "./test-support.ts";
import type { MockShop } from "./test-support.ts";

let s: MockShop;
let product: { id: string; legacy_id: string; handle: string };
let other: { legacy_id: string; handle: string };
let variant: { id: string; legacy_id: string };
let file: { gid: string; id: string };

before(async () => {
  s = await mockShop("cdata");
  variant = await s.one("select v.id, v.legacy_id::text from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id and p.combined_listing_parent_id is null order by v.legacy_id limit 1");
  product = await s.one("select p.id, p.legacy_id::text, p.handle from base.cm__products p join base.cm__variants v on v.product_id = p.id where v.id = $1", [variant.id]);
  other = await s.one("select legacy_id::text, handle from base.cm__products where id <> $1 order by legacy_id limit 1", [product.id]);
  file = await s.ok("POST", "/files", { kind: "image", url: "https://cdn.example.com/swatch-red.png", alt: "Red swatch", width: 64, height: 64 }, 201);
});
after(async () => { await s.dropAll(); });

const PRODUCT_Q = `query ($handle: String!) { product(handle: $handle) {
  material: metafield(namespace: "custom", key: "material") { __typename id namespace key type value list description createdAt updatedAt parentResource { __typename ... on Product { handle } } reference { __typename } }
  nothing: metafield(namespace: "custom", key: "nothing") { value }
  secret: metafield(namespace: "custom", key: "secret") { value }
  noNamespace: metafield(key: "material") { value }
  many: metafields(identifiers: [{ namespace: "custom", key: "material" }, { namespace: "custom", key: "nothing" }, { namespace: "custom", key: "care" }, { namespace: "custom", key: "secret" }]) { key value type list }
  related: metafield(namespace: "custom", key: "related") { type list reference { __typename } references(first: 5) { nodes { __typename ... on Product { handle } } pageInfo { hasNextPage } } }
  hero: metafield(namespace: "custom", key: "hero") { reference { __typename ... on MediaImage { id alt image { url width } } } references(first: 1) { nodes { __typename } } }
  variants(first: 1) { nodes { size: metafield(namespace: "custom", key: "fit") { value } } }
} }`;

describe("metafields", () => {
  test("definitions and values written through the admin API are what a product reads", async () => {
    const defs: [string, string, string, Record<string, unknown>?][] = [
      ["material", "single_line_text_field", "Material"], ["care", "list.single_line_text_field", "Care"], ["related", "list.product_reference", "Related"],
      ["hero", "file_reference", "Hero"], ["secret", "single_line_text_field", "Secret", { storefrontAccess: false }],
    ];
    for (const [key, type, name, extra] of defs) await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "custom", key, name, type, description: `${name} field`, ...extra }, 201);
    await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCTVARIANT", namespace: "custom", key: "fit", name: "Fit", type: "single_line_text_field" }, 201);
    const set = await s.ok("PUT", "/metafields", { metafields: [
      { ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "material", value: "Organic cotton" },
      { ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "care", value: '["Cold wash","Line dry"]' },
      { ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "related", value: `["gid://shopify/Product/${other.legacy_id}"]` },
      { ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "hero", value: file.gid },
      { ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "secret", value: "hidden" },
      { ownerType: "PRODUCTVARIANT", ownerId: variant.id, namespace: "custom", key: "fit", value: "Relaxed" },
    ] });
    assert.equal(set.metafields.length, 6);

    const r = await s.gql(PRODUCT_Q, { handle: product.handle });
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    const p = r.data.product;
    assert.match(p.material.id, /^gid:\/\/shopify\/Metafield\/\d+$/);
    assert.deepEqual({ ...p.material, id: undefined, createdAt: undefined, updatedAt: undefined }, {
      __typename: "Metafield", id: undefined, namespace: "custom", key: "material", type: "single_line_text_field", value: "Organic cotton", list: false, description: "Material field",
      createdAt: undefined, updatedAt: undefined, parentResource: { __typename: "Product", handle: product.handle }, reference: null,
    });
    assert.match(p.material.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(p.nothing, null, "a metafield nobody set is null");
    assert.equal(p.secret, null, "a definition without storefront access hides its values");
    assert.equal(p.noNamespace, null);
    assert.deepEqual(p.many, [
      { key: "material", value: "Organic cotton", type: "single_line_text_field", list: false }, null,
      { key: "care", value: '["Cold wash","Line dry"]', type: "list.single_line_text_field", list: true }, null,
    ]);
    assert.deepEqual(p.related, { type: "list.product_reference", list: true, reference: null, references: { nodes: [{ __typename: "Product", handle: other.handle }], pageInfo: { hasNextPage: false } } });
    assert.deepEqual(p.hero, { reference: { __typename: "MediaImage", id: file.gid, alt: "Red swatch", image: { url: "https://cdn.example.com/swatch-red.png", width: 64 } }, references: null });
    assert.deepEqual(p.variants.nodes[0].size, { value: "Relaxed" });
    const topics = await s.topics();
    assert.ok(topics.includes("metafield_definitions/create"));
    assert.ok(topics.includes("products/update"), "a product's metafield change refreshes its storefront page");
  });

  test("every other resource with metafields is readable the same way", async () => {
    await s.ok("POST", "/metafield-definitions", { ownerType: "SHOP", namespace: "custom", key: "tagline", name: "Tagline", type: "single_line_text_field" }, 201);
    await s.ok("POST", "/metafield-definitions", { ownerType: "COLLECTION", namespace: "custom", key: "blurb", name: "Blurb", type: "multi_line_text_field" }, 201);
    const c = await s.one<{ id: string; handle: string }>("select id, handle from base.cm__collections limit 1");
    await s.ok("PUT", "/metafields", { metafields: [
      { ownerType: "SHOP", ownerId: s.orgId, namespace: "custom", key: "tagline", value: "Made to last" },
      { ownerType: "COLLECTION", ownerId: c.id, namespace: "custom", key: "blurb", value: "Line one\nLine two" },
    ] });
    const r = await s.gql(`query ($h: String!) { shop { metafield(namespace: "custom", key: "tagline") { value parentResource { __typename } } } collection(handle: $h) { metafield(namespace: "custom", key: "blurb") { value type } } }`, { h: c.handle });
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    assert.deepEqual(r.data.shop.metafield, { value: "Made to last", parentResource: { __typename: "Shop" } });
    assert.deepEqual(r.data.collection.metafield, { value: "Line one\nLine two", type: "multi_line_text_field" });
    assert.ok((await s.topics()).includes("collections/update"));
  });

  test("a list of products each reading metafields costs a fixed number of statements", async () => {
    const r = await s.gql(`{ products(first: 20) { nodes { m: metafield(namespace: "custom", key: "material") { value } c: metafield(namespace: "custom", key: "care") { value } } } }`);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    assert.equal(r.data.products.nodes.length, 20);
    const base = (await s.gql(`{ products(first: 20) { nodes { handle } } }`)).statements;
    assert.ok(r.statements <= base + 2, `${r.statements} statements against ${base} for the plain list`);
  });

  test("writes are checked: types, values, owners, references", async () => {
    const put = (m: object) => s.admin("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", ...m }] });
    assert.equal((await put({ key: "material", type: "number_integer", value: "5" })).status, 400, "the definition fixes the type");
    assert.equal((await put({ key: "related", value: '["gid://shopify/Product/999999"]' })).status, 400, "a reference must exist");
    assert.equal((await put({ key: "related", value: '["gid://shopify/Collection/1"]' })).status, 400, "a reference must be of the right kind");
    assert.equal((await put({ key: "care", value: "not a list" })).status, 400);
    assert.equal((await put({ key: "loose", value: "1" })).status, 400, "no definition and no type");
    assert.equal((await put({ key: "loose_n", type: "number_integer", value: "1.5" })).status, 400);
    assert.equal((await put({ key: "loose_b", type: "boolean", value: "yes" })).status, 400);
    assert.equal((await put({ key: "loose_c", type: "color", value: "red" })).status, 400);
    assert.equal((await put({ key: "loose_d", type: "date", value: "2026-02-30" })).status, 400);
    assert.equal((await put({ key: "loose_j", type: "json", value: "{" })).status, 400);
    assert.equal((await s.admin("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: "00000000-0000-4000-8000-000000000000", namespace: "custom", key: "material", value: "x" }] })).status, 400);
    assert.equal((await s.admin("PUT", "/metafields", { metafields: [] })).status, 400);
    assert.equal((await s.admin("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "material", value: "x" }] }, null)).status, 401);
    // values without a definition are stored but not shown
    await s.ok("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "undefined_key", type: "number_integer", value: "7" }] });
    const r = await s.gql(`query ($h: String!) { product(handle: $h) { metafield(namespace: "custom", key: "undefined_key") { value } } }`, { h: product.handle });
    assert.equal(r.data.product.metafield, null);
  });

  test("typed values round trip, and a value can be removed", async () => {
    const owner = { ownerType: "PRODUCT", ownerId: product.id, namespace: "specs" };
    const values: [string, string, string][] = [
      ["num", "number_integer", "42"], ["dec", "number_decimal", "3.14"], ["flag", "boolean", "true"], ["day", "date", "2026-12-01"], ["moment", "date_time", "2026-12-01T10:00:00Z"],
      ["link", "url", "https://example.com/a"], ["tint", "color", "#FF8800"], ["blob", "json", '{"a":[1,2]}'], ["mass", "weight", '{"value":1.5,"unit":"KILOGRAMS"}'],
      ["cost", "money", '{"amount":"5.0","currency_code":"USD"}'], ["story", "rich_text_field", '{"type":"root","children":[{"type":"paragraph","children":[{"type":"text","value":"Hi"}]}]}'],
      ["nums", "list.number_integer", '["1","2"]'], ["masses", "list.weight", '[{"value":1,"unit":"GRAMS"}]'], ["links", "list.url", '["https://a.example","https://b.example"]'],
    ];
    for (const [key, type] of values) await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "specs", key, name: key, type }, 201);
    await s.ok("PUT", "/metafields", { metafields: values.map(([key, , value]) => ({ ...owner, key, value })) });
    const r = await s.gql(`query ($h: String!) { product(handle: $h) { metafields(identifiers: [${values.map(([k]) => `{ namespace: "specs", key: "${k}" }`).join(",")}]) { key type value } } }`, { h: product.handle });
    assert.deepEqual(r.data.product.metafields.map((m: any) => [m.key, m.type, m.value]), values);
    await s.ok("DELETE", "/metafields", { metafields: [{ ...owner, key: "num" }] });
    const again = await s.gql(`query ($h: String!) { product(handle: $h) { metafield(namespace: "specs", key: "num") { value } } }`, { h: product.handle });
    assert.equal(again.data.product.metafield, null);
  });

  test("a definition can be changed but not retyped; deleting it hides its values", async () => {
    const { definitions } = await s.ok("GET", "/metafield-definitions");
    const d = definitions.find((x: any) => x.key === "material");
    assert.equal((await s.admin("PATCH", `/metafield-definitions/${d.id}`, { expectedVersion: d.version, type: "number_integer" })).status, 400);
    await s.ok("PATCH", `/metafield-definitions/${d.id}`, { expectedVersion: d.version, description: "What it is made of" });
    assert.equal((await s.admin("PATCH", `/metafield-definitions/${d.id}`, { expectedVersion: d.version, name: "X" })).status, 409);
    await s.ok("DELETE", `/metafield-definitions/${d.id}`, { expectedVersion: d.version + 1 });
    const r = await s.gql(`query ($h: String!) { product(handle: $h) { metafield(namespace: "custom", key: "material") { value } } }`, { h: product.handle });
    assert.equal(r.data.product.metafield, null);
  });
});

const SWATCHES = `query ($type: String!, $first: Int) { metaobjects(type: $type, first: $first) { nodes { id handle type updatedAt
  name: field(key: "name") { key type value } color: field(key: "color") { value }
  image: field(key: "image") { reference { __typename ... on MediaImage { image { url } } } }
  fields { key type value } }
  edges { cursor } pageInfo { hasNextPage } } }`;

describe("metaobjects", () => {
  test("a definition and its entries are read through metaobjects and metaobject", async () => {
    await s.ok("POST", "/metaobject-definitions", { type: "swatch", name: "Swatch", displayNameKey: "name", fieldDefinitions: [
      { key: "name", name: "Name", type: "single_line_text_field", required: true }, { key: "color", name: "Colour", type: "color" }, { key: "image", name: "Image", type: "file_reference" },
      { key: "products", name: "Products", type: "list.product_reference" },
    ] }, 201);
    const make = (handle: string, fields: Record<string, string>, extra: object = {}) => s.ok("POST", "/metaobjects", { type: "swatch", handle, fields, ...extra }, 201);
    await make("red", { name: "Red", color: "#FF0000", image: file.gid, products: `["gid://shopify/Product/${product.legacy_id}"]` });
    await make("blue", { name: "Blue", color: "#0000FF" });
    await make("hidden", { name: "Hidden" }, { status: "draft" });
    const r = await s.gql(SWATCHES, { type: "swatch", first: 10 });
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    const nodes = r.data.metaobjects.nodes;
    assert.deepEqual(nodes.map((n: any) => n.handle), ["red", "blue"], "drafts stay off the storefront");
    assert.match(nodes[0].id, /^gid:\/\/shopify\/Metaobject\/\d+$/);
    assert.equal(nodes[0].type, "swatch");
    assert.deepEqual(nodes[0].name, { key: "name", type: "single_line_text_field", value: "Red" });
    assert.deepEqual(nodes[0].image, { reference: { __typename: "MediaImage", image: { url: "https://cdn.example.com/swatch-red.png" } } });
    assert.deepEqual(nodes[1].image, { reference: null });
    assert.deepEqual(nodes[1].fields.map((f: any) => [f.key, f.value]), [["name", "Blue"], ["color", "#0000FF"], ["image", null], ["products", null]], "every defined field is listed, unset ones with a null value");
    assert.equal(r.data.metaobjects.edges.length, 2);

    const one = await s.gql(`query ($type: String!, $handle: String!) { metaobject(handle: { type: $type, handle: $handle }) { handle products: field(key: "products") { references(first: 3) { nodes { __typename ... on Product { handle } } } } } none: metaobject(handle: { type: $type, handle: "nope" }) { id } draft: metaobject(handle: { type: $type, handle: "hidden" }) { id } }`, { type: "swatch", handle: "red" });
    assert.equal(one.errors, undefined, JSON.stringify(one.errors));
    assert.deepEqual(one.data.metaobject, { handle: "red", products: { references: { nodes: [{ __typename: "Product", handle: product.handle }] } } });
    assert.equal(one.data.none, null);
    assert.equal(one.data.draft, null);
    const byId = await s.gql(`query ($id: ID!) { metaobject(id: $id) { handle } }`, { id: nodes[1].id });
    assert.deepEqual(byId.data.metaobject, { handle: "blue" });
    assert.deepEqual((await s.gql(SWATCHES, { type: "unknown_type" })).data.metaobjects.nodes, [], "an unknown type is an empty list");
  });

  test("events carry the handle the storefront refreshes by", async () => {
    const { rows } = await s.t_pool_rows_raw("select topic, payload from base.cm__outbox where topic like 'metaobjects/%' order by created_at");
    assert.deepEqual(rows.map((r: any) => [r.topic, r.payload.handle]), [["metaobjects/create", "red"], ["metaobjects/create", "blue"], ["metaobjects/create", "hidden"]]);
    assert.equal(rows[0].payload.type, "swatch");
  });

  test("a list of entries each referencing a file costs a fixed number of statements", async () => {
    for (let i = 0; i < 20; i++) await s.ok("POST", "/metaobjects", { type: "swatch", handle: `shade-${i}`, fields: { name: `Shade ${i}`, image: file.gid } }, 201);
    const few = await s.gql(SWATCHES, { type: "swatch", first: 2 });
    const many = await s.gql(SWATCHES, { type: "swatch", first: 22 });
    assert.equal(many.errors, undefined);
    assert.equal(many.data.metaobjects.nodes.filter((n: any) => n.image.reference).length, 21);
    assert.equal(many.statements, few.statements, `${many.statements} statements for 22 entries, ${few.statements} for 2`);
    assert.ok(many.statements <= 8, `${many.statements} statements`);
  });

  test("entries are checked against the definition", async () => {
    const post = (body: object) => s.admin("POST", "/metaobjects", { type: "swatch", ...body });
    assert.equal((await post({ handle: "x", fields: {} })).status, 400, "a required field is missing");
    assert.equal((await post({ handle: "x", fields: { name: "X", nonsense: "1" } })).status, 400, "an unknown field");
    assert.equal((await post({ handle: "x", fields: { name: "X", color: "red" } })).status, 400, "a bad colour");
    assert.equal((await post({ handle: "x", fields: { name: "X", image: "gid://shopify/MediaImage/1" } })).status, 400, "a file that does not exist");
    assert.equal((await post({ handle: "red", fields: { name: "Dup" } })).status, 409, "a handle is taken");
    assert.equal((await s.admin("POST", "/metaobjects", { type: "no_such_type", handle: "x", fields: {} })).status, 400);
    assert.equal((await s.admin("DELETE", `/metaobject-definitions/${(await s.ok("GET", "/metaobject-definitions")).definitions[0].id}`, { expectedVersion: 1 })).status, 409, "a definition in use stays");
  });

  test("update, upsert and delete; a definition without storefront access hides its entries", async () => {
    const { metaobjects } = await s.ok("GET", "/metaobjects?type=swatch");
    const red = metaobjects.find((m: any) => m.handle === "red");
    await s.ok("PATCH", `/metaobjects/${red.id}`, { expectedVersion: red.version, fields: { name: "Crimson" } });
    assert.equal((await s.admin("PATCH", `/metaobjects/${red.id}`, { expectedVersion: red.version, fields: { name: "Again" } })).status, 409);
    const up = await s.ok("PUT", "/metaobjects", { type: "swatch", handle: "green", fields: { name: "Green" } });
    assert.equal(up.created, true);
    const up2 = await s.ok("PUT", "/metaobjects", { type: "swatch", handle: "green", fields: { name: "Lime" } });
    assert.equal(up2.created, false);
    assert.equal((await s.gql(`{ metaobject(handle: { type: "swatch", handle: "green" }) { name: field(key: "name") { value } } }`)).data.metaobject.name.value, "Lime");
    assert.equal((await s.gql(`{ metaobject(handle: { type: "swatch", handle: "red" }) { name: field(key: "name") { value } } }`)).data.metaobject.name.value, "Crimson");
    const green = (await s.ok("GET", "/metaobjects?type=swatch")).metaobjects.find((m: any) => m.handle === "green");
    await s.ok("DELETE", `/metaobjects/${green.id}`, { expectedVersion: green.version });
    assert.equal((await s.gql(`{ metaobject(handle: { type: "swatch", handle: "green" }) { id } }`)).data.metaobject, null);
    const def = (await s.ok("GET", "/metaobject-definitions")).definitions[0];
    await s.ok("PATCH", `/metaobject-definitions/${def.id}`, { expectedVersion: def.version, storefrontAccess: false });
    assert.deepEqual((await s.gql(SWATCHES, { type: "swatch" })).data.metaobjects.nodes, []);
    assert.ok((await s.topics()).includes("metaobjects/delete"));
  });
});

describe("shop brand", () => {
  test("brand is an object with empty colours until set, then carries the logo and texts", async () => {
    const Q = `{ shop { brand { slogan shortDescription logo { image { url } } squareLogo { id } coverImage { image { url } } colors { primary { background foreground } secondary { background } } } } }`;
    const before = (await s.gql(Q)).data.shop.brand;
    assert.deepEqual(before, { slogan: null, shortDescription: null, logo: null, squareLogo: null, coverImage: null, colors: { primary: [], secondary: [] } });
    await s.ok("PUT", "/brand", { slogan: "Made to last", shortDescription: "Clothes for every day", logoUrl: "https://cdn.example.com/logo.png", coverUrl: "https://cdn.example.com/cover.jpg" });
    const after = (await s.gql(Q)).data.shop.brand;
    assert.equal(after.slogan, "Made to last");
    assert.equal(after.logo.image.url, "https://cdn.example.com/logo.png");
    assert.equal(after.coverImage.image.url, "https://cdn.example.com/cover.jpg");
    assert.equal(after.squareLogo, null);
    assert.equal((await s.admin("PUT", "/brand", { logoUrl: "not a url" })).status, 400);
  });
});

describe("reference loading SQL filtering", () => {
  test("Collection, Page, Blog, Article, and ProductVariant references filter by legacy_id in SQL without full-table scans or text casts", async () => {
    const colA = await s.ok("POST", "/collections", { title: "Ref Col A", handle: "ref-col-a" }, 201);
    await s.ok("POST", "/collections", { title: "Ref Col B", handle: "ref-col-b" }, 201);
    const pageA = await s.ok("POST", "/pages", { title: "Ref Page A", handle: "ref-page-a", body: "<p>A</p>", isPublished: true }, 201);
    await s.ok("POST", "/pages", { title: "Ref Page B", handle: "ref-page-b", body: "<p>B</p>", isPublished: true }, 201);
    const blogA = await s.ok("POST", "/blogs", { title: "Ref Blog A", handle: "ref-blog-a" }, 201);
    await s.ok("POST", "/blogs", { title: "Ref Blog B", handle: "ref-blog-b" }, 201);
    const artA = await s.ok("POST", "/articles", { blogId: blogA.id, title: "Ref Art A", handle: "ref-art-a", body: "<p>A</p>" }, 201);
    await s.ok("POST", "/articles", { blogId: blogA.id, title: "Ref Art B", handle: "ref-art-b", body: "<p>B</p>" }, 201);

    const colLeg = (await s.one<{ legacy_id: string }>("select legacy_id::text from base.cm__collections where id = $1", [colA.id])).legacy_id;
    const pageLeg = (await s.one<{ legacy_id: string }>("select legacy_id::text from base.cm__pages where id = $1", [pageA.id])).legacy_id;
    const blogLeg = (await s.one<{ legacy_id: string }>("select legacy_id::text from base.cm__blogs where id = $1", [blogA.id])).legacy_id;
    const artLeg = (await s.one<{ legacy_id: string }>("select legacy_id::text from base.cm__articles where id = $1", [artA.id])).legacy_id;

    const defs: [string, string][] = [
      ["ref_col", "collection_reference"],
      ["ref_page", "page_reference"],
      ["ref_var", "variant_reference"],
      ["ref_mixed", "list.mixed_reference"],
    ];
    for (const [key, type] of defs) {
      await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "refcheck", key, name: key, type }, 201);
    }
    await s.ok("PUT", "/metafields", {
      metafields: [
        { ownerType: "PRODUCT", ownerId: product.id, namespace: "refcheck", key: "ref_col", value: `gid://shopify/Collection/${colLeg}` },
        { ownerType: "PRODUCT", ownerId: product.id, namespace: "refcheck", key: "ref_page", value: `gid://shopify/Page/${pageLeg}` },
        { ownerType: "PRODUCT", ownerId: product.id, namespace: "refcheck", key: "ref_var", value: `gid://shopify/ProductVariant/${variant.legacy_id}` },
        { ownerType: "PRODUCT", ownerId: product.id, namespace: "refcheck", key: "ref_mixed", value: JSON.stringify([`gid://shopify/Collection/${colLeg}`, `gid://shopify/Page/${pageLeg}`]) },
      ],
    });
    // Also link a blog and article via a menu so loadReferences resolves Blog and Article types through the exact same loader.
    await s.ok("POST", "/menus", {
      handle: "ref-menu",
      title: "Ref Menu",
      items: [
        { title: "Blog", type: "BLOG", resourceId: `gid://shopify/Blog/${blogLeg}` },
        { title: "Article", type: "ARTICLE", resourceId: `gid://shopify/Article/${artLeg}` },
      ],
    }, 201);

    const captured: string[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = new Proxy(original, {
      apply(target, client: pg.Client, args) {
        const first = args[0];
        const q = typeof first === "string"
          ? first
          : first && typeof first === "object" && "text" in first && typeof first.text === "string"
            ? first.text
            : "";
        captured.push(q);
        return Reflect.apply(target, client, args);
      },
    });
    let r: Awaited<ReturnType<typeof s.gql>>;
    try {
      r = await s.gql(`query ($handle: String!) {
        product(handle: $handle) {
          c: metafield(namespace: "refcheck", key: "ref_col") { reference { __typename ... on Collection { handle } } }
          p: metafield(namespace: "refcheck", key: "ref_page") { reference { __typename ... on Page { handle } } }
          v: metafield(namespace: "refcheck", key: "ref_var") { reference { __typename ... on ProductVariant { id } } }
        }
        menu(handle: "ref-menu") {
          items { resource { __typename ... on Blog { handle } ... on Article { handle } } }
        }
      }`, { handle: product.handle });
    } finally {
      pg.Client.prototype.query = original;
    }

    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    assert.deepEqual(r.data.product.c.reference, { __typename: "Collection", handle: "ref-col-a" });
    assert.deepEqual(r.data.product.p.reference, { __typename: "Page", handle: "ref-page-a" });
    assert.deepEqual(r.data.product.v.reference, { __typename: "ProductVariant", id: `gid://shopify/ProductVariant/${variant.legacy_id}` });
    assert.deepEqual((r.data.menu.items as { resource: unknown }[]).map((i) => i.resource), [
      { __typename: "Blog", handle: "ref-blog-a" },
      { __typename: "Article", handle: "ref-art-a" },
    ]);

    const tableQueries = (table: string) => captured.filter((q) => new RegExp(`from\\s+"?base"?\\."?${table}"?`, "i").test(q));
    for (const table of ["cm__collections", "cm__pages", "cm__blogs", "cm__articles"]) {
      const qs = tableQueries(table);
      assert.ok(qs.some((q) => /legacy_id"?\s+in\s*\(/i.test(q)), `expected ${table} reference lookup filtered by legacy_id in SQL, got: ${qs.join(" | ")}`);
      for (const q of qs) {
        assert.match(q, /(?:"?legacy_id"?|"?id"?)\s+in\s*\(/i, `${table} lookup must not scan the whole table, got: ${q}`);
      }
    }
    const varQueries = tableQueries("cm__variants").filter((q) => /select\s+"legacy_id"/i.test(q));
    assert.ok(varQueries.length >= 1, "expected variant lookup by legacy_id");
    for (const q of varQueries) {
      assert.match(q, /legacy_id"?\s+in\s*\(/i, `ProductVariant reference lookup must filter by bigint legacy_id, got: ${q}`);
      assert.doesNotMatch(q, /legacy_id"?::text/i, `ProductVariant reference lookup must not cast legacy_id::text, got: ${q}`);
    }
  });
});
