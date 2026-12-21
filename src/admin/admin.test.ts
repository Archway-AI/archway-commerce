// The admin catalog API against a real Postgres: auth, each write and the webhook rows it queues, version conflicts,
// the stock ledger and legacy id allocation. Each test builds its own shop, so they do not interact.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { levelOf, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import {
  collectionProducts, collections, inventoryAdjustments, inventoryLevels, locations, outbox, pages, productOptionValues, productOptions, products, shopCounters, variantOptionValues, variants,
} from "../db/schema.ts";
import { adminRoutes } from "./routes.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

const TOKEN = testKey("admin-token-for-tests");
const FIRST_ID = 1_000_000_000_000_000n; // cm__shop_counters.next_legacy_id's default

type Json = Record<string, unknown>;
type Written = { id: string; legacyId: number; version: number };

describe("admin catalog API", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;

  const call = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json & Written };
  };
  const ok = async (method: string, path: string, body?: unknown, status = 200) => {
    const res = await call(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    return res.json as Written & Json;
  };
  const events = async () => (await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId)).orderBy(asc(outbox.id)))
    .map((r) => ({ topic: r.topic, payload: r.payload as { id: number; handle: string; admin_graphql_api_id: string } }));
  const topics = async () => (await events()).map((e) => `${e.topic} ${e.payload.handle}`).sort();
  const product = async (id: string) => (await t.db.select().from(products).where(eq(products.id, id)))[0];
  const nextId = async () => (await t.db.select().from(shopCounters).where(eq(shopCounters.orgId, shop.orgId)))[0].nextLegacyId;
  const newProduct = (over: Json = {}) => ok("POST", "/products", { title: "Cap", handle: "cap", ...over }, 201);

  before(async () => { t = await testDatabase("adm"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 3 });
    await seedKey(t.db, shop.orgId, TOKEN);
    app = new Hono();
    app.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
    app.route("/", adminRoutes(t.db, {}));
  });

  test("a missing, wrong or malformed token is refused and nothing is written", async () => {
    const body = { title: "Cap", handle: "cap" };
    assert.equal((await call("POST", "/products", body, null)).status, 401);
    assert.equal((await call("POST", "/products", body, "wrong-token")).status, 401);
    assert.equal((await call("POST", "/products", body, `${TOKEN}x`)).status, 401);
    const basic = await app.request(`/admin/v1/orgs/${shop.orgId}/products`, { method: "POST", headers: { authorization: `Basic ${TOKEN}` }, body: JSON.stringify(body) });
    assert.equal(basic.status, 401);
    assert.deepEqual(await events(), []);
    assert.equal(await nextId(), FIRST_ID);
  });

  test("with no token configured every request is refused, even one with an empty bearer", async () => {
    const closed = new Hono().route("/", adminRoutes(t.db, {}));
    for (const authorization of [undefined, "Bearer ", "Bearer undefined", "Bearer "]) {
      const res = await closed.request(`/admin/v1/orgs/${shop.orgId}/products`, { method: "POST", headers: authorization ? { authorization } : {}, body: "{}" });
      assert.equal(res.status, 401);
    }
  });

  test("creating a product takes the next legacy id, fills search, and queues products/create with a Shopify-shaped payload", async () => {
    const created = await newProduct({ vendor: "Archway", productType: "Hat", tags: ["summer", "sun"], description: "Keeps off the <sun>", seo: { title: "Cap SEO" } });
    assert.deepEqual([created.legacyId, created.version], [Number(FIRST_ID), 1]);
    assert.equal(await nextId(), FIRST_ID + 1n);

    const row = await product(created.id);
    assert.deepEqual([row.handle, row.status, row.vendor, row.tags, row.seoTitle], ["cap", "active", "Archway", ["summer", "sun"], "Cap SEO"]);
    assert.equal(row.descriptionHtml, "Keeps off the &lt;sun&gt;");
    assert.ok(row.publishedAt);
    const found = await t.db.execute(sql`select 1 from ${products} where id = ${created.id} and search @@ to_tsquery('simple', 'summer & arch:*')`);
    assert.equal(found.rows.length, 1, "search finds the tag and a vendor prefix");

    const [event] = await events();
    assert.equal(event.topic, "products/create");
    assert.deepEqual(event.payload, { id: Number(FIRST_ID), handle: "cap", title: "Cap", admin_graphql_api_id: `gid://shopify/Product/${FIRST_ID}` });
  });

  test("legacy ids are never reused, also under concurrent writes", async () => {
    const made = await Promise.all(Array.from({ length: 6 }, (_, i) => newProduct({ title: `Cap ${i}`, handle: `cap-${i}` })));
    assert.deepEqual(made.map((m) => m.legacyId).sort(), Array.from({ length: 6 }, (_, i) => Number(FIRST_ID) + i));
    assert.equal(await nextId(), FIRST_ID + 6n);
  });

  test("a failed write rolls back everything: the row, the queued webhook and the legacy id", async () => {
    await newProduct();
    const before = { ids: await nextId(), events: (await events()).length };
    const clash = await call("POST", "/products", { title: "Other", handle: "cap" });
    assert.equal(clash.status, 409);
    assert.deepEqual({ ids: await nextId(), events: (await events()).length }, before);
  });

  test("an update changes the product, bumps its version, refreshes search and queues products/update", async () => {
    const created = await newProduct({ vendor: "Archway" });
    const updated = await ok("PATCH", `/products/${created.id}`, { expectedVersion: 1, vendor: "Zeta", tags: ["wool"], status: "active", seo: { description: "d" } });
    assert.equal(updated.version, 2);
    const row = await product(created.id);
    assert.deepEqual([row.vendor, row.tags, row.seoDescription, row.version, row.title], ["Zeta", ["wool"], "d", 2, "Cap"]);
    const found = await t.db.execute(sql`select 1 from ${products} where id = ${created.id} and search @@ to_tsquery('simple', 'wool & zeta')`);
    assert.equal(found.rows.length, 1);
    assert.deepEqual((await events()).map((e) => e.topic).sort(), ["products/create", "products/update"]);
  });

  test("a stale version is a 409 that changes nothing and queues nothing", async () => {
    const created = await newProduct();
    await ok("PATCH", `/products/${created.id}`, { expectedVersion: 1, title: "Cap 2" });
    const stale = await call("PATCH", `/products/${created.id}`, { expectedVersion: 1, title: "Cap 3" });
    assert.equal(stale.status, 409);
    assert.match(String(stale.json.error), /current version is 2/);
    assert.equal((await product(created.id)).title, "Cap 2");
    assert.equal((await events()).length, 2);
    assert.equal((await call("PATCH", `/products/${created.id}`, { title: "no version" })).status, 400);
    assert.equal((await call("PATCH", `/products/${created.id}`, { expectedVersion: "2", title: "x" })).status, 400);
  });

  test("two writers racing on one version: one wins, one gets 409", async () => {
    const created = await newProduct();
    const results = await Promise.all([1, 2, 3].map((n) => call("PATCH", `/products/${created.id}`, { expectedVersion: 1, title: `Cap ${n}` })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
    assert.equal((await product(created.id)).version, 2);
  });

  test("a rename queues the old and the new handle; entering and leaving active use create and delete", async () => {
    const created = await newProduct();
    await ok("PATCH", `/products/${created.id}`, { expectedVersion: 1, handle: "cap-blue" });
    assert.deepEqual(await topics(), ["products/create cap", "products/update cap", "products/update cap-blue"]);

    await ok("PATCH", `/products/${created.id}`, { expectedVersion: 2, status: "draft" });
    await ok("PATCH", `/products/${created.id}`, { expectedVersion: 3, status: "active" });
    const last = (await events()).slice(-2).map((e) => e.topic).sort();
    assert.deepEqual(last, ["products/create", "products/delete"], "the storefront purges its product listings only on create and delete");
  });

  test("bad input is a 400: handles, status, JSON, unknown category; missing rows are 404", async () => {
    const bad: Json[] = [{ handle: "Has Space", title: "x" }, { handle: "ok", title: "" }, { handle: "ok", title: "x", status: "gone" }, { handle: "ok", title: "x", tags: "a" }];
    for (const body of bad) assert.equal((await call("POST", "/products", body)).status, 400, JSON.stringify(body));
    assert.equal((await call("POST", "/products", { title: "No handle" })).status, 400);
    assert.equal((await call("POST", "/products", { title: "x", handle: "x", categoryId: "no-such-category" })).status, 400);
    const raw = await app.request(`/admin/v1/orgs/${shop.orgId}/products`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{nope" });
    assert.equal(raw.status, 400);
    assert.equal((await call("PATCH", "/products/not-a-uuid", { expectedVersion: 1 })).status, 400);
    assert.equal((await call("PATCH", "/products/018f3b3e-0000-7000-8000-000000000000", { expectedVersion: 1 })).status, 404);
    assert.deepEqual(await events(), []);
    assert.equal(await nextId(), FIRST_ID);
  });

  test("a product with variants cannot be deleted, an empty one can", async () => {
    const withVariant = await newProduct();
    await ok("POST", `/products/${withVariant.id}/variants`, { priceMinor: 1000 }, 201);
    assert.equal((await call("DELETE", `/products/${withVariant.id}?expectedVersion=${withVariant.version}`)).status, 409);
    assert.ok(await product(withVariant.id));

    const empty = await newProduct({ title: "Empty", handle: "empty" });
    assert.equal((await call("DELETE", `/products/${empty.id}?expectedVersion=9`)).status, 409);
    await ok("DELETE", `/products/${empty.id}?expectedVersion=1`);
    assert.equal(await product(empty.id), undefined);
    assert.ok((await topics()).includes("products/delete empty"));
  });

  test("a combined-listing child also queues its parent", async () => {
    const parent = await newProduct({ title: "Hoodie", handle: "hoodie" });
    const child = await newProduct({ title: "Hoodie red", handle: "hoodie-red" });
    await t.db.update(products).set({ combinedListingParentId: parent.id }).where(eq(products.id, child.id));
    await t.db.delete(outbox);
    await ok("PATCH", `/products/${child.id}`, { expectedVersion: 1, title: "Hoodie crimson" });
    assert.deepEqual(await topics(), ["products/update hoodie", "products/update hoodie-red"]);
  });

  describe("variants", () => {
    test("a simple variant gets Shopify's Default Title option, the shop currency, the next position and ids", async () => {
      const p = await newProduct();
      const v = await ok("POST", `/products/${p.id}/variants`, { priceMinor: 1999, compareAtMinor: 2499, sku: "CAP-1" }, 201);
      const [row] = await t.db.select().from(variants).where(eq(variants.id, v.id));
      assert.deepEqual([row.title, row.priceMinor, row.compareAtMinor, row.sku, row.currency, row.position, row.version], ["Default Title", 1999n, 2499n, "CAP-1", "CAD", 1, 1]);
      assert.equal(v.legacyId, Number(FIRST_ID) + 3, "product, option and option value took ids first");
      const options = await t.db.select().from(productOptions).where(eq(productOptions.productId, p.id));
      assert.deepEqual(options.map((o) => o.name), ["Title"]);
      assert.deepEqual((await t.db.select().from(variantOptionValues).where(eq(variantOptionValues.variantId, v.id))).length, 1);
      assert.deepEqual(await topics(), ["products/create cap", "products/update cap"]);
    });

    test("options pick or create values, titles join them, duplicates and wrong option names are refused", async () => {
      const p = await newProduct();
      const small = await ok("POST", `/products/${p.id}/variants`, { priceMinor: 1000, options: [{ name: "Size", value: "Small" }, { name: "Color", value: "Red" }] }, 201);
      const large = await ok("POST", `/products/${p.id}/variants`, { priceMinor: 1100, options: [{ name: "Color", value: "Red" }, { name: "Size", value: "Large" }] }, 201);
      const titles = (await t.db.select().from(variants).where(eq(variants.productId, p.id)).orderBy(asc(variants.position))).map((v) => [v.title, v.position]);
      assert.deepEqual(titles, [["Small / Red", 1], ["Large / Red", 2]], "option order follows the product, not the request");
      assert.notEqual(small.id, large.id);

      assert.equal((await call("POST", `/products/${p.id}/variants`, { priceMinor: 1, options: [{ name: "Size", value: "Small" }, { name: "Color", value: "Red" }] })).status, 409);
      assert.equal((await call("POST", `/products/${p.id}/variants`, { priceMinor: 1, options: [{ name: "Size", value: "Small" }] })).status, 400);
      assert.equal((await call("POST", `/products/${p.id}/variants`, { priceMinor: 1, options: [{ name: "Size", value: "S" }, { name: "Size", value: "M" }] })).status, 400);
      assert.equal((await call("POST", `/products/${p.id}/variants`, { priceMinor: -1 })).status, 400);
      assert.equal((await call("POST", `/products/${p.id}/variants`, {})).status, 400);
    });

    test("changing a variant's options keeps the links a combined-listing child's variant has to its parent's options", async () => {
      const parent = await newProduct({ title: "Hoodie", handle: "hoodie" });
      const child = await newProduct({ title: "Hoodie red", handle: "hoodie-red" });
      await t.db.update(products).set({ combinedListingParentId: parent.id }).where(eq(products.id, child.id));
      const v = await ok("POST", `/products/${child.id}/variants`, { priceMinor: 100, options: [{ name: "Size", value: "S" }] }, 201);
      const { id: optionId } = (await t.db.insert(productOptions).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 5n, productId: parent.id, name: "Color", position: 0 }).returning())[0];
      const { id: valueId } = (await t.db.insert(productOptionValues).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 6n, optionId, name: "Red", position: 0 }).returning())[0];
      await t.db.insert(variantOptionValues).values({ orgId: shop.orgId, variantId: v.id, optionId, optionValueId: valueId });

      await ok("PATCH", `/variants/${v.id}`, { expectedVersion: 1, options: [{ name: "Size", value: "M" }] });
      const links = await t.db.select().from(variantOptionValues).where(eq(variantOptionValues.variantId, v.id));
      assert.equal(links.length, 2);
      assert.ok(links.some((l) => l.optionId === optionId), "the parent's option link survives");
    });

    test("updating a variant changes price and options, bumps its version and refuses a stale one", async () => {
      const p = await newProduct();
      const v = await ok("POST", `/products/${p.id}/variants`, { priceMinor: 1000, compareAtMinor: 1500, options: [{ name: "Size", value: "Small" }] }, 201);
      const updated = await ok("PATCH", `/variants/${v.id}`, { expectedVersion: 1, priceMinor: 900, compareAtMinor: null, sku: "S-1", options: [{ name: "Size", value: "Tiny" }] });
      assert.equal(updated.version, 2);
      const [row] = await t.db.select().from(variants).where(eq(variants.id, v.id));
      assert.deepEqual([row.priceMinor, row.compareAtMinor, row.sku, row.title], [900n, null, "S-1", "Tiny"]);
      assert.equal((await call("PATCH", `/variants/${v.id}`, { expectedVersion: 1, priceMinor: 800 })).status, 409);
      assert.equal((await call("PATCH", `/variants/${v.id}`, { expectedVersion: 2, options: [{ name: "Weight", value: "1kg" }] })).status, 400);
      assert.equal((await call("PATCH", "/variants/018f3b3e-0000-7000-8000-000000000000", { expectedVersion: 1 })).status, 404);
      assert.equal((await product(p.id)).version, 1, "variant writes stamp the product but do not take its version");
      assert.equal((await events()).filter((e) => e.topic === "products/update").length, 2);
    });
  });

  describe("stock", () => {
    const stock = (variantId: string, body: Json) => call("PUT", `/variants/${variantId}/stock`, body);
    const ledger = (variantId: string) => t.db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.variantId, variantId)).orderBy(asc(inventoryAdjustments.createdAt));

    test("setting the count writes one ledger entry for the difference and moves the level with it", async () => {
      const before = await levelOf(t.db, shop.orgId, shop.A.id);
      assert.equal(before.onHand, 3);
      const received = await ok("PUT", `/variants/${shop.A.id}/stock`, { expectedVersion: 1, onHand: 10, reason: "received" });
      assert.deepEqual([received.onHand, received.version], [10, 2]);
      const corrected = await ok("PUT", `/variants/${shop.A.id}/stock`, { expectedVersion: 2, onHand: 7, reason: "correction" });
      assert.deepEqual([corrected.onHand, corrected.version], [7, 3]);

      const entries = await ledger(shop.A.id);
      assert.deepEqual(entries.map((e) => [e.reason, e.onHandDelta, e.committedDelta, e.refId]), [["seed", 3, 0, null], ["received", 7, 0, null], ["correction", -3, 0, null]]);
      const level = await levelOf(t.db, shop.orgId, shop.A.id);
      assert.deepEqual([level.onHand, level.version], [7, before.version + 2]);
      assert.equal(level.onHand, entries.reduce((n, e) => n + e.onHandDelta, 0), "the level equals the ledger's sum");
      assert.equal((await events()).filter((e) => e.topic === "products/update").length, 2);
    });

    test("an unchanged count writes nothing; a stale version and a bad reason are refused", async () => {
      assert.equal((await stock(shop.A.id, { expectedVersion: 1, onHand: 3, reason: "correction" })).status, 200);
      assert.deepEqual([(await ledger(shop.A.id)).length, (await events()).length, (await t.db.select().from(variants).where(eq(variants.id, shop.A.id)))[0].version], [1, 0, 1]);
      assert.equal((await stock(shop.A.id, { expectedVersion: 5, onHand: 4, reason: "correction" })).status, 409);
      assert.equal((await stock(shop.A.id, { expectedVersion: 1, onHand: 4, reason: "restock" })).status, 400);
      assert.equal((await stock(shop.A.id, { expectedVersion: 1, onHand: -1, reason: "correction" })).status, 400);
      assert.equal((await stock(shop.A.id, { expectedVersion: 1, onHand: 1, reason: "received" })).status, 400, "received cannot lower the count");
      assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).onHand, 3);
    });

    test("the product reads give each variant's committed, reserved and available (on hand minus both), as the inventory read does", async () => {
      await t.db.update(inventoryLevels).set({ committed: 1, reserved: 1 }).where(and(eq(inventoryLevels.orgId, shop.orgId), eq(inventoryLevels.variantId, shop.A.id)));
      type Row = { id: string; onHand: number | null; committed?: number | null; reserved?: number | null; available?: number | null };
      const listed = (await ok("GET", "/products?first=50")) as unknown as { products: { id: string; variants: Row[] }[] };
      const row = listed.products.flatMap((p) => p.variants).find((v) => v.id === shop.A.id)!;
      assert.deepEqual([row.onHand, row.committed, row.reserved, row.available], [3, 1, 1, 1], "the list");
      const owner = listed.products.find((p) => p.variants.some((v) => v.id === shop.A.id))!;
      const detail = (await ok("GET", `/products/${owner.id}`)) as unknown as { variants: Row[] };
      const one = detail.variants.find((v) => v.id === shop.A.id)!;
      assert.deepEqual([one.onHand, one.committed, one.reserved, one.available], [3, 1, 1, 1], "the detail");
      const inventory = (await ok("GET", "/inventory?first=100")) as unknown as { inventory: { variantId: string; available: number }[] };
      assert.equal(inventory.inventory.find((r) => r.variantId === shop.A.id)?.available, one.available, "the same number the inventory read gives");
      // A variant with no stock row is not tracked: nothing is available to count.
      const bare = await ok("POST", `/products/${owner.id}/variants`, { priceMinor: 500, options: [{ name: "Size", value: "Bare" }] }, 201);
      const again = (await ok("GET", `/products/${owner.id}`)) as unknown as { variants: Row[] };
      const untracked = again.variants.find((v) => v.id === bare.id)!;
      assert.deepEqual([untracked.onHand, untracked.committed ?? null, untracked.available ?? null], [null, null, null]);
    });

    test("a variant with damaged and committed stock has one available number in the list and the detail", async () => {
      // Pool 20, 2 damaged (on hand in total 22), 2 committed: 18 can be sold, and every read says 18.
      await t.db.update(inventoryLevels).set({ onHand: 20, damaged: 2, committed: 2, reserved: 0 }).where(and(eq(inventoryLevels.orgId, shop.orgId), eq(inventoryLevels.variantId, shop.A.id)));
      type Row = { id: string; onHand: number | null; available?: number | null };
      const listed = (await ok("GET", "/products?first=50")) as unknown as { products: { id: string; variants: Row[] }[] };
      const owner = listed.products.find((p) => p.variants.some((v) => v.id === shop.A.id))!;
      const inList = owner.variants.find((v) => v.id === shop.A.id)!;
      const detail = (await ok("GET", `/products/${owner.id}`)) as unknown as { variants: Row[] };
      const inDetail = detail.variants.find((v) => v.id === shop.A.id)!;
      assert.deepEqual([inList.onHand, inList.available, inDetail.available], [22, 18, 18]);
    });

    test("the count cannot drop below what is committed or reserved", async () => {
      await t.db.update(inventoryLevels).set({ committed: 1, reserved: 1 }).where(and(eq(inventoryLevels.orgId, shop.orgId), eq(inventoryLevels.variantId, shop.A.id)));
      const refused = await stock(shop.A.id, { expectedVersion: 1, onHand: 1, reason: "correction" });
      assert.equal(refused.status, 409);
      assert.match(String(refused.json.error), /1 committed and 1 reserved/);
      assert.equal((await stock(shop.A.id, { expectedVersion: 1, onHand: 2, reason: "correction" })).status, 200);
    });

    test("a new variant gets its level at the default location on the first count", async () => {
      const p = await newProduct();
      const v = await ok("POST", `/products/${p.id}/variants`, { priceMinor: 500 }, 201);
      assert.deepEqual(await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, v.id)), []);
      await ok("PUT", `/variants/${v.id}/stock`, { expectedVersion: 1, onHand: 4, reason: "received" });
      const [level] = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, v.id));
      assert.deepEqual([level.locationId, level.onHand, level.allowOversell], [shop.locationId, 4, false]);
      assert.equal((await stock(v.id, { expectedVersion: 2, onHand: 1, reason: "correction", locationId: "018f3b3e-0000-7000-8000-000000000000" })).status, 404);
    });
  });

  test("stock falls back to the only active location when none is marked default, and refuses when there is none", async () => {
    const where = and(eq(locations.orgId, shop.orgId), eq(locations.id, shop.locationId));
    await t.db.update(locations).set({ isDefault: false }).where(where);
    assert.equal((await call("PUT", `/variants/${shop.A.id}/stock`, { expectedVersion: 1, onHand: 5, reason: "received" })).status, 200);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).onHand, 5);
    await t.db.update(locations).set({ active: false }).where(where);
    const refused = await call("PUT", `/variants/${shop.A.id}/stock`, { expectedVersion: 2, onHand: 6, reason: "received" });
    assert.equal(refused.status, 409);
    assert.match(String(refused.json.error), /no active location/);
  });

  describe("collections and pages", () => {
    test("a collection is created, renamed, and queues collections/create and update with both handles", async () => {
      const c = await ok("POST", "/collections", { title: "Summer", handle: "summer", description: "Hot", sortOrder: "title" }, 201);
      assert.equal(c.legacyId, Number(FIRST_ID));
      await ok("PATCH", `/collections/${c.id}`, { expectedVersion: 1, handle: "summer-2026", seo: { title: "S" } });
      assert.deepEqual(await topics(), ["collections/create summer", "collections/update summer", "collections/update summer-2026"]);
      assert.equal((await call("PATCH", `/collections/${c.id}`, { expectedVersion: 1, title: "x" })).status, 409);
      const [row] = await t.db.select().from(collections).where(eq(collections.id, c.id));
      assert.deepEqual([row.sortOrder, row.descriptionHtml, row.seoTitle, row.version], ["title", "Hot", "S", 2]);
      assert.equal((await call("POST", "/collections", { title: "Dup", handle: "summer-2026" })).status, 409);
    });

    test("adding and removing a product bumps the collection, keeps order, and queues the collection and the product", async () => {
      const c = await ok("POST", "/collections", { title: "Summer", handle: "summer" }, 201);
      const a = await newProduct({ title: "A", handle: "a" });
      const b = await newProduct({ title: "B", handle: "b" });
      await t.db.delete(outbox);
      const first = await ok("PUT", `/collections/${c.id}/products/${a.id}`, { expectedVersion: 1 });
      await ok("PUT", `/collections/${c.id}/products/${b.id}`, { expectedVersion: first.version });
      const members = await t.db.select().from(collectionProducts).where(eq(collectionProducts.collectionId, c.id)).orderBy(asc(collectionProducts.position));
      assert.deepEqual(members.map((m) => [m.productId, m.position]), [[a.id, 0], [b.id, 1]]);
      assert.deepEqual(await topics(), ["collections/update summer", "collections/update summer", "products/update a", "products/update b"]);

      assert.equal((await call("PUT", `/collections/${c.id}/products/${a.id}`, { expectedVersion: 1 })).status, 409, "stale version");
      const again = await ok("PUT", `/collections/${c.id}/products/${a.id}`, { expectedVersion: 3 });
      assert.equal(again.version, 3, "a member already in changes nothing");
      assert.equal((await events()).length, 4);

      await ok("DELETE", `/collections/${c.id}/products/${a.id}?expectedVersion=3`);
      assert.deepEqual((await t.db.select().from(collectionProducts).where(eq(collectionProducts.collectionId, c.id))).map((m) => m.productId), [b.id]);
      const noop = await ok("DELETE", `/collections/${c.id}/products/${a.id}?expectedVersion=4`);
      assert.equal(noop.version, 4);
    });

    test("deleting a collection removes its memberships and queues collections/delete", async () => {
      const c = await ok("POST", "/collections", { title: "Old", handle: "old" }, 201);
      const p = await newProduct();
      await ok("PUT", `/collections/${c.id}/products/${p.id}`, { expectedVersion: 1 });
      assert.equal((await call("DELETE", `/collections/${c.id}?expectedVersion=1`)).status, 409);
      await ok("DELETE", `/collections/${c.id}?expectedVersion=2`);
      assert.deepEqual(await t.db.select().from(collectionProducts).where(eq(collectionProducts.productId, p.id)), []);
      assert.ok((await topics()).includes("collections/delete old"));
    });

    test("a page is created and updated with its summary, and queues pages/create and pages/update", async () => {
      const page = await ok("POST", "/pages", { title: "About", handle: "about", bodyHtml: "<p>We make <b>caps</b>.</p>" }, 201);
      await ok("PATCH", `/pages/${page.id}`, { expectedVersion: 1, bodyHtml: "<p>New</p>", seo: { title: "About us" } });
      const [row] = await t.db.select().from(pages).where(eq(pages.id, page.id));
      assert.deepEqual([row.bodySummary, row.seoTitle, row.version], ["New", "About us", 2]);
      assert.deepEqual(await topics(), ["pages/create about", "pages/update about"]);
      assert.equal((await call("PATCH", `/pages/${page.id}`, { expectedVersion: 1, title: "x" })).status, 409);
    });
  });
});
