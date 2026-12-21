// The admin pricing API against a real Postgres: discounts, shipping zones and rates, scheduled prices and the tax mode. Each write is checked
// for its validation, its version check and the outbox row it queues; the Stripe Tax status route for "not configured" and a stub.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { discountCodes, outbox, shippingRates, shops, variants } from "../db/schema.ts";
import { stubTaxStatus, TaxStatusError } from "../tax/status.ts";
import type { TaxStatusPort } from "../tax/status.ts";
import { adminRoutes } from "./routes.ts";
import { createCatalogPort } from "../catalog/port.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

const TOKEN = testKey("pricing-admin-token-for-tests");
type Json = Record<string, any>;

describe("admin pricing API", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;

  const mount = (taxStatus?: TaxStatusPort, paymentsShop?: string) => {
    const hono = new Hono();
    hono.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
    hono.route("/", adminRoutes(t.db, { taxStatus, paymentsShop }));
    return hono;
  };
  const call = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const ok = async (method: string, path: string, body?: unknown, status = 200) => {
    const res = await call(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    return res.json;
  };
  const refused = async (method: string, path: string, body: unknown, status: number, message?: RegExp) => {
    const res = await call(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    if (message) assert.match(String(res.json.error), message);
  };
  const topics = async () => (await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId)).orderBy(asc(outbox.id))).map((r) => r.topic);

  before(async () => { t = await testDatabase("apr"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 3 });
    await seedKey(t.db, shop.orgId, TOKEN);
    app = mount();
    // seedShop queues no events of its own that these tests care about: start from a clean slate.
    await t.db.delete(outbox).where(eq(outbox.orgId, shop.orgId));
  });

  test("product writes accept Shopify status values and keep unlisted products off listings", async () => {
    for (const [status, handle] of [["ACTIVE", "listed"], ["UNLISTED", "direct-only"]]) {
      await ok("POST", "/products", { title: handle, handle, status }, 201);
    }
    const port = createCatalogPort(t.db, shop.orgId);
    assert.ok((await port.products({ handles: ["direct-only"] }))[0]);
    const id = (await port.products({ handles: ["direct-only"] }))[0]!.id;
    assert.ok(![...(await port.listWindow({}, { take: "start", count: 1000 })).at.values()].some((product) => product.id === id));
    const invalid = await call("POST", "/products", { title: "Invalid", handle: "invalid", status: "REMOVED" });
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.json.userErrors.map(({ field, code }: Json) => [field, code]), [[["status"], "INVALID"]]);
  });

  test("a scheduled sale is refused when its approved list price has changed", async () => {
    const response = await app.request(`/admin/v1/orgs/${shop.orgId}/variants/${shop.A.id}/scheduled-prices`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-archway-approval": "required" },
      body: JSON.stringify({ priceMinor: 1900, startsAt: "2027-01-01T00:00:00Z" }),
    });
    assert.equal(response.status, 202);
    const pending = await response.json() as Json;
    await t.db.update(variants).set({ priceMinor: 4000n }).where(eq(variants.id, shop.A.id));
    const reviewer = testKey("second-pricing-reviewer");
    await seedKey(t.db, shop.orgId, reviewer);
    const decision = await call("POST", `/approvals/${pending.requestId}/approve`, {}, reviewer);
    assert.equal(decision.json.approval.status, "failed", JSON.stringify(decision.json));
    assert.deepEqual((await ok("GET", "/scheduled-prices")).scheduledPrices, []);
  });

  test("Stripe Tax status only reads the configured payments shop", async () => {
    let reads = 0;
    const reader = { read: async () => { reads++; return { configured: false as const }; } };
    app = mount(reader, (await seedShop(t.db)).orgId);
    await refused("GET", "/tax/stripe-status", undefined, 503);
    assert.equal(reads, 0);
    app = mount(reader, shop.orgId);
    assert.deepEqual(await ok("GET", "/tax/stripe-status"), { configured: false });
    assert.equal(reads, 1);
  });

  test("every pricing route refuses a missing or wrong token and writes nothing", async () => {
    for (const [method, path] of [["GET", "/discounts"], ["POST", "/discounts"], ["GET", "/shipping"], ["POST", "/shipping/zones"], ["GET", "/scheduled-prices"], ["GET", "/tax"], ["PUT", "/tax"], ["GET", "/tax/stripe-status"]]) {
      assert.equal((await call(method, path, {}, null)).status, 401, `${method} ${path}`);
      assert.equal((await call(method, path, {}, "wrong")).status, 401, `${method} ${path}`);
    }
    assert.deepEqual(await topics(), []);
  });

  describe("discounts", () => {
    const code = (over: Json = {}) => ({ code: "Spring10", kind: "percentage", percentOff: "10", ...over });

    test("a code discount is created with the defaults of its kind, listed, read, and queues discounts/create", async () => {
      const created = await ok("POST", "/discounts", code(), 201);
      assert.deepEqual(
        [created.code, created.method, created.kind, created.class, created.percentOff, created.minSubtotalMinor, created.usedCount, created.active, created.version],
        ["SPRING10", "code", "percentage", "order", "10.00", "0", 0, true, 1],
      );
      assert.deepEqual(created.combinesWith, { product: false, order: false, shipping: false }, "a new discount combines with nothing unless told otherwise");
      assert.ok((await ok("GET", "/discounts")).discounts.some((d: Json) => d.id === created.id));
      assert.equal((await ok("GET", `/discounts/${created.id}`)).code, "SPRING10");
      assert.deepEqual(await topics(), ["discounts/create"]);
    });

    test("each kind has the class and the fields it needs", async () => {
      const free = await ok("POST", "/discounts", { code: "SHIP", kind: "free_shipping" }, 201);
      assert.equal(free.class, "shipping");
      const bogo = await ok("POST", "/discounts", { code: "BOGO", kind: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, percentOff: "100" }, 201);
      assert.equal(bogo.class, "product");
      const fixed = await ok("POST", "/discounts", { code: "FIVE", kind: "fixed_amount", amountOffMinor: "500", currency: "cad" }, 201);
      assert.deepEqual([fixed.amountOffMinor, fixed.currency], ["500", "CAD"]);
      const auto = await ok("POST", "/discounts", { method: "automatic", title: "Summer", kind: "percentage", percentOff: 15 }, 201);
      assert.deepEqual([auto.method, auto.code, auto.title], ["automatic", null, "Summer"]);
    });

    test("a malformed or inconsistent discount is a 400 and queues nothing", async () => {
      await refused("POST", "/discounts", code({ percentOff: "101" }), 400, /percentage/);
      await refused("POST", "/discounts", code({ percentOff: "12.345" }), 400, /percentage/);
      await refused("POST", "/discounts", { code: "X", kind: "percentage" }, 400, /percentOff is required/);
      await refused("POST", "/discounts", code({ amountOffMinor: "100" }), 400, /takes no amountOffMinor/);
      await refused("POST", "/discounts", { code: "X", kind: "fixed_amount", amountOffMinor: "100" }, 400, /currency/);
      await refused("POST", "/discounts", { code: "X", kind: "fixed_amount", amountOffMinor: "-1", currency: "CAD" }, 400);
      await refused("POST", "/discounts", { code: "X", kind: "free_shipping", percentOff: "10" }, 400, /free-shipping/);
      await refused("POST", "/discounts", { code: "X", kind: "free_shipping", class: "order" }, 400, /class must be shipping/);
      await refused("POST", "/discounts", { code: "X", kind: "buy_x_get_y", percentOff: "100" }, 400, /buyQuantity/);
      await refused("POST", "/discounts", code({ appliesTo: "products" }), 400, /productIds/);
      await refused("POST", "/discounts", code({ productIds: ["6d1d3a0e-0000-4000-8000-000000000000"], appliesTo: "products" }), 400, /not in this shop/);
      await refused("POST", "/discounts", { method: "automatic", kind: "percentage", percentOff: "5" }, 400, /title/);
      await refused("POST", "/discounts", { method: "automatic", title: "A", code: "A", kind: "percentage", percentOff: "5" }, 400, /no code/);
      await refused("POST", "/discounts", code({ code: "has space" }), 400, /letters, digits/);
      await refused("POST", "/discounts", code({ startsAt: "2026-02-01T00:00:00Z", endsAt: "2026-01-01T00:00:00Z" }), 400, /endsAt/);
      assert.deepEqual(await topics(), []);
    });

    test("a code is unique within the shop, whatever its case", async () => {
      await ok("POST", "/discounts", code(), 201);
      await refused("POST", "/discounts", code({ code: "spring10" }), 409);
      assert.deepEqual(await topics(), ["discounts/create"]);
    });

    test("an update needs the version the caller read; the method, kind and code cannot change", async () => {
      const created = await ok("POST", "/discounts", code(), 201);
      const updated = await ok("PATCH", `/discounts/${created.id}`, { expectedVersion: 1, percentOff: "15", minSubtotalMinor: "2000" });
      assert.deepEqual([updated.percentOff, updated.minSubtotalMinor, updated.currency, updated.version], ["15.00", "2000", "CAD", 2], "a minimum takes the shop's currency");
      await refused("PATCH", `/discounts/${created.id}`, { expectedVersion: 1, percentOff: "20" }, 409);
      await refused("PATCH", `/discounts/${created.id}`, { expectedVersion: 2, kind: "fixed_amount" }, 400, /kind cannot be changed/);
      await refused("PATCH", `/discounts/${created.id}`, { expectedVersion: 2, code: "OTHER" }, 400, /code cannot be changed/);
      assert.deepEqual(await topics(), ["discounts/create", "discounts/update"]);
    });

    test("a usage limit below the uses already counted is refused", async () => {
      const created = await ok("POST", "/discounts", code({ usageLimit: 10 }), 201);
      await t.db.update(discountCodes).set({ usedCount: 4 }).where(eq(discountCodes.id, created.id));
      await refused("PATCH", `/discounts/${created.id}`, { expectedVersion: 1, usageLimit: 3 }, 409, /already counted/);
      assert.equal((await ok("PATCH", `/discounts/${created.id}`, { expectedVersion: 1, usageLimit: 4 })).usageLimit, 4);
    });

    test("a delete takes the version, removes the discount and queues discounts/delete; an unknown id is a 404", async () => {
      const created = await ok("POST", "/discounts", code(), 201);
      await refused("DELETE", `/discounts/${created.id}`, { expectedVersion: 9 }, 409);
      await ok("DELETE", `/discounts/${created.id}`, { expectedVersion: 1 });
      assert.ok(!(await ok("GET", "/discounts")).discounts.some((d: Json) => d.id === created.id));
      await refused("GET", `/discounts/${created.id}`, undefined, 404);
      assert.deepEqual(await topics(), ["discounts/create", "discounts/delete"]);
    });
  });

  describe("shipping zones and rates", () => {
    test("a zone with rates and a pickup rate are read back in one document, with the shop's fallback rate", async () => {
      const zone = await ok("POST", "/shipping/zones", { name: "North America", countries: ["ca", "US"], regions: ["us-ca"] }, 201);
      assert.deepEqual([zone.countries, zone.regions], [["CA", "US"], ["US-CA"]]);
      const flat = await ok("POST", `/shipping/zones/${zone.id}/rates`, { name: "Standard", kind: "flat", amountMinor: "600" }, 201);
      await ok("POST", `/shipping/zones/${zone.id}/rates`, { name: "Heavy", kind: "weight", amountMinor: "1500", minWeightGrams: 5000 }, 201);
      await ok("POST", `/shipping/zones/${zone.id}/rates`, { name: "Big order", kind: "price", amountMinor: "0", minSubtotalMinor: "10000" }, 201);
      const pickup = await ok("POST", "/shipping/pickup-rates", { name: "Pick up", amountMinor: "0" }, 201);
      assert.deepEqual([flat.kind, flat.zoneId, pickup.kind, pickup.zoneId], ["flat", zone.id, "pickup", null]);
      const all = await ok("GET", "/shipping");
      assert.equal(all.fallbackFlatMinor, "500");
      assert.deepEqual(all.zones.map((z: Json) => [z.name, z.rates.length]), [["North America", 3]]);
      assert.deepEqual(all.pickup.map((r: Json) => r.name), ["Pick up"]);
      assert.deepEqual(await topics(), ["shipping_zones/create", "shipping_rates/create", "shipping_rates/create", "shipping_rates/create", "shipping_rates/create"]);
    });

    test("zone and rate input is checked: countries, regions, weights and price bands", async () => {
      await refused("POST", "/shipping/zones", { name: "Nowhere", countries: [] }, 400, /not be empty/);
      await refused("POST", "/shipping/zones", { name: "Bad", countries: ["Canada"] }, 400, /two-letter/);
      await refused("POST", "/shipping/zones", { name: "Bad", countries: ["CA"], regions: ["US-CA"] }, 400, /does not list/);
      await refused("POST", "/shipping/zones", { name: "Bad", countries: ["CA"], regions: ["California"] }, 400, /look like/);
      const zone = await ok("POST", "/shipping/zones", { name: "Rest of world", countries: ["*"] }, 201);
      await refused("POST", `/shipping/zones/${zone.id}/rates`, { name: "W", kind: "weight", amountMinor: "100" }, 400, /minWeightGrams or maxWeightGrams/);
      await refused("POST", `/shipping/zones/${zone.id}/rates`, { name: "P", kind: "price", amountMinor: "100" }, 400, /minSubtotalMinor or maxSubtotalMinor/);
      await refused("POST", `/shipping/zones/${zone.id}/rates`, { name: "W", kind: "weight", amountMinor: "100", minWeightGrams: 9, maxWeightGrams: 3 }, 400, /above/);
      await refused("POST", `/shipping/zones/${zone.id}/rates`, { name: "N", kind: "flat", amountMinor: "-5" }, 400);
      await refused("POST", `/shipping/zones/${zone.id}/rates`, { name: "N", kind: "pickup", amountMinor: "0" }, 400);
      await refused("POST", "/shipping/zones/6d1d3a0e-0000-4000-8000-000000000000/rates", { name: "N", kind: "flat", amountMinor: "1" }, 404);
    });

    test("updates and deletes check the version; deleting a zone takes its rates with it", async () => {
      const zone = await ok("POST", "/shipping/zones", { name: "Canada", countries: ["CA"] }, 201);
      const rate = await ok("POST", `/shipping/zones/${zone.id}/rates`, { name: "Standard", kind: "flat", amountMinor: "600" }, 201);
      const renamed = await ok("PATCH", `/shipping/zones/${zone.id}`, { expectedVersion: 1, name: "Canada only" });
      assert.deepEqual([renamed.name, renamed.version], ["Canada only", 2]);
      await refused("PATCH", `/shipping/zones/${zone.id}`, { expectedVersion: 1, name: "Stale" }, 409);
      const repriced = await ok("PATCH", `/shipping/rates/${rate.id}`, { expectedVersion: 1, amountMinor: "750", freeOverMinor: "5000" });
      assert.deepEqual([repriced.amountMinor, repriced.freeOverMinor], ["750", "5000"]);
      await ok("DELETE", `/shipping/zones/${zone.id}`, { expectedVersion: 2 });
      assert.deepEqual(await t.db.select().from(shippingRates).where(eq(shippingRates.orgId, shop.orgId)), []);
      assert.deepEqual(await topics(), ["shipping_zones/create", "shipping_rates/create", "shipping_zones/update", "shipping_rates/update", "shipping_zones/delete"]);
    });
  });

  describe("scheduled prices", () => {
    const window = (over: Json = {}) => ({ priceMinor: "1500", startsAt: "2026-12-01T00:00:00Z", endsAt: "2026-12-31T00:00:00Z", note: "Winter sale", ...over });

    test("a sale price for a variant is created, listed, changed and deleted, with an event for each", async () => {
      const created = await ok("POST", `/variants/${shop.A.id}/scheduled-prices`, window(), 201);
      assert.deepEqual([created.variantId, created.priceMinor, created.endsAt], [shop.A.id, "1500", "2026-12-31T00:00:00.000Z"]);
      assert.deepEqual((await ok("GET", `/scheduled-prices?variantId=${shop.A.id}`)).scheduledPrices.map((p: Json) => p.id), [created.id]);
      assert.deepEqual((await ok("GET", `/scheduled-prices?variantId=${shop.B.id}`)).scheduledPrices, []);
      const changed = await ok("PATCH", `/scheduled-prices/${created.id}`, { expectedVersion: 1, priceMinor: "1200", endsAt: null });
      assert.deepEqual([changed.priceMinor, changed.endsAt, changed.version], ["1200", null, 2]);
      await ok("DELETE", `/scheduled-prices/${created.id}`, { expectedVersion: 2 });
      assert.deepEqual(await topics(), ["scheduled_prices/create", "scheduled_prices/update", "scheduled_prices/delete"]);
    });

    test("a price that is not below the variant's price, or a window that ends before it starts, is refused", async () => {
      await refused("POST", `/variants/${shop.A.id}/scheduled-prices`, window({ priceMinor: "2000" }), 400, /below the variant's price/);
      await refused("POST", `/variants/${shop.A.id}/scheduled-prices`, window({ priceMinor: "2500" }), 400, /below the variant's price/);
      await refused("POST", `/variants/${shop.A.id}/scheduled-prices`, window({ endsAt: "2026-11-01T00:00:00Z" }), 400, /endsAt/);
      await refused("POST", `/variants/${shop.A.id}/scheduled-prices`, { startsAt: "2026-12-01T00:00:00Z" }, 400, /priceMinor/);
      await refused("POST", `/variants/${shop.A.id}/scheduled-prices`, window({ startsAt: "tomorrow" }), 400, /ISO 8601/);
      await refused("POST", "/variants/6d1d3a0e-0000-4000-8000-000000000000/scheduled-prices", window(), 404);
      assert.deepEqual(await topics(), []);
    });
  });

  describe("tax", () => {
    test("the mode starts at none, switches to stripe_tax, and queues shop/update only when it changes", async () => {
      assert.deepEqual(await ok("GET", "/tax"), { taxMode: "none" });
      assert.deepEqual(await ok("PUT", "/tax", { mode: "stripe_tax" }), { taxMode: "stripe_tax" });
      assert.deepEqual(await ok("PUT", "/tax", { mode: "stripe_tax" }), { taxMode: "stripe_tax" });
      assert.equal((await t.db.select().from(shops).where(eq(shops.orgId, shop.orgId)))[0].taxMode, "stripe_tax");
      assert.deepEqual(await topics(), ["shop/update"]);
      await refused("PUT", "/tax", { mode: "manual" }, 400);
    });

    test("the Stripe status says 'not configured' without a key, relays a port's answer, and maps a Stripe failure to 502", async () => {
      assert.deepEqual(await ok("GET", "/tax/stripe-status"), { configured: false });
      app = mount(stubTaxStatus({
        configured: true, livemode: false, registrationsTruncated: false,
        settings: { status: "active", missingFields: [], headOffice: { country: "CA", state: "ON" }, defaultTaxBehavior: "exclusive", defaultTaxCode: "txcd_99999999", provider: "stripe" },
        registrations: [{ id: "taxreg_1", country: "CA", state: "ON", type: "standard", status: "active", activeFrom: 1_700_000_000, expiresAt: null }],
      }));
      const status = await ok("GET", "/tax/stripe-status");
      assert.deepEqual([status.configured, status.settings.status, status.registrations[0].country], [true, "active", "CA"]);
      app = mount({ read: async () => { throw new TaxStatusError("Invalid API Key provided"); } });
      await refused("GET", "/tax/stripe-status", undefined, 502, /Stripe: Invalid API Key/);
      assert.deepEqual(await topics(), [], "reading changes nothing");
    });
  });
});
