import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq, inArray } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govPolicy, govRequests } from "../db/schema.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type Json, type World } from "../subscriptions/test-support.ts";

const productFields = `id options { id name optionValues { id name hasVariants } }
  variants(first: 20) { nodes { id position title sku price media(first: 1) { nodes { id } } selectedOptions { name value } } }`;
const responseFields = `product { ${productFields} } userErrors { field message code }`;
const create = `mutation($product: ID!, $items: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
  result: productVariantsBulkCreate(productId: $product, variants: $items, strategy: $strategy) {
    ${responseFields} productVariants { id title sku taxable inventoryPolicy barcodes(first: 2) { nodes { value } } }
  }
}`;
const reorder = `mutation($product: ID!, $positions: [ProductVariantPositionInput!]!) {
  result: productVariantsBulkReorder(productId: $product, positions: $positions) { ${responseFields} }
}`;
const remove = `mutation($product: ID!, $ids: [ID!]!) {
  result: productVariantsBulkDelete(productId: $product, variantsIds: $ids) { ${responseFields} }
}`;
const size = (value: string) => ({ options: [{ name: "Size", value }], priceMinor: 1500 });
const item = (name: string) => ({ optionValues: [{ optionName: "Size", name }], price: "17.25" });
const titles = (rows: Json[]) => rows.map((v) => v.title);

