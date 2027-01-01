import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { govKeys, inventoryAdjustments, inventoryLevels, locations, media, products, shopDomains, shops, taxonomyCategories, variants } from "../db/schema.ts";
import { ADMIN_SESSION_HEADER } from "../governance/auth.ts";
import { createKey, revokeKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { routedShopOf, staffKeyAnswer, withRoutedShop } from "../shop/resolve.ts";

test("a verified staff principal only accompanies its own read request and org", () => {
  const orgId = randomUUID();
  const access = {
    kind: "key" as const, scopes: [],
    actor: { orgId, kind: "person" as const, role: "staff" as const, id: randomUUID(), display: "Staff" },
  };
  const request = new Request("https://example.test/admin/v1/orgs/" + orgId + "/products");
  const env = {};
  const routed = withRoutedShop(env, { orgId, answer: staffKeyAnswer(request, access) });
  const answer = routedShopOf(routed)?.answer;
  assert.ok(answer?.via === "staffKey");
  assert.equal(answer.accessFor(request, orgId), access);
  assert.equal(answer.accessFor(request.clone(), orgId), undefined);
  assert.equal(answer.accessFor(request, randomUUID()), undefined);
  assert.equal(staffKeyAnswer(new Request(request.url, { method: "POST" }), access), undefined);
  assert.equal(routedShopOf(env), undefined);
});

async function checkProductRead(run: () => Response | Promise<Response>, maxQueries?: number) {
  let keys = 0;
  let transactions = 0;
  let reads = 0;
  const productTransactions = new Set<number>();
  const routingTransactions = new Set<number>();
  let settings = 0;
  const outside = new Set<string>();
  const tables = new Set<string>();
  let reader: pg.Client | undefined;
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = new Proxy(original, {
    apply(query, client, args) {
      const text = typeof args[0] === "string" ? args[0] : args[0].text;
      if (/^begin\s+read only/i.test(text)) {
        transactions++;
        reader = client;
      }
      if (/^(commit|rollback)/i.test(text)) reader = undefined;
      if (text.includes("cm__gov_keys")) keys++;
      if (text.includes("cm__shop_settings")) settings++;
      if (text.includes("cm__gov_keys") || text.includes("cm__shop_settings")) {
        assert.equal(reader === client, true);
        routingTransactions.add(transactions);
      }
      if (/cm__(products|variants|media|inventory_levels)\b/.test(text)) {
        reads++;
        productTransactions.add(transactions);
      }
      for (const table of ["products", "variants", "media", "inventory_levels"]) {
        if (text.includes("cm__" + table)) {
          tables.add(table);
          if (client !== reader) outside.add(table);
        }
      }
      return Reflect.apply(query, client, args);
    },
  });
  try {
    const response = await run();
    assert.equal(response.status, 200);
    assert.equal(keys, 1);
    assert.equal(settings, 1);
    assert.equal(routingTransactions.size, 1);
    assert.equal(productTransactions.size, 1);
    assert.equal(tables.size, 4);
    assert.equal(outside.size, 0);
    assert.ok(!reader);
    if (maxQueries !== undefined) assert.ok(reads > 0 && reads <= maxQueries);
    return response.json();
  } finally {
    pg.Client.prototype.query = original;
  }
}

test("routed Admin product reads check the key once per request and bind one transaction per page", async (t) => {
  t.after(setLogSink(() => {}));
  const { db, drop } = await testDatabase("product_reads");
  t.after(drop);
  const { orgId, A, B } = await seedShop(db, { stockB: 0 });
  const other = await seedShop(db);
  const [tee] = await db.select().from(products).where(eq(products.orgId, orgId));
  const [next] = await db.insert(products).values({ orgId, id: randomUUIDv7(), legacyId: 101n, handle: "next", title: "Next" }).returning();
  await db.insert(media).values([2, 1].map(position => ({
    orgId, productId: tee.id, id: randomUUIDv7(), legacyId: BigInt(position), url: "https://example.test/" + position, position,
  })));
  await db.insert(media).values({ orgId, productId: tee.id, id: randomUUIDv7(), legacyId: 3n, url: "https://example.test/tied", position: 1 });
  const locationId = randomUUIDv7();
  await db.insert(locations).values({ orgId, id: locationId, name: "Second" });
  await db.insert(inventoryLevels).values({ orgId, variantId: A.id, locationId, onHand: 3, damaged: 2 });
  await db.insert(inventoryAdjustments).values({ orgId, id: randomUUIDv7(), variantId: A.id, locationId, onHandDelta: 3, unavailableName: "damaged", unavailableDelta: 2, reason: "seed" });
  const untracked = randomUUIDv7();
  await db.insert(variants).values({ orgId, productId: tee.id, id: untracked, legacyId: 13n, position: 12, title: "Spare", priceMinor: 300n, currency: "CAD", inventoryTracked: false });
  const staff = await createKey(db, { orgId, kind: "person", role: "staff", display: "Staff" });
  const theirs = await createKey(db, { orgId: other.orgId, kind: "person", role: "staff", display: "Other" });
  const app = await createShopApp(db, { env: {} });
  const get = (path: string, org = orgId, key = staff.key) =>
    app.request(`/admin/v1/orgs/${org}/${path}`, { headers: { authorization: "Bearer " + key } });
  const row = (p: typeof tee) => ({
    id: p.id, handle: p.handle, title: p.title, vendor: "", productType: "", status: "active",
    discountable: true,
    tags: [], categoryId: null, version: p.version, updatedAt: p.updatedAt.toISOString(),
  });
  const variant = (v: Pick<typeof A, "id" | "title">, legacyId: string, priceMinor: string, onHand: number | null) => ({
    id: v.id, legacyId, title: v.title, sku: null, priceMinor, currency: "CAD", version: 1,
    onHand, committed: onHand === null ? null : 0, reserved: onHand === null ? null : 0, available: onHand,
  });
  assert.deepEqual(await checkProductRead(() => get("products?first=1"), 2), {
    products: [{ ...row(tee), imageUrl: "https://example.test/1", variants: [
      { ...variant(A, "11", "2000", 6), available: 4 }, variant(B, "12", "1000", 0), variant({ id: untracked, title: "Spare" }, "13", "300", null),
    ] }],
    pageInfo: { hasNextPage: true, nextCursor: tee.id },
  });
  assert.deepEqual(await (await get("products?first=1&after=" + tee.id)).json(), {
    products: [{ ...row(next), imageUrl: null, variants: [] }], pageInfo: { hasNextPage: false, nextCursor: null },
  });
  assert.equal((await checkProductRead(() => get("products/" + tee.id))).id, tee.id);
  assert.equal((await checkProductRead(() => get("products?handle=tee"))).product.id, tee.id);
  assert.equal((await get("products", other.orgId)).status, 401);
  await db.insert(shopDomains).values({ orgId: other.orgId, host: "other.shop.test", verified: true });
  assert.equal((await app.request(`https://other.shop.test/admin/v1/orgs/${orgId}/products`, {
    headers: { authorization: "Bearer " + staff.key },
  })).status, 404);
  assert.equal((await get("products/" + tee.id, other.orgId, theirs.key)).status, 404);
  assert.equal((await get("finance/summary")).status, 403);
  await db.update(govKeys).set({ scopes: ["finance"] }).where(eq(govKeys.id, staff.id));
  assert.equal((await get("finance/summary")).status, 200);
  await db.update(govKeys).set({ scopes: [] }).where(eq(govKeys.id, staff.id));
  assert.equal((await get("finance/summary")).status, 403);

  const headers = { authorization: "Bearer " + staff.key, [ADMIN_SESSION_HEADER]: randomUUID() };
  const base = "/admin/v1/orgs/" + orgId;
  assert.equal((await app.request(base + "/session/sign-out", { method: "POST", headers, body: JSON.stringify({ expiresAt: Date.now() + 60_000 }) })).status, 204);
  assert.equal((await app.request(base + "/products", { headers })).status, 401);
  assert.equal((await get("products")).status, 200);
  await db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, orgId));
  assert.equal((await get("products")).status, 404);
  await db.update(shops).set({ disabledAt: null }).where(eq(shops.orgId, orgId));
  assert.equal((await get("products")).status, 200);
  await revokeKey(db, orgId, staff.id);
  assert.equal((await get("products")).status, 401);
});

