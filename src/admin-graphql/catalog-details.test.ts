import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import { bundleComponents, inventoryLevels, locations, products, translations, variants } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { digestOf } from "../translations/store.ts";
import { adminGid } from "./gids.ts";

test("catalog fields follow shop membership, translations, online stock and bundle parents", async (t) => {
  t.after(setLogSink(() => {}));
  const shop = await mockShop("catalogdetails");
  t.after(() => shop.dropAll());
  const { db, orgId } = shop;
  async function gql(query: string, variables: Record<string, unknown>, token = ADMIN_TOKEN) {
    const response = await shop.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as { data: Record<string, any>; errors?: unknown };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }

  const product = async (name: string) => {
    const row = await shop.ok("POST", "/products", { title: name, handle: name, status: "active" }, 201);
    return { id: row.id, gid: adminGid("Product", row.legacyId) };
  };
  const mug = await product("mug");
  const set = await product("set");
  const pair = await product("pair");
  const listing = await product("drinkware");
  await db.update(products).set({ combinedListingParentId: listing.id }).where(and(eq(products.orgId, orgId), eq(products.id, mug.id)));
  const collection = await shop.ok("POST", "/collections", { title: "Home", handle: "mug-home", sortOrder: "manual" }, 201);
  await shop.ok("PUT", `/collections/${collection.id}/products/${mug.id}`, { expectedVersion: collection.version });
  await shop.ok("PUT", `/products/${mug.id}/media`, { media: [{ originalSource: "https://cdn.test/mug.png" }] });
  const makeVariant = (productId: string, position: number, compareAtMinor: bigint | null) => ({
    orgId, id: randomUUID(), productId, position, title: "Size " + position, priceMinor: 1000n, compareAtMinor,
    legacyId: BigInt(998000 + position), currency: "USD",
  });
  const [large, small, single, kit, two] = await db.insert(variants).values([
    makeVariant(mug.id, 1, 2499n), makeVariant(mug.id, 2, 1599n), makeVariant(mug.id, 3, null),
    makeVariant(set.id, 4, null), makeVariant(pair.id, 5, null),
  ]).returning();
  await db.insert(bundleComponents).values([kit, two].map((item) => ({
    orgId, bundleVariantId: item.id, componentVariantId: large.id, quantity: 2,
  })));
  const online = randomUUID();
  const offline = randomUUID();
  await db.insert(locations).values([
    { orgId, id: online, name: "Web" },
    { orgId, id: offline, name: "Retail", fulfillsOnlineOrders: false },
  ]);
  await db.insert(inventoryLevels).values([
    { orgId, variantId: large.id, locationId: online, onHand: 10, committed: 2, reserved: 1 },
    { orgId, variantId: large.id, locationId: offline, onHand: 4 },
    { orgId, variantId: small.id, locationId: offline, onHand: 5 },
    { orgId, variantId: single.id, locationId: online, onHand: 1 },
  ]);
  await db.insert(translations).values([
    { orgId, id: randomUUID(), resourceType: "product", resourceId: mug.id, key: "title", value: "Tasse", locale: "fr", sourceDigest: digestOf("mug") },
    { orgId, id: randomUUID(), resourceType: "product_variant", resourceId: large.id, key: "title", value: "Grand", locale: "fr", sourceDigest: digestOf(large.title) },
    { orgId, id: randomUUID(), resourceType: "collection", resourceId: collection.id, key: "title", value: "Maison", locale: "fr", sourceDigest: digestOf("Home") },
  ]);
  const query = `query($id:ID!, $group:ID!){
    product(id:$id){
      id defaultCursor combinedListingRole inCollection(id:$group) mediaCount { count precision } hasOutOfStockVariants hasVariantsThatRequiresComponents
      translations(locale:"fr"){value}
      compareAtPriceRange{minVariantCompareAtPrice{amount} maxVariantCompareAtPrice{amount}}
      productParents(first:1, reverse:true){nodes{id} pageInfo{endCursor hasNextPage}}
      variants(first:4,sortKey:ID){ nodes{
        id defaultCursor inventoryQuantity sellableOnlineQuantity availableForSale requiresComponents
        productParents(first:4,query:"title:set"){nodes{id}}
        translations(locale:"fr"){value}
      } }
    }
    collection(id:$group){createdAt hasProduct(id:$id) translations(locale:"fr"){value}}
  }`;
  const group = adminGid("Collection", collection.legacyId);
  const result = await gql(query, { id: mug.gid, group });
  const item = result.product;
  assert.equal(item.inCollection, true);
  assert.equal(item.combinedListingRole, "CHILD");
  assert.equal((await gql(query, { id: listing.gid, group })).product.combinedListingRole, "PARENT");
  assert.equal(result.collection.hasProduct, true);
  assert.ok(Number.isFinite(Date.parse(result.collection.createdAt)));
  assert.deepEqual(item.mediaCount, { count: 1, precision: "EXACT" });
  assert.equal(item.hasOutOfStockVariants, true);
  assert.equal(item.hasVariantsThatRequiresComponents, false);
  assert.deepEqual(item.compareAtPriceRange, { minVariantCompareAtPrice: { amount: "15.99" }, maxVariantCompareAtPrice: { amount: "24.99" } });
  assert.deepEqual(item.translations, [{ value: "Tasse" }]);
  assert.deepEqual(result.collection.translations, [{ value: "Maison" }]);
  const [first, second] = item.variants.nodes;
  assert.deepEqual(first.translations, [{ value: "Grand" }]);
  assert.equal(first.inventoryQuantity, 11);
  assert.equal(first.sellableOnlineQuantity, 7);
  assert.equal(second.availableForSale, false);
  assert.equal(second.sellableOnlineQuantity, 0);
  assert.deepEqual(first.productParents.nodes, [{ id: set.gid }]);
  assert.deepEqual(second.productParents.nodes, []);
  assert.deepEqual(item.productParents.nodes, [{ id: pair.gid }]);
  assert.equal(item.productParents.pageInfo.hasNextPage, true);
  const page = await gql(`query($id:ID!,$after:String!, $product:String!, $variant:String!){
    product(id:$id){productParents(first:1,reverse:true,after:$after){nodes{id}}}
    products(first:1,sortKey:ID,after:$product){nodes{id}}
    productVariants(first:1,sortKey:ID,after:$variant){nodes{id}}
  }`, { id: mug.gid, after: item.productParents.pageInfo.endCursor, product: item.defaultCursor, variant: first.defaultCursor });
  assert.deepEqual(page.product.productParents.nodes, [{ id: set.gid }]);
  assert.equal(page.products.nodes[0].id, set.gid);
  assert.equal(page.productVariants.nodes[0].id, second.id);
  const bundle = (await gql(query, { id: set.gid, group })).product;
  assert.equal(bundle.inCollection, false);
  assert.equal(bundle.combinedListingRole, null);
  assert.equal((await gql(query, { id: pair.gid, group })).collection.hasProduct, false);
  assert.equal(bundle.compareAtPriceRange, null);
  assert.equal(bundle.hasVariantsThatRequiresComponents, true);
  assert.equal(bundle.hasOutOfStockVariants, false);
  assert.equal(bundle.variants.nodes[0].sellableOnlineQuantity, 3);
  assert.equal(bundle.variants.nodes[0].requiresComponents, true);
  const other = await seedShop(db);
  const foreign = testKey("catalog-details-other");
  await seedKey(db, other.orgId, foreign);
  assert.deepEqual(await gql(query, { id: adminGid("Product", mug.id), group: adminGid("Collection", collection.id) }, foreign),
    { product: null, collection: null });
});
