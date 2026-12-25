// The seven Admin CSV exports stream their rows from a ReadableStream whose pull() and cancel() run after the route handler has returned. Under forced
// tenant row-level security (a NOSUPERUSER NOBYPASSRLS app role plus db/activation/tenant_rls.sql) a statement sees only the rows of the org bound
// around it, so a stream that is pulled outside withOrg(orgId) saw no rows: the file held its headers only, or stopped after the first page.
// Two orgs share ONE database here. Every export of org A must hold exactly org A's rows (the same rows the owner role reads) and none of org B's.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { seedShop } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { assertRestricted, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { orders, urlRedirects } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { parseCsvRecords } from "./csv.ts";

// createApp(db) serves through createShopApp, whose scopedResponse snapshots the request scope for the response body and so would hide the bug. Passing
// deps serves the routes themselves, the way an adapter that pulls the body after the handler returns meets them.
const bare = (db: Parameters<typeof createApp>[0]) => createApp(db, undefined, { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });

type Rows = Record<string, string>[];
const RESOURCES = ["products", "orders", "customers", "discounts", "gift-cards", "inventory", "redirects"] as const;
type Resource = (typeof RESOURCES)[number];
const REDIRECTS_PER_ORG = 260; // the export reads redirects 250 at a time, so each org's file needs a second page

type Tenant = { orgId: string; tag: string; key: string; marker: string };
let ctx: Awaited<ReturnType<typeof restrictedTestDatabase>>;
let ownerApp: Awaited<ReturnType<typeof createApp>>; // the owner role: sees every row, the baseline for what each export must hold
let restrictedApp: Awaited<ReturnType<typeof createApp>>; // the app role under forced RLS: what production serves
let a: Tenant;
let b: Tenant;