test("GET /products returns taxonomy category labels within two queries and supports sort=created_desc pagination", async (t) => {
  t.after(setLogSink(() => {}));
  const { db, drop } = await testDatabase("product_reads_sort_cat");
  t.after(drop);
  const { orgId } = await seedShop(db);
  const [tee] = await db.select().from(products).where(eq(products.orgId, orgId));

  await db.insert(taxonomyCategories).values([
    { orgId, id: "me", name: "Media", parentId: null },
    { orgId, id: "me-1", name: "Books", parentId: "me" },
    { orgId, id: "me-1-1", name: "Children's Books", parentId: "me-1" },
  ]);

  const oldestAt = new Date("2026-01-01T00:00:00.000Z");
  const tiedAt = new Date("2026-06-01T12:00:00.000Z");
  const newestAt = new Date("2026-12-01T12:00:00.000Z");

  await db.update(products).set({ createdAt: oldestAt, categoryId: "me-1-1" }).where(eq(products.id, tee.id));
  const idA = "01900000-0000-7000-8000-000000000001";
  const idB = "01900000-0000-7000-8000-000000000002";
  const idNewest = "01900000-0000-7000-8000-000000000003";
  await db.insert(products).values([
    { orgId, id: idA, legacyId: 201n, handle: "tied-a", title: "Tied A", categoryId: "me", createdAt: tiedAt },
    { orgId, id: idB, legacyId: 202n, handle: "tied-b", title: "Tied B", categoryId: null, createdAt: tiedAt },
    { orgId, id: idNewest, legacyId: 203n, handle: "newest", title: "Newest", categoryId: "me-1", createdAt: newestAt },
  ]);

  const staff = await createKey(db, { orgId, kind: "person", role: "staff", display: "Staff" });
  const app = await createShopApp(db, { env: {} });
  const get = (path: string) =>
    app.request(`/admin/v1/orgs/${orgId}/${path}`, { headers: { authorization: "Bearer " + staff.key } });

  // Single-transaction 2-query invariant stays intact with taxonomy category join + full path.
  const firstPage = await checkProductRead(() => get("products?sort=created_desc&first=2"), 2);
  assert.deepEqual(firstPage.products.map((p: { handle: string }) => p.handle), ["newest", "tied-b"]);
  assert.equal(firstPage.products[0].categoryId, "me-1");
  assert.equal(firstPage.products[0].categoryName, "Books");
  assert.equal(firstPage.products[0].categoryFullName, "Media > Books");
  assert.equal(firstPage.products[1].categoryId, null);
  assert.equal("categoryName" in firstPage.products[1], false);
  assert.equal("categoryFullName" in firstPage.products[1], false);
  assert.equal(firstPage.pageInfo.hasNextPage, true);
  assert.equal(firstPage.pageInfo.nextCursor, idB);

  // Keyset cursor walks tied createdAt timestamps cleanly in id-desc order without skipping or duplicating.
  const secondPageRes = await get(`products?sort=created_desc&first=2&after=${firstPage.pageInfo.nextCursor}`);
  assert.equal(secondPageRes.status, 200);
  const secondPage = await secondPageRes.json();
  assert.deepEqual(secondPage.products.map((p: { handle: string }) => p.handle), ["tied-a", "tee"]);
  assert.equal(secondPage.products[0].categoryName, "Media");
  assert.equal(secondPage.products[0].categoryFullName, "Media");
  assert.equal(secondPage.products[1].categoryName, "Children's Books");
  assert.equal(secondPage.products[1].categoryFullName, "Media > Books > Children's Books");
  assert.deepEqual(secondPage.pageInfo, { hasNextPage: false, nextCursor: null });

  // Ascending created order and invalid sort rejection.
  const ascPage = await (await get("products?sort=created_asc&first=10")).json();
  assert.deepEqual(ascPage.products.map((p: { handle: string }) => p.handle), ["tee", "tied-a", "tied-b", "newest"]);
  assert.equal((await get("products?sort=invalid")).status, 400);
});

