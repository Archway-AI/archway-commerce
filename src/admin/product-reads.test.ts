import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { govKeys, inventoryAdjustments, inventoryLevels, locations, media, products, shopDomains, shops, variants } from "../db/schema.ts";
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
    tags: [], categoryId: null, version: p.version, updatedAt: p.updatedAt.toISOString(),
  });
  const variant = (v: Pick<typeof A, "id" | "title">, priceMinor: string, onHand: number | null) => ({
    id: v.id, title: v.title, sku: null, priceMinor, currency: "CAD", version: 1,
    onHand, committed: onHand === null ? null : 0, reserved: onHand === null ? null : 0, available: onHand,
  });
  assert.deepEqual(await checkProductRead(() => get("products?first=1"), 2), {
    products: [{ ...row(tee), imageUrl: "https://example.test/1", variants: [
      { ...variant(A, "2000", 6), available: 4 }, variant(B, "1000", 0), variant({ id: untracked, title: "Spare" }, "300", null),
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
