import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import ReportDetailPage from "../../src/app/(admin)/reports/[slug]/page.tsx";

vi.mock("next/navigation", async importOriginal => ({ ...await importOriginal<typeof import("next/navigation")>(), useRouter: () => ({ refresh() {} }) }));

const { engineOrgFetch } = vi.hoisted(() => ({ engineOrgFetch: vi.fn() }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { currency: "USD" } }) }));

async function renderReport(slug: string, data: unknown) {
  const endpoint = `/reports/${slug}`;
  const def = { slug, name: slug, endpoint, csvEndpoint: `${endpoint}.csv`, supportsDateRange: true };
  engineOrgFetch.mockResolvedValueOnce({ ok: true, data: { reports: [def] } }).mockResolvedValueOnce({ ok: true, data });
  const html = renderToStaticMarkup(await ReportDetailPage({
    params: Promise.resolve({ slug }),
    searchParams: Promise.resolve({ from: "2026-01-01", to: "2026-02-28", compare: "none" }),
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
  expect(html).toMatch(/Feb 2026.*100%.*>—<.*Jan 2026.*>0%.*0 active/);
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
  expect(html).toMatch(/>CA, US<.*stripe_tax.*>No<.*\$0\.50.*\$9\.00.*-\$0\.75.*\$8\.25.*8\.25%/);
  expect(html).toMatch(/<tfoot.*USD.*\$8\.25.*JPY.*¥825/);
});

it.each(["customer-cohorts", "tax-liability"])("keeps export available when %s is empty", async (slug) => {
  const html = await renderReport(slug, slug === "customer-cohorts"
    ? { cohorts: [], totals: { customers: 0, firstOrderRevenueMinor: 0, totalRevenueMinor: 0, ltvMinor: 0 } }
    : { rows: [], totals: [] });
  expect(html).toContain("No rows for this selection");
  expect(html).not.toContain("<table");
});

it("keeps a skipped cohort month empty instead of shifting the next month left", async () => {
  const totals = { customers: 2, firstOrderRevenueMinor: 1000, totalRevenueMinor: 1000, ltvMinor: 500 };
  const period = { monthOffset: 0, activeCustomers: 2, orders: 2, revenueMinor: 1000, retentionBps: 10000 };
  const html = await renderReport("customer-cohorts", {
    currency: "USD", totals,
    cohorts: [{ ...totals, cohortMonth: "2025-12", periods: [period, { ...period, monthOffset: 2, retentionBps: 5000, activeCustomers: 1 }] }],
  });
  expect(html).toMatch(/Month 2.*100%.*>—<.*50%/);
});

it("offers a wider range without losing export or date controls on an empty funnel", async () => {
  const html = await renderReport("conversion-funnel", {
    stages: [{ count: 0 }], totals: { sessions: 0, completed_orders: 0 },
  });
  expect(html).toMatch(/No sessions to show.*preset=90d.*Change dates/s);
  expect(html).toMatch(/<details[^>]*>.*report-filters.*<\/details>/s);
});

it("names the applied dates and location above the filters", async () => {
  const slug = "sales-over-time";
  const def = { slug, name: slug, endpoint: "/reports/sales-over-time", supportsDateRange: true, supportsLocationFilter: true };
  engineOrgFetch.mockResolvedValueOnce({ ok: true, data: { reports: [def] } })
    .mockResolvedValueOnce({ ok: false, error: "Unavailable" })
    .mockResolvedValueOnce({ ok: false, error: "Comparison unavailable" })
    .mockResolvedValueOnce({ ok: true, data: { locations: [{ id: "1", name: "East" }] } });
  const html = renderToStaticMarkup(await ReportDetailPage({
    params: Promise.resolve({ slug }),
    searchParams: Promise.resolve({ locationId: "1", from: "2025-01-01", to: "2026-01-01" }),
  }));
  expect(html.split("Custom dates and filters")[0]).toContain("East · Jan 1, 2025 to Jan 1, 2026");
});

it("shows the reason content types failed without opening a disclosure", async () => {
  const { default: Content } = await import("../../src/app/(admin)/content/metaobjects/page.tsx");
  engineOrgFetch.mockResolvedValue({ ok: false, error: "Content access denied" });
  const html = renderToStaticMarkup(await Content({ searchParams: Promise.resolve({}) }));
  expect(html).toMatch(/role="alert"[^>]*>Content access denied/);
});

it("explains unavailable product totals and uses supplied totals including zero", async () => {
  const totals = { gross_sales: 3000, net_sales: 2500, discounts: 500, returns: 0, units_sold: 2 };
  const data = { currency: "USD", totals, rows: [], reconciliation: { unattributed_returns: 0 } };
  const product = await renderReport("sales-by-product", data);
  expect(product).toMatch(/Total sales.*Shipping and tax are not included.*Orders.*An order can include several products/s);
  const variant = await renderReport("sales-by-variant", { ...data, totals: { ...totals, total_sales: 3245, orders: 0 } });
  expect(variant).toMatch(/Total sales.*\$32\.45.*Orders.*>0</s);
});
