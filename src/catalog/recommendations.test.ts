import assert from "node:assert/strict";
import { test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { mockShop } from "../content/test-support.ts";
import { gid } from "../format.ts";

const namespace = "shopify--discovery--product_recommendation";

test("the storefront follows activated recommendation fields, stock, ordering and collection fallback", async t => {
  const s = await mockShop("recfields");
  t.after(() => s.dropAll());
  const { id: locationId } = await s.one("select id from base.cm__locations where org_id=$1 and active and fulfills_online_orders limit 1", [s.orgId]);
  async function product(handle: string, stock = 1, options: Record<string, unknown> = {}) {
    const made = await s.ok("POST", "/products", {
      title: handle, handle, status: "active", variants: [{
        priceMinor: handle === "rec-free" ? 0 : 500, inventoryTracked: true, inventoryPolicy: stock < 0 ? "continue" : "deny",
        inventoryQuantities: [{ locationId, availableQuantity: Math.max(0, stock) }],
      }], ...options,
    }, 201);
    return { id: made.id as string, handle, gid: gid("Product", made.legacyId) };
  }
  const source = await product("rec-source");
  const first = await product("rec-first");
  const second = await product("rec-second");
  const fallback = await product("rec-fallback");
  const backorder = await product("rec-backorder", -1);
  const untracked = await s.ok("POST", "/products", {
    title: "rec-untracked", handle: "rec-untracked", status: "active", variants: [{
      priceMinor: 500, inventoryTracked: false, inventoryPolicy: "deny",
    }],
  }, 201).then((made) => ({ id: made.id as string, handle: "rec-untracked", gid: gid("Product", made.legacyId) }));
  const unpublished = await product("rec-off-channel");
  await s.ok("PUT", "/products/" + unpublished.id + "/channels", { channels: [{ channel: "online_store", published: false }] });
  const unavailable = [
    unpublished,
    await product("rec-zero", 0), await product("rec-free"), await product("rec-draft", 1, { status: "draft" }),
    await product("rec-unlisted", 1, { status: "unlisted" }), await product("rec-gift", 1, { isGiftCard: true }),
  ];
  const collection = await s.ok("POST", "/collections", { title: "Recommended", handle: "rec-group" }, 201);
  let version = collection.version;
  for (const item of [source, first, fallback, ...unavailable]) {
    ({ version } = await s.ok("PUT", "/collections/" + collection.id + "/products/" + item.id, { expectedVersion: version }));
  }
  async function check(expected: string[] | null, intent = "RELATED", selector: Record<string, string> = { productHandle: source.handle }) {
    const response = await s.gql(`query($intent:ProductRecommendationIntent!, $productHandle:String, $productId:ID) {
      productRecommendations(intent:$intent, productHandle:$productHandle, productId:$productId) { handle }
    }`, { intent, ...selector });
    assert.equal(response.errors, undefined, JSON.stringify(response.errors));
    const products = response.data.productRecommendations;
    assert.deepEqual(products?.map((p: { handle: string }) => p.handle) ?? null, expected);
    return response.statements;
  }
  async function set(key: string, value: string) {
    await s.ok("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: source.id, namespace, key, value }] });
  }
  // Legacy curation stays in effect until the merchant writes a standard list.
  await s.t_pool_rows(`insert into base.cm__product_recommendations (org_id,product_id,intent,recommended_product_id,position)
    values ($1,$2,'related',$3,2), ($1,$2,'related',$4,1), ($1,$2,'related',$5,0)`,
    [s.orgId, source.id, first.id, fallback.id, unpublished.id]);
  await check([fallback.handle, first.handle]);
  const other = await seedShop(s.db);
  await s.t_pool_rows("update base.cm__products set legacy_id=$2, handle=$3 where org_id=$1 and legacy_id=100",
    [other.orgId, second.gid.split("/").at(-1), "other-shop"]);
  await check(null, "RELATED", { productHandle: "other-shop" });

  const activation = new Map<string, { id: string; version: number }>();
  for (const id of ["14", "15", "17"]) {
    activation.set(id, await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", standardTemplateId: id }, 201));
  }
  await check([fallback.handle, first.handle]);
  const refs = JSON.stringify([source, ...unavailable, second, backorder, untracked, second, first].map(item => item.gid));
  await set("related_products", refs);
  await set("related_products_display", "only manual");
  await set("complementary_products", refs);
  await check([second.handle, backorder.handle, untracked.handle, first.handle]);
  await check([second.handle, untracked.handle, first.handle], "COMPLEMENTARY", { productId: source.gid });
  await check(null, "RELATED", { productId: source.gid.replace("/Product/", "/Order/") });
  await check(null, "RELATED", { productId: "gid://shopify/Product/999999999999999999999999" });
  await check(null, "RELATED", { productHandle: "rec-draft" });
  await check([], "COMPLEMENTARY", { productHandle: first.handle });

  await set("related_products_display", "ahead");
  await check([second.handle, backorder.handle, untracked.handle, first.handle, fallback.handle]);
  await set("related_products_display", "only manual");
  await set("related_products", "[]");
  await check([]);
  await set("related_products_display", "ahead");
  await check([fallback.handle, first.handle]);
  await set("related_products_display", "only manual");

  const many = [];
  for (let i = 0; i < 12; i++) many.push(await product("rec-many-" + i));
  const ordered = many.reverse();
  await set("related_products", JSON.stringify([first.gid]));
  const one = await check([first.handle]);
  await set("related_products", JSON.stringify([...unavailable, ...ordered].map(item => item.gid)));
  const twelve = await check(ordered.slice(0, 10).map(p => p.handle));
  assert.equal(twelve, one, "recommendations should load in a batch");

  const parent = await product("rec-parent", 0);
  const child = await product("rec-child");
  await s.t_pool_rows("update base.cm__products set combined_listing_parent_id=$2 where org_id=$1 and id=$3",
    [s.orgId, parent.id, child.id]);
  for (const key of ["related_products", "complementary_products"]) await set(key, JSON.stringify([parent.gid]));
  async function checkListing(visible: boolean) {
    const response = await s.gql(`query { product(handle:"rec-parent") { variants(first:10) { nodes { id } } } }`, {});
    assert.equal(response.errors, undefined, JSON.stringify(response.errors));
    assert.equal(response.data.product.variants.nodes.length, visible ? 2 : 1);
    const expected = visible ? [parent.handle] : [];
    await check(expected);
    await check(expected, "COMPLEMENTARY");
  }
  await checkListing(true);
  async function publishChild(published: boolean) {
    await s.ok("PUT", "/products/" + child.id + "/channels", { channels: [{ channel: "online_store", published }] });
  }
  await publishChild(false);
  await checkListing(false);
  await publishChild(true);
  for (const status of ["draft", "unlisted", "active"]) {
    await s.t_pool_rows("update base.cm__products set status=$2 where org_id=$1 and id=$3", [s.orgId, status, child.id]);
    await checkListing(status === "active");
  }
  await s.t_pool_rows("update base.cm__products set published_at=now()+interval '1 day' where org_id=$1 and id=$2", [s.orgId, child.id]);
  await checkListing(false);

  await s.t_pool_rows("delete from base.cm__product_recommendations where org_id=$1 and product_id=$2", [s.orgId, source.id]);
  const def = activation.get("14")!;
  await s.ok("DELETE", "/metafield-definitions/" + def.id, { expectedVersion: def.version });
  await check([]);
  await set("related_products_display", "ahead");
  await check([fallback.handle, first.handle]);
  await s.t_pool_rows("update base.cm__products set combined_listing_parent_id=$2 where org_id=$1 and id=$3",
    [s.orgId, fallback.id, first.id]);
  await check([first.handle]);
  await s.ok("PUT", "/products/" + source.id + "/channels", { channels: [{ channel: "online_store", published: false }] });
  await check(null, "RELATED", { productId: source.gid });
});
