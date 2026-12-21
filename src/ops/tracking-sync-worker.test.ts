import assert from "node:assert/strict";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { Mailbox } from "../customer/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { fulfillments, orders } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { createShopApp } from "../server.ts";
import { TRACKING_CRON_PATH } from "./cron.ts";
import { withOrg } from "../db/org-scope.ts";
import { expandSettings, withShopSettings } from "../shop/settings.ts";
import { syncScheduledTracking, syncShopTracking } from "./tracking-sync-worker.ts";

test("admin sync and scheduled polling use sealed credentials under RLS and isolate provider failures", async t => {
  const old = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (old === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = old;
  });
  const { admin, app } = await restrictedTestDatabase(t, "tracking");
  const cron = randomBytes(24).toString("hex");
  const mailbox = new Mailbox();
  const server = await createShopApp(app.db, {
    env: { CRON_SECRET: cron },
    forShop(_orgId, _checkout, ops) {
      ops.email = { transport: mailbox, from: "orders@example.test", allowedRecipients: null, publicUrl: "https://example.test" };
    },
  });
  const setup = async (provider: "shipengine" | "easypost", trackingNumber: string) => {
    const { orgId, locationId } = await seedShop(admin.db);
    const owner = testKey(orgId);
    await seedKey(admin.db, orgId, owner);
    const key = randomBytes(16).toString("hex");
    const call = async (method: string, path: string, body: unknown) => {
      const response = await server.request(`/admin/v1/orgs/${orgId}${path}`, {
        method, headers: { authorization: "Bearer " + owner, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, path);
      return response.json();
    };
    await call("PATCH", "/settings", { shipping: { trackingProvider: provider } });
    await call("POST", "/settings/secrets", { name: "shipping." + provider + "ApiKey", value: key });
    const orderId = randomUUIDv7();
    const id = randomUUIDv7();
    await admin.db.insert(orders).values({
      orgId, id: orderId, number: 4501, email: provider + "@example.test", legacyId: 4501n, placedAt: new Date(),
      currency: "CAD", subtotalMinor: 1031n, totalMinor: 1031n, stripeAmountTotalMinor: 1031n, capturedMinor: 1031n,
      financialStatus: "paid", stripeCheckoutSessionId: "cs_test_" + orderId,
    });
    await admin.db.insert(fulfillments).values({ orgId, id, orderId, locationId, status: "success", notifyCustomer: true, trackingCompany: "UPS", trackingNumber });
    return {
      orgId, id, trackingNumber, key,
      sync: () => call("POST", "/fulfillments/sync-tracking", { fulfillmentId: id }),
      status: async () => (await admin.db.select().from(fulfillments).where(eq(fulfillments.id, id)))[0].shipmentStatus,
    };
  };
  const a = await setup("shipengine", "1Z999AA10123456784");
  const b = await setup("easypost", "1Z999AA10123456785");
  const seen: string[] = [];
  let phase = 0;
  let replaceNumber = false;
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const time = new Date(Date.UTC(2025, 1, 1, phase)).toISOString();
    if (url.origin === "https://api.shipengine.com" && headers.get("api-key") === a.key && url.searchParams.get("tracking_number") === a.trackingNumber) {
      seen.push("a");
      if (replaceNumber) await admin.db.update(fulfillments).set({ trackingNumber: "REPLACED" }).where(eq(fulfillments.id, a.id));
      if (phase === 1) return new Response(null, { status: 429 });
      return Response.json({ events: [{ occurred_at: time, status_code: phase ? "DE" : "IT" }] });
    }
    if (url.origin === "https://api.easypost.com" && headers.get("authorization") === "Basic " + Buffer.from(b.key + ":").toString("base64") && url.searchParams.get("tracking_code") === b.trackingNumber) {
      seen.push("b");
      return Response.json({ trackers: [{ carrier: "UPS", tracking_code: b.trackingNumber, tracking_details: [
        { datetime: time, status: phase ? "delivered" : "in_transit" },
      ] }] });
    }
    throw new Error("unexpected carrier request");
  });
  assert.equal((await server.request(TRACKING_CRON_PATH)).status, 401);
  assert.equal((await syncScheduledTracking(app.db, { budgetMs: 0 })).shops, 0);
  assert.deepEqual(seen, []);
  for (const shop of [a, b]) {
    assert.equal((await shop.sync()).recorded, 1);
    assert.equal(await shop.status(), "in_transit");
  }
  const run = async () => {
    phase++;
    const response = await server.request(TRACKING_CRON_PATH, { headers: { authorization: "Bearer " + cron } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    await settleBackgroundEmails();
    const { shops } = await response.json();
    assert.equal(shops.length, 2);
    const counts = { checked: 0, recorded: 0, failed: 0 };
    for (const shop of shops) {
      assert.equal(shop.status, 200);
      counts.checked += shop.result.checked;
      counts.recorded += shop.result.recorded;
      counts.failed += shop.result.failed;
    }
    return counts;
  };
  const first = await run();
  assert.equal(first.failed, 1);
  assert.equal(first.recorded, 1);
  assert.deepEqual(seen.sort(), ["a", "a", "b", "b"]);
  assert.equal(await a.status(), "in_transit");
  assert.equal(await b.status(), "delivered");
  assert.equal((await run()).recorded, 1);
  assert.equal(await a.status(), "delivered");
  assert.equal((await run()).checked, 0);
  assert.deepEqual(mailbox.sent.map(m => m.subject), ["Order #4501 has been delivered", "Order #4501 has been delivered"]);
  // Replacing the number before a slow poll returns must leave the new parcel untouched.
  await admin.db.update(fulfillments).set({ shipmentStatus: null }).where(eq(fulfillments.id, a.id));
  replaceNumber = true;
  assert.equal((await run()).recorded, 0);
  assert.equal(await a.status(), null);
  replaceNumber = false;
  await admin.db.update(fulfillments).set({ trackingNumber: a.trackingNumber }).where(eq(fulfillments.id, a.id));
  const standalone = await syncScheduledTracking(app.db);
  assert.equal(standalone.recorded, 1);
  await settleBackgroundEmails();
  assert.equal(await a.status(), "delivered");
  const slots = await admin.pool.query("select org_id from base.cm__shop_cron_schedule where job = 'tracking-sync'");
  assert.deepEqual(slots.rows.map(row => row.org_id).sort(), [a.orgId, b.orgId].sort());
});

for (const { scenario, rotate } of [
  { scenario: "skip 60 custom couriers", rotate: false },
  { scenario: "rotate five unchanged shipments in pairs", rotate: true },
]) {
  test("scheduled tracking under RLS can " + scenario, async t => {
    const { admin, app } = await restrictedTestDatabase(t, "tracking_rotation");
    const { orgId, locationId } = await seedShop(admin.db);
    const orderId = randomUUIDv7();
    await admin.db.insert(orders).values({
      orgId, id: orderId, number: 4501, legacyId: 4501n, email: "buyer@example.test", placedAt: new Date(),
      currency: "CAD", subtotalMinor: 1031n, totalMinor: 1031n, stripeAmountTotalMinor: 1031n, capturedMinor: 1031n,
      financialStatus: "paid", stripeCheckoutSessionId: "cs_test_" + orderId,
    });
    const ids = Array.from({ length: rotate ? 5 : 61 }, () => randomUUIDv7()).sort();
    const shipments = ids.map((id, i) => ({
      orgId, id, locationId, orderId, status: "success" as const, updatedAt: new Date(2025, 0, i + 1),
      trackingCompany: rotate || i === 60 ? "UPS" : "Custom Courier",
      trackingNumber: rotate || i === 60 ? "1Z999AA101234567" + i : "CUSTOM" + i,
    }));
    await admin.db.insert(fulfillments).values(shipments);
    const seen: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL) => {
      seen.push(url.searchParams.get("tracking_number")!);
      return Response.json({ events: rotate ? [] : [{ occurred_at: "2025-04-01T12:00:00Z", status_code: "IT" }] });
    });
    const settings = expandSettings({ "shipping.trackingProvider": "shipengine", "shipping.shipengineApiKey": "fixture" });
    const run = (limit?: number) => withOrg(orgId, () => withShopSettings(orgId, settings, () =>
      syncShopTracking(app.db, orgId, Date.now() + 5000, undefined, { limit })));
    if (rotate) {
      for (let i = 0; i < 3; i++) assert.equal((await run(2)).checked, 2);
      assert.deepEqual(seen, [...shipments, shipments[0]].map(f => f.trackingNumber));
      assert.equal((await run()).checked, 5);
      const cursors = await admin.pool.query("select job from base.cm__shop_cron_schedule where org_id = $1 and job like 'tracking-sync-cursor:%'", [orgId]);
      assert.equal(cursors.rowCount, 0);
    } else {
      const result = await run();
      await settleBackgroundEmails();
      assert.deepEqual(seen, [shipments[60].trackingNumber]);
      assert.deepEqual(result, { checked: 1, skipped: 60, recorded: 1, failed: 0 });
      const [ups] = await admin.db.select().from(fulfillments).where(eq(fulfillments.id, ids[60]));
      assert.equal(ups.shipmentStatus, "in_transit");
    }
  });
}
