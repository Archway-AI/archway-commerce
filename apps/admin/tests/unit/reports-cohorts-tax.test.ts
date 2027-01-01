import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import ReportDetailPage from "../../src/app/(admin)/reports/[slug]/page.tsx";

const { engineOrgFetch } = vi.hoisted(() => ({ engineOrgFetch: vi.fn() }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { currency: "USD" } }) }));

async function renderReport(slug: string, data: unknown) {
  const endpoint = `/reports/${slug}`;
  const def = { slug, name: slug, endpoint, csvEndpoint: `${endpoint}.csv`, supportsDateRange: true };
  engineOrgFetch.mockResolvedValueOnce({ ok: true, data: { reports: [def] } }).mockResolvedValueOnce({ ok: true, data });
  const html = renderToStaticMarkup(await ReportDetailPage({
    params: Promise.resolve({ slug }),
    searchParams: Promise.resolve({ from: "2026-01-01", to: "2026-02-28" }),
  }));
  expect(engineOrgFetch).toHaveBeenLastCalledWith(expect.anything(), `${endpoint}?from=2026-01-01&to=2026-02-28`);
  expect(html).toContain(`href="/api/admin${endpoint}.csv?from=2026-01-01&amp;to=2026-02-28"`);
  expect(html).toContain("Export CSV");
  return html;
}

it("distinguishes zero retention from months outside the range", async () => {
  const first = { customers: 3, firstOrderRevenueMinor: 1234, totalRevenueMinor: 1234, ltvMinor: 411 };
  const period = { monthOffset: 0, activeCustomers: 3, orders: 3, revenueMinor: 1234, retentionBps: 10000 };
  const html = await renderReport("customer-cohorts", {
    currency: "EUR",
    totals: { customers: 6, firstOrderRevenueMinor: 2468, totalRevenueMinor: 2468, ltvMinor: 411 },
    cohorts: [
      { ...first, cohortMonth: "2026-02", periods: [period] },
      { ...first, cohortMonth: "2026-01", periods: [period, { monthOffset: 1, activeCustomers: 0, orders: 0, revenueMinor: 0, retentionBps: 0 }] },
    ],
  });
  expect(html).toContain("min-w-0 max-w-full overflow-x-auto");
  expect(html).toContain("Month 1");
  expect(html).toMatch(/2026-02.*100\.00%.*>—<.*2026-01.*>0\.00%.*0 active/);
  expect(html).toContain("€24.68");
  expect(html).toContain("€4.11");
});

it("shows ship-to tax figures and currency-specific totals", async () => {
  const usd = { currency: "USD", orderCount: 2, taxableSalesMinor: 10000, shippingTaxMinor: 50, grossTaxMinor: 900, refundedTaxMinor: 75, netTaxLiabilityMinor: 825, effectiveRateBps: 825 };
  const jpy = { ...usd, currency: "JPY" };
  const html = await renderReport("tax-liability", {
    note: "Grouped by ship-to country and state.",
    totals: [usd, jpy],
    rows: [
      { ...usd, countryCode: "US", provinceCode: "CA", taxProvider: "stripe_tax", taxesIncluded: false },
      { ...jpy, countryCode: "JP", provinceCode: "13", taxProvider: "built_in_rates", taxesIncluded: true },
    ],
  });
  expect(html).toContain("min-w-0 max-w-full overflow-x-auto");
  expect(html).toContain("Grouped by ship-to country and state.");
  expect(html).toMatch(/>US<.*>CA<.*stripe_tax.*>No<.*\$0\.50.*\$9\.00.*\$0\.75.*\$8\.25.*8\.25%/);
  expect(html).toMatch(/<tfoot.*USD.*\$8\.25.*JPY.*¥825/);
});

it("shows distinct gross sales and taxable sales columns when grossSalesMinor is returned", async () => {
  const row = {
    currency: "USD", orderCount: 1, grossSalesMinor: 10000, taxableSalesMinor: 8000,
    shippingTaxMinor: 0, grossTaxMinor: 800, refundedTaxMinor: 0, netTaxLiabilityMinor: 800, effectiveRateBps: 1000,
  };
  const html = await renderReport("tax-liability", {
    note: "Taxable sales exclude exempt items.",
    totals: [row],
    rows: [{ ...row, countryCode: "US", provinceCode: "NY", taxProvider: "stripe_tax", taxesIncluded: false }],
  });
  expect(html).toContain("Gross sales");
  expect(html).toContain("Taxable sales");
  expect(html).toMatch(/>\$100\.00<.*>\$80\.00<.*>\$8\.00<.*10\.00%/);
});

it.each(["customer-cohorts", "tax-liability"])("keeps export available when %s is empty", async (slug) => {
  const html = await renderReport(slug, slug === "customer-cohorts"
    ? { cohorts: [], totals: { customers: 0, firstOrderRevenueMinor: 0, totalRevenueMinor: 0, ltvMinor: 0 } }
    : { rows: [], totals: [] });
  expect(html).toContain("No rows for this selection");
  expect(html).not.toContain("<table");
});