describe("Admin GraphQL variant batches", () => {
  let w: World;
  let restore: () => void;

  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlvarbatch", { adminBucketSize: 50000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  async function productWith(handle: string, items: Json[]) {
    const response = await w.admin("/products", { title: handle, handle, variants: items });
    const row = await response.json() as Json;
    assert.equal(response.status, 201, JSON.stringify(row));
    return gid("Product", row.legacyId);
  }

  async function post(query: string, variables: Json, key?: string, token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: {
        "content-type": "application/json", "x-shopify-access-token": token, ...(key && { "idempotency-key": key }),
      }, body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as Json;
    return { ...body, request: response.headers.get("x-governance-request") } as Json;
  }

  async function run(query: string, variables: Json, key?: string, token?: string) {
    const body = await post(query, variables, key, token);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { ...body.data.result, request: body.request } as Json;
  }
  async function read(product: string) {
    return run(`query($product:ID!) { result:product(id:$product) { ${productFields} } }`, { product });
  }
  async function storefront(handle: string) {
    const { json } = await w.storefront(`query($handle:String!) { product(handle:$handle) { variants(first:20) { nodes { title sku } } } }`, { handle });
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return titles(json.data.product.variants.nodes);
  }

  test("one request per mutation, durable option IDs, partial moves and retries after deletion", async () => {
    const product = await productWith("three-sizes", [size("S")]);
    const [option] = (await read(product)).options;
    const args = { product, items: [
      { optionValues: [{ optionId: option.id, name: "M" }], price: "10.25", taxable: false, barcodes: [{ value: "S-M" }],
        inventoryPolicy: "CONTINUE", inventoryItem: { sku: "medium", tracked: false, requiresShipping: false } },
      item("L"), item("XL"),
    ] };
    const created = await run(create, args, "sizes-create");
    assert.deepEqual(created.userErrors, []);
    assert.deepEqual(titles(created.productVariants), ["M", "L", "XL"]);
    assert.deepEqual(created.productVariants[0], {
      id: created.productVariants[0].id, title: "M", taxable: false, sku: "medium", inventoryPolicy: "CONTINUE",
      barcodes: { nodes: [{ value: "S-M" }] },
    });
    assert.deepEqual(created.product.variants.nodes[1].selectedOptions, [{ name: "Size", value: "M" }]);
    assert.equal(created.product.variants.nodes[1].price, "10.25");
    assert.deepEqual(await run(create, args, "sizes-create"), created);
    assert.match((await run(create, { product, items: [item("XXL")] }, "sizes-create")).userErrors[0].message, /different parameters/);
    const [s, m, l, xl] = created.product.variants.nodes;
    const moves = { product, positions: [{ id: xl.id, position: 1 }, { id: m.id, position: 3 }] };
    const moved = await run(reorder, moves, "sizes-reorder");
    assert.deepEqual(moved.userErrors, []);
    assert.deepEqual(titles(moved.product.variants.nodes), ["XL", "S", "M", "L"]);
    assert.deepEqual(await run(reorder, moves, "sizes-reorder"), moved);
    assert.deepEqual(await storefront("three-sizes"), ["XL", "S", "M", "L"]);

    const drop = { product, ids: [s.id, l.id] };
    const deleted = await run(remove, drop, "sizes-delete");
    assert.deepEqual(deleted.userErrors, []);
    assert.deepEqual(titles(deleted.product.variants.nodes), ["XL", "M"]);
    assert.deepEqual(deleted.product.variants.nodes.map((v: Json) => v.position), [1, 2]);
    assert.deepEqual(await run(remove, drop, "sizes-delete"), deleted);
    assert.deepEqual(await storefront("three-sizes"), ["XL", "M"]);
    const requests = await w.t.db.select().from(govRequests).where(inArray(govRequests.idempotencyKey, ["sizes-create", "sizes-reorder", "sizes-delete"]));
    assert.equal(requests.length, 3);
    const small = deleted.product.options[0].optionValues.find((v: Json) => v.name === "S");
    assert.equal(small.hasVariants, false);
    const restored = await run(create, { product, items: [{ optionValues: [{ id: small.id }] }] });
    assert.deepEqual(restored.userErrors, []);
    assert.deepEqual(titles(restored.product.variants.nodes), ["XL", "M", "S"]);
    assert.deepEqual(await run(remove, drop, "sizes-delete").then((r) => titles(r.product.variants.nodes)), ["XL", "M", "S"]);
  });

  test("rolls back earlier inserts, rejects unsupported input, invalid positions and foreign or duplicate IDs", async () => {
    const product = await productWith("guard-sizes", [size("S"), size("M")]);
    const initial = await read(product);
    const ids = initial.variants.nodes.map((v: Json) => v.id);
    const failed = await run(create, { product, items: [item("L"), item("S")] });
    assert.equal(failed.userErrors.length, 1);
    assert.deepEqual(await read(product), initial);
    for (const bad of [{ inventoryQuantities: [] }, { inventoryItem: { measurement: { shippingPackageId: "99" } } }, { mediaSrc: ["https://example.com/image.jpg"] }, { price: "-1" }, { id: ids[0] }]) {
      const res = await run(create, { product, items: [item("L"), { ...item("XL"), ...bad }] });
      assert.equal(res.userErrors.length, 1);
      assert.equal(res.request, null);
    }
    const wrong = gid("ProductVariant", 11n);
    const move = (id: string, position: number) => ({ id, position });
    for (const [positions, code] of [
      [[move(ids[0], 0)], "INVALID_POSITION"], [[move(ids[0], 3)], "INVALID_POSITION"],
      [[move(ids[0], 2), move(ids[0], 1)], "DUPLICATED_VARIANT_ID"],
      [[move(ids[0], 1), move(ids[1], 1)], "INVALID_POSITION"], [[move(wrong, 2)], "MISSING_VARIANT"],
    ] as const) assert.equal((await run(reorder, { product, positions })).userErrors[0].code, code);
    assert.equal((await run(remove, { product, ids })).userErrors[0].code, "CANNOT_DELETE_LAST_VARIANT");
    assert.equal((await run(remove, { product, ids: [wrong] })).userErrors[0].code, "AT_LEAST_ONE_VARIANT_DOES_NOT_BELONG_TO_THE_PRODUCT");
    assert.deepEqual(await read(product), initial);
  });

  test("protects stock history and supports default, preserve and explicit replacement strategies", async () => {
    const stocked = gid("Product", w.product.legacyId);
    const initial = await read(stocked);
    const refused = await run(remove, { product: stocked, ids: [initial.variants.nodes[0].id] });
    assert.equal(refused.userErrors.length, 1);
    assert.deepEqual(await read(stocked), initial);
    for (const [handle, strategy, expected] of [
      ["title-default", "DEFAULT", ["A"]], ["title-keep", "PRESERVE_STANDALONE_VARIANT", ["Default Title", "A"]],
    ] as const) {
      const product = await productWith(handle, [{ priceMinor: 100 }]);
      const created = await run(create, { product, strategy, items: [{ optionValues: [{ optionName: "Title", name: "A" }] }] });
      assert.deepEqual(created.userErrors, []);
      assert.deepEqual(titles(created.product.variants.nodes), expected);
    }
    const product = await productWith("replace-single", [size("S")]);
    assert.deepEqual(titles((await run(create, { product, strategy: "REMOVE_STANDALONE_VARIANT", items: [item("L")] })).product.variants.nodes), ["L"]);
  });

  test("assigns one existing media item and refuses the wrong type and other products", async () => {
    const inserted = await run(`mutation {
      result: productCreate(product: { title: "With photo" }, media: [{
        mediaContentType: IMAGE, originalSource: "https://example.com/photo.png"
      }]) { product { id media(first: 1) { nodes { id } } } userErrors { message } }
    }`, {});
    assert.deepEqual(inserted.userErrors, []);
    const product = inserted.product.id;
    const mediaId = inserted.product.media.nodes[0].id;
    const other = await productWith("other-photo", [size("A")]);
    const assign = (product: string, mediaId: string) => run(create, { product, items: [{ ...item("B"), mediaId }] });
    assert.equal((await assign(other, mediaId)).userErrors[0].code, "MUST_BE_FOR_THIS_PRODUCT");
    assert.equal((await assign(product, mediaId.replace("MediaImage", "Video"))).userErrors[0].code, "MUST_BE_FOR_THIS_PRODUCT");
    const made = await assign(product, mediaId);
    assert.deepEqual(made.userErrors, []);
    assert.deepEqual(made.product.variants.nodes[0].media.nodes, [{ id: mediaId }]);
    assert.deepEqual((await read(product)).variants.nodes[0].media.nodes, [{ id: mediaId }]);
  });

  test("keeps linked variants and rejects a batch when even one deletion would break a checkout link", async () => {
    const product = await productWith("checkout-link", [size("S"), size("M"), size("L")]);
    const initial = await read(product);
    const [s, m] = initial.variants.nodes;
    const link = await w.admin("/checkout-links", {
      title: "Medium", slug: "medium", lines: [{ variantLegacyId: m.id.split("/").at(-1), quantity: 1 }],
    });
    assert.equal(link.status, 201, await link.text());
    const blocked = await run(remove, { product, ids: [s.id, m.id] });
    assert.match(blocked.userErrors[0].message, /references/);
    assert.deepEqual(await read(product), initial);
  });

  test("serializes competing creates and keeps only one copy of the same options", async () => {
    const product = await productWith("competing-sizes", [size("S")]);
    const args = { product, items: [item("M"), item("L")] };
    const results = await Promise.all(["first", "second"].map((key) => run(create, args, key)));
    assert.equal(results.filter((r) => !r.userErrors.length).length, 1);
    assert.deepEqual(titles((await read(product)).variants.nodes), ["S", "M", "L"]);
  });

  test("shop and app access are checked before governance, stale approvals cannot remove changed variants", async () => {
    const product = await productWith("scope-sizes", [size("A"), size("B")]);
    const initial = await read(product);
    const [a, b] = initial.variants.nodes;
    const { orgId } = w.shop;
    const other = await seedShop(w.t.db);
    const outsider = await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other" });
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    const reader = await install("Catalog reader", ["read_products"]);
    for (const [query, args] of [
      [create, { product, items: [item("C")] }], [remove, { product, ids: [a.id] }],
      [reorder, { product, positions: [{ id: a.id, position: 2 }] }],
    ] as const) {
      assert.equal((await post(query, args, undefined, reader)).errors[0].extensions.code, "ACCESS_DENIED");
      assert.equal((await run(query, args, undefined, outsider.key)).userErrors[0].code, "PRODUCT_DOES_NOT_EXIST");
    }
    const writer = await install("Catalog writer", ["write_products"]);
    const otherProduct = await productWith("writer-sizes", [size("A")]);
    const own = await run(create, { product: otherProduct, items: [item("B")] }, undefined, writer);
    assert.deepEqual(own.userErrors, []);
    assert.deepEqual(titles(own.product.variants.nodes), ["A", "B"]);

    await w.t.db.insert(govPolicy).values({ orgId, rules: { "cm.product.delete": { level: 1, twoPeople: true } } });
    const pending = await run(remove, { product, ids: [a.id] }, "need-review");
    assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL");
    assert.deepEqual(await read(product), initial);
    assert.deepEqual((await run(reorder, { product, positions: [{ id: b.id, position: 1 }] })).userErrors, []);
    const approver = await createKey(w.t.db, { orgId, kind: "person", role: "staff", display: "Reviewer" });
    const approved = await w.admin(`/approvals/${pending.request}/approve`, {}, "POST", approver.key);
    assert.equal(approved.status, 200);
    const [request] = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, pending.request)));
    assert.equal(request.status, "failed");
    assert.deepEqual(titles((await read(product)).variants.nodes), ["B", "A"]);
    const single = await productWith("protected-title", [{ priceMinor: 0 }]);
    const blocked = await run(create, { product: single, items: [{ optionValues: [{ optionName: "Title", name: "New" }] }] });
    assert.equal(blocked.userErrors[0].code, "PENDING_APPROVAL");
    assert.deepEqual(titles((await read(single)).variants.nodes), ["Default Title"]);
  });
});
