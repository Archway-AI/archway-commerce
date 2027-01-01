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

it("shows Verified line-recorded taxable sales when basisSource is recorded", async () => {
  const row = {
    currency: "USD", orderCount: 3, grossSalesMinor: 15000, taxableSalesMinor: 12000,
    unclassifiedSalesMinor: "0", basisSource: "recorded",
    shippingTaxMinor: 0, grossTaxMinor: 960, refundedTaxMinor: 0, netTaxLiabilityMinor: 960, effectiveRateBps: 800,
  };
  const html = await renderReport("tax-liability", {
    note: "Grouped by ship-to country and state.",
    basisSource: "recorded",
    unclassifiedSalesMinor: "0",
    totals: [row],
    rows: [{ ...row, countryCode: "US", provinceCode: "CA", taxProvider: "stripe_tax", taxesIncluded: false }],
  });
  expect(html).toContain('data-testid="tax-basis-callout"');
  expect(html).toContain("Verified line-recorded taxable sales");
  expect(html).not.toContain("Unclassified historical sales");
  expect(html).not.toContain("Some orders in this period predate line-level tax classification");
});

it("triggers Unclassified historical sales callout and column when unclassifiedSalesMinor is non-zero even without basisSource", async () => {
  const row = {
    currency: "USD", orderCount: 1, grossSalesMinor: 5000, taxableSalesMinor: 2500,
    unclassifiedSalesMinor: "2500",
    shippingTaxMinor: 0, grossTaxMinor: 200, refundedTaxMinor: 0, netTaxLiabilityMinor: 200, effectiveRateBps: 800,
  };
  const html = await renderReport("tax-liability", {
    note: "Grouped by ship-to country and state.",
    totals: [row],
    rows: [{ ...row, countryCode: "US", provinceCode: "WA", taxProvider: "stripe_tax", taxesIncluded: false }],
  });
  expect(html).toContain('data-testid="tax-basis-callout"');
  expect(html).toContain("Unclassified historical sales");
  expect(html).toContain("$25.00 unclassified");
});

it("displays an explicit Unclassified historical sales callout and column when basisSource is mixed_historical or unclassifiedSalesMinor is non-zero", async () => {
  const verifiedRow = {
    currency: "USD", orderCount: 2, grossSalesMinor: 10000, taxableSalesMinor: 8000,
    unclassifiedSalesMinor: "0", basisSource: "recorded",
    shippingTaxMinor: 0, grossTaxMinor: 640, refundedTaxMinor: 0, netTaxLiabilityMinor: 640, effectiveRateBps: 800,
  };
  const mixedRow = {
    currency: "USD", orderCount: 1, grossSalesMinor: 5000, taxableSalesMinor: 2000,
    unclassifiedSalesMinor: "3000", basisSource: "mixed_historical",
    shippingTaxMinor: 0, grossTaxMinor: 160, refundedTaxMinor: 0, netTaxLiabilityMinor: 160, effectiveRateBps: 800,
  };
  const total = {
    currency: "USD", orderCount: 3, grossSalesMinor: 15000, taxableSalesMinor: 10000,
    unclassifiedSalesMinor: "3000", basisSource: "mixed_historical",
    shippingTaxMinor: 0, grossTaxMinor: 800, refundedTaxMinor: 0, netTaxLiabilityMinor: 800, effectiveRateBps: 800,
  };
  const html = await renderReport("tax-liability", {
    note: "Grouped by ship-to country and state.",
    basisSource: "mixed_historical",
    unclassifiedSalesMinor: "3000",
    totals: [total],
    rows: [
      { ...verifiedRow, countryCode: "US", provinceCode: "CA", taxProvider: "stripe_tax", taxesIncluded: false },
      { ...mixedRow, countryCode: "US", provinceCode: "TX", taxProvider: "stripe_tax", taxesIncluded: false },
    ],
  });
  expect(html).toContain('data-testid="tax-basis-callout"');
  expect(html).toContain("Unclassified historical sales");
  expect(html).toContain("$30.00 unclassified");
  expect(html).toContain("Mixed historical");
  expect(html).toContain("Verified");
  expect(html).toMatch(/>TX<.*>\$50\.00<.*>\$20\.00<.*>\$30\.00<.*Mixed historical/);
  expect(html).toMatch(/<tfoot.*Summary.*>\$150\.00<.*>\$100\.00<.*>\$30\.00</);
});

it("handles multi-currency tax-liability reports with top-level unclassifiedSalesMinor: null using per-currency totals", async () => {
  const usdMixed = {
    currency: "USD", orderCount: 1, grossSalesMinor: 5000, taxableSalesMinor: 2000,
    unclassifiedSalesMinor: "3000", basisSource: "mixed_historical",
    shippingTaxMinor: 0, grossTaxMinor: 160, refundedTaxMinor: 0, netTaxLiabilityMinor: 160, effectiveRateBps: 800,
  };
  const eurMixed = {
    currency: "EUR", orderCount: 1, grossSalesMinor: 4000, taxableSalesMinor: 2500,
    unclassifiedSalesMinor: "1500", basisSource: "mixed_historical",
    shippingTaxMinor: 0, grossTaxMinor: 500, refundedTaxMinor: 0, netTaxLiabilityMinor: 500, effectiveRateBps: 2000,
  };
  const mixedHtml = await renderReport("tax-liability", {
    note: "Grouped by ship-to country and state.",
    basisSource: "mixed_historical",
    unclassifiedSalesMinor: null,
    totals: [usdMixed, eurMixed],
    rows: [
      { ...usdMixed, countryCode: "US", provinceCode: "TX", taxProvider: "stripe_tax", taxesIncluded: false },
      { ...eurMixed, countryCode: "DE", provinceCode: "BE", taxProvider: "built_in_rates", taxesIncluded: true },
    ],
  });
  expect(mixedHtml).toContain('data-testid="tax-basis-callout"');
  expect(mixedHtml).toContain("Unclassified historical sales");
  expect(mixedHtml).toContain("$30.00 · €15.00 unclassified");

  const usdRecorded = { ...usdMixed, unclassifiedSalesMinor: "0", basisSource: "recorded" };
  const eurRecorded = { ...eurMixed, unclassifiedSalesMinor: "0", basisSource: "recorded" };
  const recordedHtml = await renderReport("tax-liability", {
    note: "Grouped by ship-to country and state.",
    basisSource: "recorded",
    unclassifiedSalesMinor: null,
    totals: [usdRecorded, eurRecorded],
    rows: [
      { ...usdRecorded, countryCode: "US", provinceCode: "CA", taxProvider: "stripe_tax", taxesIncluded: false },
      { ...eurRecorded, countryCode: "DE", provinceCode: "BE", taxProvider: "built_in_rates", taxesIncluded: true },
    ],
  });
  expect(recordedHtml).toContain("Verified line-recorded taxable sales");
  expect(recordedHtml).not.toContain("Unclassified historical sales");
});

it.each(["customer-cohorts", "tax-liability"])("keeps export available when %s is empty", async (slug) => {
  const html = await renderReport(slug, slug === "customer-cohorts"
    ? { cohorts: [], totals: { customers: 0, firstOrderRevenueMinor: 0, totalRevenueMinor: 0, ltvMinor: 0 } }
    : { rows: [], totals: [] });
  expect(html).toContain("No rows for this selection");
  expect(html).not.toContain("<table");
});
