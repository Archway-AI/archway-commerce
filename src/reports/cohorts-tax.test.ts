import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { world, type World } from "../bundles/test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { customers, govKeys, orderEdits, orderLines, orders, refunds, shops } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { mailingAddress } from "../orders/address.ts";
import { customerCohorts, parseRange, taxLiability } from "./reports.ts";

test("reports respect the bound tenant under row-level security", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "report_scope");
  const { orgId } = await seedShop(admin.db);
  const other = await seedShop(admin.db);
  const sale = {
    orgId, email: "guest@example.com", currency: "CAD", financialStatus: "paid" as const,
    subtotalMinor: 100n, totalMinor: 100n, stripeAmountTotalMinor: 100n,
  };
  await admin.db.insert(orders).values([
    { ...sale, id: randomUUID(), legacyId: 1n, number: 1, placedAt: new Date("2020-01-01"), stripeCheckoutSessionId: randomUUID() },
    { ...sale, id: randomUUID(), legacyId: 2n, number: 2, placedAt: new Date("2100-01-01"), stripeCheckoutSessionId: randomUUID() },
  ]);
  const range = parseRange(() => undefined);
  const cohorts = () => customerCohorts(app.db, orgId, range);
  const liability = () => taxLiability(app.db, orgId, range);
  assert.equal((await withOrg(orgId, cohorts)).totals.totalRevenueMinor, 100);
  assert.equal((await withOrg(orgId, liability)).rows.length, 1);
  assert.deepEqual((await withOrg(other.orgId, cohorts)).cohorts, []);
  assert.deepEqual((await withOrg(other.orgId, liability)).rows, []);
});