async function seedTenant(tag: string): Promise<Tenant> {
  const shop = await seedShop(ctx.admin.db);
  const marker = `zz${tag}${shop.orgId.slice(0, 8)}`;
  const key = testKey(`export-rls-${tag}-${shop.orgId}`);
  await seedKey(ctx.admin.db, shop.orgId, key);
  const pool = ctx.admin.pool;
  // seedShop's product and discount codes are named alike in every org: make them this org's own.
  await pool.query(`update base.cm__products set handle = $2, title = $3 where org_id = $1`, [shop.orgId, `tee-${marker}`, `Tee ${marker}`]);
  await pool.query(`update base.cm__discount_codes set code = code || $2 where org_id = $1`, [shop.orgId, marker.toUpperCase()]);
  const t: Tenant = { orgId: shop.orgId, tag, key, marker };
  const call = async (path: string, body: unknown) => {
    const res = await ownerApp.request(`/admin/v1/orgs/${t.orgId}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 201, `${path}: ${await res.clone().text()}`);
  };
  for (let i = 0; i < 3; i++) {
    await call("/products", { title: `Shirt ${i} ${marker}`, handle: `shirt-${i}-${marker}`, vendor: `Vendor ${marker}` });
    await call("/customers", { email: `buyer${i}.${marker}@example.com` });
    await call("/discounts", { kind: "percentage", code: `DISC${i}${marker.toUpperCase()}`, percentOff: 10 });
    await call("/gift-cards", { initialValue: "25.00", note: `card ${i} ${marker}` });
  }
  const at = new Date(Date.UTC(2026, 5, 1, 12));
  await ctx.admin.db.insert(orders).values(Array.from({ length: 3 }, (_, i) => ({
    orgId: t.orgId, id: randomUUIDv7(), legacyId: BigInt(9_100_000 + i + (tag === "b" ? 100 : 0)), number: 2001 + i, email: `order${i}.${marker}@example.com`,
    currency: "USD", subtotalMinor: 1000n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 1000n, capturedMinor: 1000n, refundedMinor: 0n,
    stripeAmountTotalMinor: 1000n, stripeCheckoutSessionId: `cs_rls_${tag}_${i}`, financialStatus: "paid" as const, fulfillmentStatus: "unfulfilled" as const,
    status: "open" as const, placedAt: at, createdAt: at, updatedAt: at,
  })));
  await ctx.admin.db.insert(urlRedirects).values(Array.from({ length: REDIRECTS_PER_ORG }, (_, i) => ({
    orgId: t.orgId, id: randomUUIDv7(), legacyId: BigInt(i + 1), path: `/old/${marker}/${String(i).padStart(4, "0")}`, target: `/new/${marker}/${i}`,
  })));
  return t;
}

async function exportOf(app: typeof restrictedApp, tenant: Tenant, resource: Resource, key = tenant.key): Promise<{ status: number; text: string; rows: Rows }> {
  const res = await app.request(`/admin/v1/orgs/${tenant.orgId}/${resource}/export.csv`, { headers: { authorization: `Bearer ${key}` } });
  const text = await res.text(); // read after the handler has returned: the stream is pulled outside the request's own scope
  return { status: res.status, text, rows: res.status === 200 ? parseCsvRecords(text).records : [] };
}

before(async (t) => {
  ctx = await restrictedTestDatabase(t as never, "exportrls", { max: 5 });
  ownerApp = await bare(ctx.admin.db);
  a = await seedTenant("a");
  b = await seedTenant("b");
  await ctx.admin.pool.query(readFileSync(new URL("../../db/activation/tenant_rls.sql", import.meta.url), "utf8"));
  restrictedApp = await bare(ctx.app.db);
});

describe("CSV exports under forced tenant RLS, two orgs in one database", () => {
  test("the app role is restricted, and a statement bound to no org sees no tenant row", async () => {
    await assertRestricted(ctx.app.pool, ctx.role);
    const unbound = await ctx.app.pool.query("select count(*)::int as n from base.cm__url_redirects");
    assert.equal(unbound.rows[0].n, 0, "forced RLS hides every row from a statement with no org bound");
    const admin = await ctx.admin.pool.query("select count(*)::int as n from base.cm__url_redirects");
    assert.equal(admin.rows[0].n, REDIRECTS_PER_ORG * 2, "both orgs' rows are really there");
  });

  for (const resource of RESOURCES) {
    test(`${resource}/export.csv holds org A's exact rows and none of org B's`, async () => {
      const baseline = await exportOf(ownerApp, a, resource);
      assert.equal(baseline.status, 200);
      assert.ok(baseline.rows.length >= (resource === "inventory" ? 2 : 3), `org A has ${resource} rows to export (${baseline.rows.length})`);
      assert.ok(baseline.text.toLowerCase().includes(a.marker), "org A's own markers are in the baseline");

      const got = await exportOf(restrictedApp, a, resource);
      assert.equal(got.status, 200);
      assert.deepEqual(got.rows, baseline.rows, "every data row org A's owner role reads, in the same order");
      assert.ok(got.text.toLowerCase().includes(a.marker));
      assert.ok(!got.text.toLowerCase().includes(b.marker), "no identifier of org B");
      assert.ok(!got.text.includes(b.orgId));
    });

    test(`${resource}/export.csv refuses org B's key on org A's path`, async () => {
      const res = await restrictedApp.request(`/admin/v1/orgs/${a.orgId}/${resource}/export.csv`, { headers: { authorization: `Bearer ${b.key}` } });
      assert.equal(res.status, 401);
      assert.ok(!(await res.text()).includes(a.marker));
    });
  }

  test("org B's export holds org B's rows, not org A's", async () => {
    const got = await exportOf(restrictedApp, b, "products");
    assert.ok(got.text.includes(b.marker));
    assert.ok(!got.text.includes(a.marker));
  });

  test("a redirect export longer than one page streams every row across several pull() calls", async () => {
    const got = await exportOf(restrictedApp, a, "redirects");
    assert.equal(got.rows.length, REDIRECTS_PER_ORG);
    assert.equal(new Set(got.rows.map((r) => Object.values(r)[0])).size, REDIRECTS_PER_ORG, "no row repeated or skipped at the page boundary");
    assert.ok(got.rows.every((r) => Object.values(r).join(",").includes(a.marker)));
  });

  test("cancelling a stream part way through closes it cleanly under forced RLS", async () => {
    const res = await restrictedApp.request(`/admin/v1/orgs/${a.orgId}/redirects/export.csv`, { headers: { authorization: `Bearer ${a.key}` } });
    const reader = res.body!.getReader();
    assert.ok((await reader.read()).value, "the first chunk arrives");
    await reader.read();
    await reader.cancel();
    const again = await exportOf(restrictedApp, a, "redirects");
    assert.equal(again.rows.length, REDIRECTS_PER_ORG, "the pool is intact for the next export");
  });
});
