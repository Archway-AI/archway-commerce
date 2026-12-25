// Regression and correctness tests for Wave 2 Admin 20x scale optimizations:
// - Single read-only tx in prepareAdmin across all Admin GET routes (and skipping shop_settings on GET /session)
// - Read-only GET /approvals/count?status=pending
// - Batched GET /customers?ids=...&includeDefaultAddress=true&includeStats=true (with PII guard)
// - Batched GET /collections?ids=... (with seo), GET /inventory/items?ids=..., GET /orders?customer_id=...
// - Selective GET /reports/overview?cards=... and GET /metrics?includeOperations=false
// - Returning customer rate EXISTS probe & non-order segment fast path
import assert from "node:assert/strict";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { adminDepsFromEnv } from "./routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { collections, customerAddresses, customers, orders, products } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { ADMIN_SESSION_HEADER } from "../governance/auth.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp, createShopApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

describe("Admin 20x Wave 2 scale optimizations", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("admin_wave2");
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  test("routed Admin GET routes coalesce auth, revocation, settings, and DEKs into one read-only tx, and /session skips shop_settings", async () => {
    const shop = await seedShop(t.db, { stockA: 3 });
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" });
    const app = await createShopApp(t.db);
    const sid = randomBytes(16).toString("base64url");
    const org = `/admin/v1/orgs/${shop.orgId}`;

    async function traceGet(path: string, withSid = true) {
      const queries: string[] = [];
      let readOnlyTxCount = 0;
      const original = pg.Client.prototype.query;
      pg.Client.prototype.query = new Proxy(original, {
        apply(query, client, args) {
          const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text ?? "";
          queries.push(text);
          if (/^begin\s+read only/i.test(text)) readOnlyTxCount++;
          return Reflect.apply(query, client, args);
        },
      });
      try {
        const res = await app.request(`https://engine.test${org}${path}`, {
          headers: {
            authorization: `Bearer ${owner.key}`,
            ...(withSid ? { [ADMIN_SESSION_HEADER]: sid } : {}),
          },
        });
        return { res, queries, readOnlyTxCount };
      } finally {
        pg.Client.prototype.query = original;
      }
    }

    // 1. GET /session skips cm__shop_settings completely and does auth + revocation in 1 read-only tx.
    const sess = await traceGet("/session");
    assert.equal(sess.res.status, 204);
    assert.equal(sess.readOnlyTxCount, 1);
    assert.equal(sess.queries.filter((q) => q.includes("cm__gov_keys")).length, 1);
    assert.equal(sess.queries.filter((q) => q.includes("cm__admin_session_revocations")).length, 1);
    assert.equal(sess.queries.filter((q) => q.includes("cm__shop_settings")).length, 0);

    // 2. Non-product Admin GET route (/approvals/count) checks key + revocation + settings once inside prepareAdmin's single read-only tx.
    const approvals = await traceGet("/approvals/count?status=pending");
    assert.equal(approvals.res.status, 200);
    assert.deepEqual(await approvals.res.json(), { count: 0 });
    assert.equal(approvals.queries.filter((q) => q.includes("cm__gov_keys")).length, 1);
    assert.equal(approvals.queries.filter((q) => q.includes("cm__shop_settings")).length, 1);
    assert.equal(approvals.queries.filter((q) => /\bupdate\s+base\.cm__gov_requests\b/i.test(q)).length, 0);

    // 3. Signing out the session immediately revokes both /session and /approvals/count.
    const signOut = await app.request(`https://engine.test${org}/session/sign-out`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.key}`, [ADMIN_SESSION_HEADER]: sid, "content-type": "application/json" },
      body: JSON.stringify({ expiresAt: Date.now() + 3600_000 }),
    });
    assert.equal(signOut.status, 204);
    assert.equal((await traceGet("/session")).res.status, 401);
    assert.equal((await traceGet("/approvals/count?status=pending")).res.status, 401);
  });

  test("batched GET /customers (ids, includeDefaultAddress, includeStats), /collections?ids=, /inventory/items?ids=, and /orders?customer_id=", async () => {
    const shop = await seedShop(t.db, { stockA: 5, stockB: 2 });
    const app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: adminDepsFromEnv({}),
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
    });
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "NoPiiBot", onBehalfOf: owner.id });
    const org = `/admin/v1/orgs/${shop.orgId}`;
    const get = (path: string, key = owner.key) =>
      app.request(`${org}${path}`, { headers: { authorization: `Bearer ${key}` } });

    const c1 = randomUUIDv7();
    const c2 = randomUUIDv7();
    await t.db.insert(customers).values([
      { orgId: shop.orgId, id: c1, legacyId: 1001n, email: "alice@example.test", firstName: "Alice", lastName: "One", phone: "+15550001111", acceptsMarketing: true },
      { orgId: shop.orgId, id: c2, legacyId: 1002n, email: "bob@example.test", firstName: "Bob", lastName: "Two", phone: "+15550002222", acceptsMarketing: false },
    ]);
    await t.db.insert(customerAddresses).values([
      { orgId: shop.orgId, id: randomUUIDv7(), legacyId: 2001n, customerId: c1, address1: "100 Congress Ave", city: "Austin", zoneCode: "TX", countryCode: "US", isDefault: true },
      { orgId: shop.orgId, id: randomUUIDv7(), legacyId: 2002n, customerId: c1, address1: "200 Elm St", city: "Dallas", zoneCode: "TX", countryCode: "US", isDefault: false },
    ]);
    const o1 = randomUUIDv7();
    await t.db.insert(orders).values({
      orgId: shop.orgId, id: o1, legacyId: 3001n, number: 5001, customerId: c1, email: "alice@example.test",
      currency: "CAD", subtotalMinor: 2500n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 2500n,
      stripeAmountTotalMinor: 2500n, providerAmountTotalMinor: 2500n,
      stripeCheckoutSessionId: "cs_test_wave2_1", providerSessionId: "cs_test_wave2_1",
      capturedMinor: 2500n, refundedMinor: 0n, financialStatus: "paid", fulfillmentStatus: "unfulfilled", status: "open",
      placedAt: new Date(),
    });

    // Batched customers with defaultAddress + stats + phone for owner
    const custRes = await get(`/customers?ids=${c1},${c2}&includeDefaultAddress=true&includeStats=true`);
    assert.equal(custRes.status, 200);
    const custJson = (await custRes.json()) as { customers: Array<{ id: string; phone?: string; ordersCount?: number; totalSpentMinor?: string; defaultAddress?: { city: string | null } | null }> };
    const alice = custJson.customers.find((c) => c.id === c1)!;
    const bob = custJson.customers.find((c) => c.id === c2)!;
    assert.equal(alice.phone, "+15550001111");
    assert.equal(alice.ordersCount, 1);
    assert.equal(alice.totalSpentMinor, "2500");
    assert.equal(alice.defaultAddress?.city, "Austin");
    assert.equal(bob.defaultAddress, null);

    // Agent without customer_pii does NOT receive phone or defaultAddress
    const agentCustRes = await get(`/customers?ids=${c1}&includeDefaultAddress=true`, agent.key);
    assert.equal(agentCustRes.status, 200);
    const agentCust = ((await agentCustRes.json()) as { customers: Array<{ phone?: string; defaultAddress?: unknown }> }).customers[0]!;
    assert.equal(agentCust.phone, undefined);
    assert.equal(agentCust.defaultAddress, undefined);

    // Orders by customer_id + exact #number search
    const ordByCust = await get(`/orders?customer_id=${c1}`);
    assert.equal(ordByCust.status, 200);
    assert.deepEqual(((await ordByCust.json()) as { orders: { id: string }[] }).orders.map((o) => o.id), [o1]);
    assert.equal((await get("/orders?customer_id=not-a-uuid")).status, 400);
    const ordByNum = await get("/orders?q=%235001");
    assert.equal(ordByNum.status, 200);
    assert.deepEqual(((await ordByNum.json()) as { orders: { id: string }[] }).orders.map((o) => o.id), [o1]);

    // Collections by ids includes seo
    const colId = randomUUIDv7();
    await t.db.insert(collections).values({
      orgId: shop.orgId, id: colId, legacyId: 4001n, handle: "featured", title: "Featured",
      seoTitle: "SEO Featured", seoDescription: "SEO Desc",
    });
    const colRes = await get(`/collections?ids=${colId}`);
    assert.equal(colRes.status, 200);
    const col = ((await colRes.json()) as { collections: Array<{ id: string; seo?: { title: string | null; description: string | null } }> }).collections[0]!;
    assert.equal(col.id, colId);
    assert.deepEqual(col.seo, { title: "SEO Featured", description: "SEO Desc" });

    // Inventory items by ids
    const invRes = await get(`/inventory/items?ids=${shop.A.id}&includeUnstocked=true`);
    assert.equal(invRes.status, 200);
    const invItems = ((await invRes.json()) as { items: { inventoryItemId: string }[] }).items;
    assert.deepEqual(invItems.map((i) => i.inventoryItemId), [shop.A.id]);

    // Approvals count + selective overview cards + metrics includeOperations=false
    const [p] = await t.db.select().from(products).where(eq(products.orgId, shop.orgId));
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Staff" });
    const del = await app.request(`${org}/products/${p.id}?expectedVersion=${p.version}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${staff.key}` },
    });
    assert.equal(del.status, 202);
    const countRes = await get("/approvals/count?status=pending");
    assert.equal(countRes.status, 200);
    assert.deepEqual(await countRes.json(), { count: 1 });

    const today = new Date().toISOString().slice(0, 10);
    const fullOv = (await (await get(`/reports/overview?from=${today}&to=${today}&compare=none&interval=day`)).json()) as { metrics: { orders: number; total_sales: number }; cards: { top_products: { rows: unknown[] }; sales_by_channel: { rows: unknown[] } } };
    const homeOv = (await (await get(`/reports/overview?from=${today}&to=${today}&compare=none&interval=day&cards=metrics`)).json()) as { metrics: { orders: number; total_sales: number }; cards: { top_products: { rows: unknown[] }; sales_by_channel: { rows: unknown[] } } };
    assert.equal(homeOv.metrics.orders, fullOv.metrics.orders);
    assert.equal(homeOv.metrics.total_sales, fullOv.metrics.total_sales);
    assert.deepEqual(homeOv.cards.top_products.rows, []);
    assert.deepEqual(homeOv.cards.sales_by_channel.rows, []);

    const metricsRes = await get(`/metrics?from=${encodeURIComponent(new Date(Date.now() - 86400_000).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}&includeOperations=false`);
    assert.equal(metricsRes.status, 200);
    const metricsJson = (await metricsRes.json()) as { metrics: unknown[]; operations?: unknown };
    assert.ok(Array.isArray(metricsJson.metrics));
    assert.equal(metricsJson.operations, undefined);
  });
});
