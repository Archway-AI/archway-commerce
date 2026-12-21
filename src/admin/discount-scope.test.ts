// Discount scoping the Shopify forms offer: free shipping for selected countries and a rate cap, minimums, specific customers, limits, dates and combinations,
// written and read back through the admin API.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { eq } from "drizzle-orm";
import { customers, products } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { adminRoutes } from "./routes.ts";

const TOKEN = testKey("discount-scope-token");
type Json = Record<string, any>;

describe("discount scoping", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined || method === "GET" ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Json };
  };

  before(async () => { t = await testDatabase("dsc"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db);
    await seedKey(t.db, shop.orgId, TOKEN);
    app = new Hono();
    app.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
    app.route("/", adminRoutes(t.db, {}));
  });

  test("free shipping keeps its countries and rate cap, and refuses countries on any other kind", async () => {
    const made = await call("POST", "/discounts", { method: "automatic", title: "Free to CA", kind: "free_shipping", countries: ["ca", "US"], maxShippingMinor: 2000 });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.deepEqual(made.json.countries, ["CA", "US"]);
    assert.equal(made.json.maxShippingMinor, "2000");
    const read = await call("GET", `/discounts/${made.json.id}`);
    assert.deepEqual(read.json.countries, ["CA", "US"]);
    const bad = await call("POST", "/discounts", { code: "NOPE", kind: "percentage", percentOff: 10, countries: ["CA"] });
    assert.equal(bad.status, 400);
    const badCode = await call("POST", "/discounts", { method: "automatic", title: "x", kind: "free_shipping", countries: ["Canada"] });
    assert.equal(badCode.status, 400);
    const cleared = await call("PATCH", `/discounts/${made.json.id}`, { expectedVersion: made.json.version, countries: [] });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.deepEqual(cleared.json.countries, []);
  });

  test("amount off products for specific products with a minimum quantity, one customer, a limit, dates and combinations", async () => {
    const customerId = randomUUIDv7();
    const [product] = await t.db.select({ id: products.id }).from(products).where(eq(products.orgId, shop.orgId));
    await t.db.insert(customers).values({ orgId: shop.orgId, id: customerId, legacyId: 9001n, email: "vip@example.com" });
    const made = await call("POST", "/discounts", {
      code: "TEE10", kind: "percentage", class: "product", percentOff: 10, appliesTo: "products", productIds: [product!.id],
      minQuantity: 2, customerIds: [customerId], usageLimit: 5, oncePerCustomer: true,
      startsAt: "2026-12-10T00:00:00Z", endsAt: "2026-12-31T00:00:00Z", combinesWith: { product: false, order: true, shipping: true },
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.deepEqual([made.json.minQuantity, made.json.customerIds, made.json.usageLimit, made.json.oncePerCustomer, made.json.startsAt, made.json.endsAt], [2, [customerId], 5, true, "2026-12-10T00:00:00.000Z", "2026-12-31T00:00:00.000Z"]);
    assert.deepEqual(made.json.combinesWith, { product: false, order: true, shipping: true });
  });
});