test("GET /products?fields=editor_meta returns distinct vendors/productTypes and created_at DESC prev/next neighbors without full product scans", async (t) => {
  t.after(setLogSink(() => {}));
  const { db, drop } = await testDatabase("product_editor_meta");
  t.after(drop);
  const { orgId } = await seedShop(db);
  const other = await seedShop(db);
  const [tee] = await db.select().from(products).where(eq(products.orgId, orgId));
  await db.update(products).set({ vendor: "Beta Co", productType: "Shirts", createdAt: new Date("2026-01-01T00:00:00.000Z") }).where(eq(products.id, tee.id));

  const tiedAt = new Date("2026-06-01T12:00:00.000Z");
  const idA = "01900000-0000-7000-8000-000000000011";
  const idB = "01900000-0000-7000-8000-000000000012";
  const idNewest = "01900000-0000-7000-8000-000000000013";
  const otherProdId = "01900000-0000-7000-8000-000000000099";
  await db.insert(products).values([
    { orgId, id: idA, legacyId: 301n, handle: "tied-a", title: "Tied A", vendor: "Alpha Supply", productType: "Hats", createdAt: tiedAt },
    { orgId, id: idB, legacyId: 302n, handle: "tied-b", title: "Tied B", vendor: "Beta Co", productType: "", createdAt: tiedAt },
    { orgId, id: idNewest, legacyId: 303n, handle: "newest", title: "Newest", vendor: "", productType: "Accessories", createdAt: new Date("2026-12-01T00:00:00.000Z") },
    { orgId: other.orgId, id: otherProdId, legacyId: 304n, handle: "foreign", title: "Foreign", vendor: "Leak Vendor", productType: "Leak Type", createdAt: new Date("2026-06-01T12:00:00.000Z") },
  ]);

  const staff = await createKey(db, { orgId, kind: "person", role: "staff", display: "Staff" });
  const app = await createShopApp(db, { env: {} });
  const get = (path: string) =>
    app.request(`/admin/v1/orgs/${orgId}/${path}`, { headers: { authorization: "Bearer " + staff.key } });

  // Without productId: 2 distinct queries on products, 0 queries on variants/media/inventory_levels, prev/next null.
  let productQueries = 0;
  let heavyQueries = 0;
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = new Proxy(original, {
    apply(query, client, args) {
      const text = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
      if (/\bcm__products\b/.test(text)) productQueries++;
      if (/\bcm__(variants|media|inventory_levels)\b/.test(text)) heavyQueries++;
      return Reflect.apply(query, client, args);
    },
  });
  let baseMeta: unknown;
  try {
    const res = await get("products?fields=editor_meta");
    assert.equal(res.status, 200);
    baseMeta = await res.json();
  } finally {
    pg.Client.prototype.query = original;
  }
  assert.equal(productQueries, 2);
  assert.equal(heavyQueries, 0);
  assert.deepEqual(baseMeta, {
    vendors: ["Alpha Supply", "Beta Co"],
    productTypes: ["Accessories", "Hats", "Shirts"],
    prev: null,
    next: null,
  });

  // Order in created_at DESC, id DESC is: [idNewest, idB, idA, tee]
  const atNewest = await (await get(`products?fields=editor_meta&productId=${idNewest}`)).json();
  assert.deepEqual(atNewest.prev, null);
  assert.deepEqual(atNewest.next, { id: idB, title: "Tied B" });

  const atTiedB = await (await get(`products?fields=editor_meta&productId=${idB}`)).json();
  assert.deepEqual(atTiedB.prev, { id: idNewest, title: "Newest" });
  assert.deepEqual(atTiedB.next, { id: idA, title: "Tied A" });

  const atTiedA = await (await get(`products?fields=editor_meta&productId=${idA}`)).json();
  assert.deepEqual(atTiedA.prev, { id: idB, title: "Tied B" });
  assert.deepEqual(atTiedA.next, { id: tee.id, title: tee.title });

  const atOldest = await (await get(`products?fields=editor_meta&productId=${tee.id}`)).json();
  assert.deepEqual(atOldest.prev, { id: idA, title: "Tied A" });
  assert.deepEqual(atOldest.next, null);

  // Unknown or foreign productId yields null neighbors without leaking other orgs.
  const atForeign = await (await get(`products?fields=editor_meta&productId=${otherProdId}`)).json();
  assert.deepEqual(atForeign.prev, null);
  assert.deepEqual(atForeign.next, null);
  assert.deepEqual(atForeign.vendors, ["Alpha Supply", "Beta Co"]);

  // Validation on fields and productId.
  assert.equal((await get("products?fields=unknown")).status, 400);
  assert.equal((await get("products?fields=editor_meta&productId=not-a-uuid")).status, 400);
});
