import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { appInstallations, apps, orders, outbox, platformApps, shippingAccounts, shippingLabelLedger, shippingLabels, shops, webhookDeliveries, webhookSubscriptions } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { createKey } from "../governance/keys.ts";
import { platformShopRoutes } from "./platform.ts";

const from = "2026-01-01T00:00:00.000Z";
const to = "2026-02-01T00:00:00.000Z";
const path = "/admin/v1/platform/usage";
const query = `?from=${from}&to=${to}`;
const key = "cmplat_" + randomBytes(32).toString("base64url");

test("platform usage requires the platform key and a positive ISO window of at most 31 days", async t => {
  const admin = await testDatabase("usage_auth");
  t.after(() => admin.drop());
  const { orgId } = await seedShop(admin.db);
  const owner = await createKey(admin.db, { orgId, kind: "person", role: "owner", display: "Owner" });
  const app = platformShopRoutes(admin.db, key);
  for (const authorization of ["", `Bearer ${owner.key}`, `Bearer cmplat_${randomBytes(32).toString("base64url")}`]) {
    const res = await app.request(path + query, { headers: { authorization } });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  for (const bad of ["", `from=${from}`, `to=${to}`, `from=${to}&to=${from}`, `from=${from}&to=${from}`,
    `from=${from}&to=2026-02-01T00:00:00.001Z`, "from=2026-02-30&to=2026-03-04", `from=01/01/2026&to=${to}`,
    `from=2026-01-01T00:00:00&to=${to}`, `from=${from}&from=${to}&to=${to}`]) {
    const res = await app.request(`${path}?${bad}`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(res.status, 400, bad);
  }
});

test("usage counts each shop once, preserves exact currency sums, and excludes personal data even with tenant policies", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "usage");
  const db = admin.db;
  const { orgId } = await seedShop(db);
  const other = await seedShop(db);
  const empty = await seedShop(db);
  await db.update(shops).set({ handle: "first", myshopifyDomain: "first.example.com" }).where(eq(shops.orgId, orgId));
  await db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, other.orgId));

  const start = new Date(from), end = new Date(to);
  const before = new Date(start.getTime() - 1), last = new Date(end.getTime() - 1);
  const email = "private@example.test";
  const order = (id: string, number: number, currency: string, totalMinor: bigint, placedAt: Date) => ({
    orgId: id, id: randomUUID(), legacyId: BigInt(number), number, email, phone: "+15550123456", currency,
    subtotalMinor: totalMinor, totalMinor, stripeAmountTotalMinor: totalMinor, capturedMinor: totalMinor,
    financialStatus: "paid" as const, stripeCheckoutSessionId: randomUUID(), placedAt,
  });
  await db.insert(orders).values([
    order(orgId, 1, "USD", 1n, before), order(orgId, 2, "USD", 9007199254740992n, start),
    order(orgId, 3, "USD", 1n, last), order(orgId, 4, "CAD", 200n, last), order(orgId, 5, "USD", 1n, end),
    order(other.orgId, 1, "CAD", 800n, start),
  ]);
  const subscriptionId = randomUUID();
  await db.insert(webhookSubscriptions).values({ orgId, id: subscriptionId, legacyId: 1n, topic: "orders/create", callbackUrl: "https://hooks.example.test/orders" });
  const events = [before, start, last, end].map(createdAt => ({
    orgId, id: randomUUID(), topic: "orders/create", payload: { customer: { email, name: "Private shopper", address: "Private address" } },
    createdAt, deliveredAt: createdAt === start ? start : null,
  }));
  await db.insert(outbox).values(events);
  await db.insert(webhookDeliveries).values(events.map(({ id, createdAt }) => ({ orgId, subscriptionId, outboxId: id, createdAt })));

  const platformAppId = randomUUID();
  await db.insert(platformApps).values({ id: platformAppId, handle: "common", title: "Common", clientId: randomUUID() });
  const installed = [1n, 2n, 3n].map(legacyId => ({
    orgId, id: randomUUID(), legacyId, title: "Example", handle: `app-${legacyId}`, clientId: randomUUID(), createdBy: "Owner",
    kind: legacyId === 1n ? "oauth" as const : "custom" as const, platformAppId: legacyId === 1n ? platformAppId : null,
  }));
  await db.insert(apps).values(installed);
  await db.insert(appInstallations).values(installed.map(({ id, legacyId }) => ({
    orgId, id: randomUUID(), appId: id, legacyId, installedBy: "Owner", uninstalledAt: legacyId === 3n ? new Date() : null,
  })));

  const read = async (routes: ReturnType<typeof platformShopRoutes>, search = query) => {
    const res = await routes.request(path + search, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const raw = await res.text();
    assert.doesNotMatch(raw, /"(?:email|customer|phone|address|name)"\s*:|private@example\.test|Private shopper|Private address|15550123456/i);
    return JSON.parse(raw);
  };
  const routes = platformShopRoutes(app.db, key);
  const report = await read(routes);
  const none = {
    handle: null, myshopifyDomain: null, active: true, orders: { count: 0, gmvMinorByCurrency: {} },
    outbox: { events: 0, delivered: 0 }, webhooks: { deliveries: 0 }, apps: { installed: 0, platform: 0 },
  };
  const expected = [
    {
      orgId, handle: "first", myshopifyDomain: "first.example.com", active: true,
      orders: { count: 3, gmvMinorByCurrency: { USD: "9007199254740993", CAD: "200" } },
      outbox: { events: 2, delivered: 1 }, webhooks: { deliveries: 2 }, apps: { installed: 2, platform: 1 },
    },
    { ...none, orgId: other.orgId, active: false, orders: { count: 1, gmvMinorByCurrency: { CAD: "800" } } },
    { ...none, orgId: empty.orgId },
  ].sort((a, b) => a.orgId.localeCompare(b.orgId));
  const window = { from, to };
  const digest = `sha256:${paramsDigest({ window, shops: expected })}`;
  assert.equal(new Date(report.generatedAt).toISOString(), report.generatedAt);
  assert.deepEqual(report, { schema: "archway.commerce.usage.v1", window, generatedAt: report.generatedAt, shops: expected, digest });
  assert.equal((await read(routes)).digest, digest);
  assert.equal((await read(platformShopRoutes(db, key), "?from=2026-01-01T01:00:00%2B01:00&to=2026-02-01")).digest, digest);
  assert.notEqual((await read(routes, "?from=2026-01-01&to=2026-01-31")).digest, digest);
});