describe("customer cohorts and tax liability", () => {
  let w: World;
  const range = "from=2026-01-01&to=2026-03-31";
  const get = async (path: string) => {
    const res = await w.api("GET", "/reports/" + path);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };

  before(async () => {
    w = await world("cohorttax");
    const { db } = w.t;
    const { orgId } = w.shop;
    const other = await seedShop(db);
    await db.update(shops).set({ ianaTimezone: "America/Toronto" }).where(eq(shops.orgId, orgId));
    const customerId = randomUUID();
    await db.insert(customers).values({ orgId, id: customerId, legacyId: 1n, email: "a@example.com" });
    const order = (number: number, name: string, at: string, overrides: Partial<typeof orders.$inferInsert> = {}): typeof orders.$inferInsert => ({
      orgId, number, id: randomUUID(), legacyId: BigInt(number), email: name + "@example.com", placedAt: new Date(at),
      financialStatus: "paid", stripeCheckoutSessionId: randomUUID(), stripeAmountTotalMinor: overrides.totalMinor ?? 1500n,
      currency: "CAD", subtotalMinor: 1000n, shippingMinor: 500n, totalMinor: 1500n, ...overrides,
    });
    const billingAddress = mailingAddress({ countryCode: "US", provinceCode: "CA" });
    const sale = order(1, "a", "2026-01-01T05:00Z", {
      customerId, discountMinor: 100n, taxMinor: 140n, shippingTaxMinor: 50n, totalMinor: 1540n,
      shippingAddress: mailingAddress({ countryCode: "CA", provinceCode: "ON" }), billingAddress,
    });
    await db.insert(orders).values([
      sale,
      order(2, "changed", "2026-01-03T10:00Z", { customerId, billingAddress, taxesIncluded: true }),
      order(3, "b", "2026-01-10T10:00Z"),
      order(4, "c", "2026-02-01T04:59Z"),
      order(5, "b", "2026-03-22T12:00Z"),
      order(6, "b", "2026-04-01T03:59Z"),
      order(7, "b", "2026-04-01T04:00Z"),
      order(8, "d", "2026-03-10T12:00Z", {
        currency: "USD", shopCurrency: "CAD", shopSubtotalMinor: 1300n, shopShippingMinor: 650n,
        shopDiscountMinor: 0n, shopTaxMinor: 0n, shopTotalMinor: 1950n,
      }),
      order(9, "old", "2026-01-01T04:59Z"),
      order(10, "old", "2026-03-10T12:00Z"),
      order(11, "d", "2026-01-05T12:00Z", { status: "cancelled" }),
      order(12, "d", "2026-01-06T12:00Z", { financialStatus: "voided" }),
      order(13, "d", "2026-01-07T12:00Z", { shopifyHistory: { test: true } }),
      order(14, "other", "2026-01-08T12:00Z", { orgId: other.orgId }),
      order(15, "b", "2027-02-01T12:00Z"),
    ]);
    await db.insert(orderLines).values({
      orgId,
      id: randomUUID(),
      orderId: sale.id,
      productTitle: "Taxed Jacket",
      variantTitle: "Default",
      quantity: 1,
      unitPriceMinor: 1000n,
      discountMinor: 100n,
      taxMinor: 90n,
      taxRecoveryState: "known",
    });
    const event = { orgId, orderId: sale.id, createdAt: new Date("2026-02-02T12:00Z") };
    await db.insert(refunds).values([
      { ...event, id: randomUUID(), amountMinor: 440n, taxMinor: 40n, status: "succeeded" },
      { ...event, id: randomUUID(), amountMinor: 110n, taxMinor: 10n, status: "failed" },
      { ...event, id: randomUUID(), amountMinor: 110n, taxMinor: 10n, status: "succeeded", createdAt: new Date("2026-04-01T04:00Z") },
    ]);
    await db.insert(orderEdits).values([
      { ...event, id: randomUUID(), actor: "staff", changes: [], priceDifferenceMinor: -110n, taxDifferenceMinor: -10n },
      { ...event, id: randomUUID(), actor: "staff", changes: [], priceDifferenceMinor: 55n, taxDifferenceMinor: 5n },
    ]);
  });
  after(async () => { await w.t.drop(); });

  test("first acquisition is historical, keyed by customer ID or guest email, and measured in shop currency", async () => {
    const report = await get("customer-cohorts?" + range);
    assert.equal(report.timezone, "America/Toronto");
    assert.equal(report.currency, "CAD");
    assert.equal(report.cohorts.length, 2);
    const january = report.cohorts.find((c: { cohortMonth: string }) => c.cohortMonth === "2026-01");
    assert.deepEqual(january, {
      cohortMonth: "2026-01", customers: 3, firstOrderRevenueMinor: 4540, totalRevenueMinor: 9040, ltvMinor: 3013,
      periods: [
        { monthOffset: 0, activeCustomers: 3, orders: 4, revenueMinor: 6040, retentionBps: 10000 },
        { monthOffset: 1, activeCustomers: 0, orders: 0, revenueMinor: 0, retentionBps: 0 },
        { monthOffset: 2, activeCustomers: 1, orders: 2, revenueMinor: 3000, retentionBps: 3333 },
      ],
    });
    const march = report.cohorts.find((c: { cohortMonth: string }) => c.cohortMonth === "2026-03");
    assert.equal(march.periods.length, 1);
    assert.equal(march.firstOrderRevenueMinor, 1950);
    assert.deepEqual(report.totals, { customers: 4, firstOrderRevenueMinor: 6490, totalRevenueMinor: 10990, ltvMinor: 2747 });
  });

  test("the retention horizon caps buckets but keeps later revenue", async () => {
    const report = await get("customer-cohorts?from=2026-01-01&to=2027-02-28");
    const january = report.cohorts.find((c: { cohortMonth: string }) => c.cohortMonth === "2026-01");
    assert.equal(january.periods.length, 13);
    assert.equal(january.periods.at(-1).monthOffset, 12);
    assert.equal(january.totalRevenueMinor, 12040);
    assert.deepEqual((await get("customer-cohorts?from=2026-02-01&to=2026-02-28")).cohorts, []);
  });

  test("jurisdictions prefer shipping, fall back to billing, and total currencies separately", async () => {
    const report = await get("tax-liability?" + range);
    assert.match(report.note, /ship/i);
    assert.equal(report.rows.length, 4);
    const ontario = report.rows.find((r: { provinceCode: string }) => r.provinceCode === "ON");
    assert.equal(ontario.countryCode, "CA");
    assert.equal(ontario.orderCount, 1);
    assert.equal(ontario.grossSalesMinor, 1400);
    assert.equal(ontario.taxableSalesMinor, 950);
    assert.equal(ontario.shippingTaxMinor, 50);
    assert.equal(ontario.grossTaxMinor, 140);
    assert.equal(ontario.refundedTaxMinor, 45);
    assert.equal(ontario.netTaxLiabilityMinor, 95);
    assert.equal(ontario.effectiveRateBps, 1000);
    assert.ok(report.rows.some((r: Record<string, unknown>) => r.countryCode === "US" && r.provinceCode === "CA" && r.taxesIncluded));
    assert.ok(report.rows.some((r: Record<string, unknown>) => r.countryCode === "UNSPECIFIED" && r.provinceCode === "UNSPECIFIED" && r.orderCount === 5));
    assert.equal(report.totals.length, 2);
    const cad = report.totals.find((r: { currency: string }) => r.currency === "CAD");
    assert.equal(cad.orderCount, 7);
    assert.equal(cad.grossSalesMinor, 10400);
    assert.equal(cad.taxableSalesMinor, 950);
    assert.equal(cad.netTaxLiabilityMinor, 95);
    assert.equal(cad.effectiveRateBps, 1000);
    const usd = report.totals.find((r: { currency: string }) => r.currency === "USD");
    assert.equal(usd.grossSalesMinor, 1500);
    assert.equal(usd.taxableSalesMinor, 0);
  });

  test("refunds and signed edits affect only their own period, even without a sale", async () => {
    const feb = await get("tax-liability?from=2026-02-01&to=2026-02-28");
    assert.equal(feb.rows.length, 1);
    const [row] = feb.rows;
    assert.equal(row.orderCount, 0);
    assert.equal(row.grossSalesMinor, 0);
    assert.equal(row.taxableSalesMinor, -450);
    assert.equal(row.netTaxLiabilityMinor, -45);
    assert.equal(row.effectiveRateBps, 0);
    const jan = await get("tax-liability?from=2026-01-01&to=2026-01-31");
    assert.equal(jan.totals[0].taxableSalesMinor, 1400);
    assert.equal(jan.totals[0].netTaxLiabilityMinor, 140);
    assert.equal(jan.totals[0].effectiveRateBps, 1000);
  });

  for (const slug of ["customer-cohorts", "tax-liability"]) {
    test(slug + " exposes matching catalog and CSV routes and validates ranges", async () => {
      const catalog = (await w.api("GET", "/reports")).body;
      const def = catalog.reports.find((r: { slug: string }) => r.slug === slug);
      assert.equal(def.endpoint, "/reports/" + slug);
      assert.equal(def.csvEndpoint, def.endpoint + ".csv");
      const csv = await w.apiRaw("GET", def.csvEndpoint + "?" + range);
      assert.equal(csv.status, 200);
      assert.match(csv.contentType ?? "", /text\/csv/);
      assert.equal(csv.text, (await w.apiRaw("GET", def.endpoint + "?format=csv&" + range)).text);
      const { records } = parseCsvRecords(csv.text);
      assert.equal(records.length, 4);
      if (slug === "customer-cohorts") {
        assert.ok(records.some(r => r.cohort_month === "2026-01" && r.month_offset === "2" && r.retention_bps === "3333"));
      } else {
        assert.ok(records.some(r => r.province_code === "ON" && r.net_tax_liability === "0.95"));
      }
      assert.equal((await w.api("GET", def.endpoint + "?from=2026-02-30")).status, 400);
    });
  }

  test("tax-liability requires customer_pii for agent keys across JSON and CSV while customer-cohorts stays readable", async () => {
    const owner = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "owner" });
    const agent = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "agent", onBehalfOf: owner.id });
    assert.equal((await w.asKey(agent.key, "GET", "/reports/customer-cohorts?" + range)).status, 200);
    for (const path of [
      "/reports/tax-liability?" + range,
      "/reports/tax-liability?format=csv&" + range,
      "/reports/tax-liability.csv?" + range,
    ]) {
      const denied = await w.asKey(agent.key, "GET", path);
      assert.equal(denied.status, 403, path);
    }
    await withOrg(w.shop.orgId, () => w.t.db.update(govKeys).set({ scopes: ["customer_pii"] }).where(eq(govKeys.id, agent.id)));
    assert.equal((await w.asKey(agent.key, "GET", "/reports/tax-liability?" + range)).status, 200);
  });
});
