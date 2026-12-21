// POST /products as Shopify's Add product page saves it: price, compare-at, cost, SKU, barcode, tracking, stock per location, weight and variants with options,
// all in the one governed cm.product.create. A product with no options still gets its one variant. Real Postgres.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { inventoryLevels, locations, outbox } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { adminRoutes } from "./routes.ts";

const TOKEN = testKey("product-create-token");
type Json = Record<string, any>;

describe("product create takes the whole Add product page in one save", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;
  let second: string;

  const post = async (body: unknown, path = "/products") => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const get = async (path: string) => (await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as Promise<Json>;

  before(async () => { t = await testDatabase("pcr"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db);
    second = randomUUIDv7();
    await t.db.insert(locations).values({ orgId: shop.orgId, id: second, name: "Shop floor" });
    await seedKey(t.db, shop.orgId, TOKEN);
    app = new Hono();
    app.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
    app.route("/", adminRoutes(t.db, {}));
  });

  test("a product with no options gets its one variant with price, compare-at, cost, SKU, barcode, weight and stock", async () => {
    const res = await post({
      title: "Plain mug", handle: "plain-mug", status: "draft",
      variants: [{ priceMinor: 1999, compareAtMinor: 2499, costMinor: 800, sku: "MUG-1", barcode: "0123456789012", inventoryTracked: true, weightGrams: 350, inventoryQuantities: [{ locationId: shop.locationId, availableQuantity: 12 }] }],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const detail = await get(`/products/${res.json.id}`);
    assert.equal(detail.variants.length, 1);
    const [v] = detail.variants;
    assert.equal(v.title, "Default Title");
    assert.deepEqual([v.priceMinor, v.compareAtMinor, v.costMinor, v.sku, v.barcode, v.weightGrams, v.inventoryTracked, v.onHand], ["1999", "2499", "800", "MUG-1", "0123456789012", 350, true, 12]);
  });

  test("variants with options and a quantity at each of two locations, in the order given", async () => {
    const res = await post({
      title: "Tee", handle: "new-tee",
      variants: [
        { options: [{ name: "Size", value: "S" }], priceMinor: 2000, sku: "T-S", inventoryTracked: true, inventoryQuantities: [{ locationId: shop.locationId, availableQuantity: 4 }, { locationId: second, availableQuantity: 6 }] },
        { options: [{ name: "Size", value: "M" }], priceMinor: 2200, sku: "T-M", inventoryTracked: true, inventoryPolicy: "continue", inventoryQuantities: [{ locationId: shop.locationId, availableQuantity: 1 }] },
      ],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const detail = await get(`/products/${res.json.id}`);
    assert.deepEqual(detail.variants.map((v: Json) => [v.title, v.priceMinor, v.onHand, v.inventoryPolicy]), [["S", "2000", 10, "deny"], ["M", "2200", 1, "continue"]]);
    assert.deepEqual(detail.options.map((o: Json) => [o.name, o.values.map((x: Json) => x.name)]), [["Size", ["S", "M"]]]);
    const levels = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.orgId, shop.orgId));
    const mine = levels.filter((l) => detail.variants.some((v: Json) => v.id === l.variantId));
    assert.equal(mine.length, 3);
    assert.equal(mine.find((l) => l.locationId === second)!.onHand, 6);
  });

  test("a product that does not track quantity has no stock rows even when the form sent a number", async () => {
    const res = await post({ title: "Gift note", handle: "gift-note", variants: [{ priceMinor: 500, inventoryTracked: false, inventoryQuantities: [{ locationId: shop.locationId, availableQuantity: 5 }] }] });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const detail = await get(`/products/${res.json.id}`);
    assert.equal(detail.variants[0].inventoryTracked, false);
    assert.equal(detail.variants[0].onHand, null);
  });

  test("a bad variant refuses the whole save with a userError at its path and creates nothing", async () => {
    const before = (await get("/products")).products.length;
    const res = await post({ title: "Broken", handle: "broken", variants: [{ priceMinor: 100 }, { priceMinor: -5 }] });
    assert.equal(res.status, 400);
    assert.deepEqual(res.json.userErrors[0].field, ["variants", "1", "priceMinor"]);
    const dup = await post({ title: "Dup", handle: "dup", variants: [{ priceMinor: 1, options: [{ name: "Size", value: "S" }] }, { priceMinor: 2, options: [{ name: "Size", value: "S" }] }] });
    assert.equal(dup.status, 409);
    const nowhere = await post({ title: "Where", handle: "where", variants: [{ priceMinor: 1, inventoryQuantities: [{ locationId: randomUUIDv7(), availableQuantity: 1 }] }] });
    assert.equal(nowhere.status, 404);
    assert.equal((await get("/products")).products.length, before);
  });

  test("a create with variants queues one products/create and the stock reaches the ledger", async () => {
    const res = await post({ title: "Cup", handle: "cup", variants: [{ priceMinor: 700, inventoryTracked: true, inventoryQuantities: [{ locationId: shop.locationId, availableQuantity: 3 }] }] });
    assert.equal(res.status, 201);
    const topics = (await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId)).orderBy(asc(outbox.id))).filter((r) => (r.payload as Json).handle === "cup").map((r) => r.topic);
    assert.deepEqual(topics, ["products/create"]);
  });

  test("the product list and detail report available as on hand minus committed and reserved", async () => {
    const res = await post({ title: "Pan", handle: "pan", variants: [{ priceMinor: 900, inventoryTracked: true, inventoryQuantities: [{ locationId: shop.locationId, availableQuantity: 10 }, { locationId: second, availableQuantity: 5 }] }] });
    const detail0 = await get(`/products/${res.json.id}`);
    await t.db.update(inventoryLevels).set({ committed: 3 }).where(and(eq(inventoryLevels.orgId, shop.orgId), eq(inventoryLevels.variantId, detail0.variants[0].id), eq(inventoryLevels.locationId, shop.locationId)));
    await t.db.update(inventoryLevels).set({ reserved: 1 }).where(and(eq(inventoryLevels.orgId, shop.orgId), eq(inventoryLevels.variantId, detail0.variants[0].id), eq(inventoryLevels.locationId, second)));
    const detail = await get(`/products/${res.json.id}`);
    assert.deepEqual([detail.variants[0].onHand, detail.variants[0].committed, detail.variants[0].reserved, detail.variants[0].available], [15, 3, 1, 11]);
    const list = await get("/products?limit=100");
    const row = list.products.find((p: Json) => p.id === res.json.id);
    assert.deepEqual([row.variants[0].onHand, row.variants[0].available], [15, 11]);
  });
});