test("usage reports the labels the platform paid for, by currency, and leaves out a merchant's wallet and a shop's own provider", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "usage_labels");
  const db = admin.db;
  const { orgId } = await seedShop(db);
  const own = await seedShop(db);
  const accountId = randomUUID();
  await db.insert(shippingAccounts).values({ orgId, id: accountId, provider: "easypost_managed", externalAccountId: "user_private", mode: "test", billingMode: "platform_consolidated", markupBps: 500 });
  let n = 0n;
  const label = async (org: string, provider: string) => {
    const id = randomUUID(), orderId = randomUUID();
    await db.insert(orders).values({ orgId: org, id: orderId, legacyId: ++n, number: Number(n), currency: "USD", subtotalMinor: 0n, totalMinor: 0n, stripeAmountTotalMinor: 0n, capturedMinor: 0n,
      financialStatus: "paid", stripeCheckoutSessionId: randomUUID(), placedAt: new Date("2025-01-01") });
    await db.insert(shippingLabels).values({ orgId: org, id, orderId, direction: "outbound", reference: `out:${orderId}:1`, provider });
    return id;
  };
  type Entry = typeof shippingLabelLedger.$inferInsert;
  const entry = (shippingLabelId: string, cost: bigint, fee: bigint, over: Partial<Entry> = {}): Entry => ({
    orgId, shippingLabelId, shippingAccountId: accountId, entryType: "purchase", currency: "USD", carrierCostMinor: cost, platformFeeMinor: fee, billedMinor: cost + fee,
    billingMode: "platform_consolidated", createdAt: new Date(from), ...over,
  });
  const [a, b, c, late, wallet] = [await label(orgId, "archway_shipping"), await label(orgId, "archway_shipping"), await label(orgId, "archway_shipping"), await label(orgId, "archway_shipping"), await label(orgId, "archway_shipping")];
  await db.insert(shippingLabelLedger).values([
    entry(a, 9007199254740993n, 31n), entry(a, 120n, 6n, { entryType: "carrier_adjustment", providerReference: "adj_1" }), entry(b, 610n, 31n), entry(b, -610n, -31n, { entryType: "void_refund" }), entry(c, 700n, 35n, { currency: "CAD" }),
    entry(late, 900n, 45n, { createdAt: new Date(to) }), entry(wallet, 800n, 0n, { billingMode: "merchant_wallet" }),
    entry(await label(own.orgId, "easypost"), 500n, 0n, { orgId: own.orgId, shippingAccountId: null, billingMode: "byok" }),
  ]);
  const res = await platformShopRoutes(app.db, key).request(path + query, { headers: { authorization: `Bearer ${key}` } });
  const raw = await res.text();
  assert.equal(res.status, 200, raw);
  const byOrg = Object.fromEntries((JSON.parse(raw).shops as { orgId: string; shippingLabels?: unknown }[]).map(shop => [shop.orgId, shop]));
  assert.deepEqual(byOrg[orgId].shippingLabels, {
    purchasedCount: 3, voidedCount: 1, adjustmentCount: 1, carrierCostMinor: { USD: "9007199254741113", CAD: "700" },
    platformFeeMinor: { USD: "37", CAD: "35" }, billedMinor: { USD: "9007199254741150", CAD: "735" },
  });
  assert.equal("shippingLabels" in byOrg[own.orgId], false, "a shop with none keeps the shape it had");
  assert.doesNotMatch(raw, /user_private/);
});
