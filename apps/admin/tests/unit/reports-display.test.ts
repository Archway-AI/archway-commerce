import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import ReportsPage from "../../src/app/(admin)/reports/page.tsx";
import TrafficPage from "../../src/app/(admin)/reports/briefing/page.tsx";
import { ProfitByProductView } from "../../src/app/(admin)/reports/[slug]/depth-views.tsx";
import type { MetricValue, ProfitByProductReportResponse } from "../../src/lib/engine-types.ts";

const read = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: (_session: unknown, path: string) => read(path) }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: () => ({ principal: { role: "staff" } }) }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: () => "America/Chicago" }));
vi.mock("next/navigation", () => ({ usePathname: () => "/reports", useRouter: () => ({}) }));

beforeEach(() => { read.mockReset(); });

const reports = (...entries: object[]) => ({ ok: true, data: { reports: entries } });
const failure = { ok: false, error: "Temporary failure" };
const sales = {
  slug: "sales", name: "Sales by product", description: "Products sold", category: "Sales",
  supportsDateRange: true, csvEndpoint: "/reports/sales.csv",
};
const dateRange = { from: "2026-11-23", to: "2026-12-22" };
const library = async (params = {}) => render(await ReportsPage({ searchParams: Promise.resolve(params) }));

it("keeps the catalog and its original CSV date scope on a failed custom report read", async () => {
  read.mockResolvedValueOnce(reports(sales)).mockResolvedValueOnce(failure);
  const html = await library({ ...dateRange, q: "by product", category: "Sales" });
  expect(read.mock.calls).toEqual([["/reports"], ["/reports/custom"]]);
  expect(html).toContain("Could not load saved custom reports");
  expect(html).not.toContain("No saved custom reports");
  expect(html).toContain('href="/reports/sales?from=2026-11-23&amp;to=2026-12-22"');
  expect(html).toContain('href="/api/admin/reports/sales.csv?from=2026-11-23&amp;to=2026-12-22"');
  expect(html).toContain('aria-describedby="report-sales"');
  expect(html).toMatch(/<input(?=[^>]*name="category")(?=[^>]*value="Sales")[^>]*>/);
  expect(html).toContain("1 built-in report · Nov 23, 2026 – Dec 22, 2026");
  expect(html).toContain("category=Inventory&amp;q=by+product");
});

it("retains saved reports and avoids a zero count or no-match message on catalog failure", async () => {
  read.mockResolvedValueOnce(failure).mockResolvedValueOnce(reports({ id: "weekly", name: "Weekly sales", dataset: "sales" }));
  const html = await library();
  expect(html).toContain("Could not load reports");
  expect(html).toContain('href="/reports/custom/weekly"');
  expect(html).not.toMatch(/No matching reports|0 built-in reports|No saved custom reports/);
});

it("reports each failed read independently", async () => {
  read.mockResolvedValueOnce(failure).mockResolvedValueOnce(failure);
  const html = await library();
  expect(html.match(/role="alert"/g)).toHaveLength(2);
  expect(html).not.toMatch(/No matching reports|No saved custom reports/);
});

it("keeps ordinary empty states separate from an unavailable list", async () => {
  read.mockResolvedValueOnce(reports(sales)).mockResolvedValueOnce(reports());
  const html = await library({ q: "no match" });
  expect(html).toContain("No matching reports");
  expect(html).toContain("No saved custom reports");
  expect(html).not.toContain('role="alert"');
});

it("distinguishes a successfully loaded empty catalog from a filtered list", async () => {
  read.mockResolvedValueOnce(reports()).mockResolvedValueOnce(reports());
  const html = await library();
  expect(html).toContain("0 built-in reports");
  expect(html).toContain("No built-in reports available");
  expect(html).not.toContain("No matching reports");
});

it("keeps undated reports independent of the selected dates", async () => {
  read.mockResolvedValueOnce(reports({ ...sales, supportsDateRange: false })).mockResolvedValueOnce(reports());
  const html = await library(dateRange);
  expect(html).toContain('href="/reports/sales"');
  expect(html).toContain('href="/api/admin/reports/sales.csv"');
  expect(html).toContain('href="/reports/briefing"');
  expect(html).toContain('href="/reports/custom/new"');
});

const metric: MetricValue = {
  metric: "site_traffic/session_days", state: "count", value: 0, numerator: null, denominator: null, lowSample: false,
};
async function traffic(metrics: MetricValue[], range = "7d") {
  read.mockResolvedValueOnce({ ok: true, data: { metrics } });
  return render(await TrafficPage({ searchParams: Promise.resolve({ range, trafficBasis: "purchase-session-days" }) }));
}

it("keeps a missing numerator unavailable alongside a real denominator and a low sample", async () => {
  const html = await traffic([{ ...metric, value: null, denominator: 8, state: "low-sample", lowSample: true }]);
  expect(html).toContain("— of 8");
  expect(html).toContain("Small sample");
  expect(html).toContain("No data");
  expect(html).toContain("Order totals are unavailable");
  expect(html).not.toContain("0 of 8");
});

it("shows zero values and zero denominators distinctly", async () => {
  const html = await traffic([
    metric,
    { ...metric, metric: "completed", value: null, numerator: 0, denominator: 0, state: "zero-denominator" },
    { ...metric, metric: "cart", value: 0, numerator: 0, denominator: 1300, state: "ok" },
  ]);
  expect(html).toContain("0 of 0");
  expect(html).toContain("No denominator");
  expect(html).toContain("0 of 1,300");
  expect(html).toContain("0.00%");
  expect(html).toContain(">—<");
});

it("does not invent a currency or stringify missing order totals", async () => {
  read.mockResolvedValueOnce({ ok: true, data: { metrics: [], operations: { revenueMinor: "100", refundedMinor: "0" } } });
  const html = render(await TrafficPage({ searchParams: Promise.resolve({ range: "live" }) }));
  expect(html).toContain("Currency unavailable");
  expect(html).toContain("Last 5 minutes");
  expect(html).not.toMatch(/undefined|\$1.00|\$0.00/);
});

it("keeps a rolling 30-day window separate from UTC session-day counting", async () => {
  const html = await traffic([metric], "30d");
  expect(read).toHaveBeenCalledTimes(1);
  const query = new URLSearchParams(read.mock.calls[0]![0].split("?")[1]);
  expect(query.get("trafficBasis")).toBe("purchase-session-days");
  expect(Date.parse(query.get("to")!) - Date.parse(query.get("from")!)).toBe(30 * 86_400_000);
  expect(html).toContain("Last 30 days");
  expect(html).toContain("once per UTC day");
});

type Profit = ProfitByProductReportResponse;
const mug: Profit["rows"][number] = {
  product_id: "mug", product_title: "Chalk mug", units_sold: 1, net_sales: 300,
  units_costed: 0, units_uncosted: 1, cost_recorded: false, cost_minor: null,
  cogs: null, gross_profit: null, gross_margin_bps: null,
};
const base: Profit["totals"] = {
  units_sold: 1, net_sales: 300, costed_net_sales: 0, uncosted_net_sales: 300, uncosted_products: 1,
  cogs: 0, gross_profit: 0, gross_margin_bps: null,
};
function profit(rows: Profit["rows"], totals: Profit["totals"]) {
  const data: Profit = {
    report: "profit_by_product", money: "minor_units", currency: "USD", ...dateRange, rows, totals,
    reconciliation: { net_sales: totals.net_sales, sales_report_net_sales: totals.net_sales, reconciles: true },
  };
  return render(createElement(ProfitByProductView, {
    data, fmtMoney: value => value == null ? "—" : String(value) + " minor",
  }));
}

it("marks absent cost, profit and margin without turning the missing cost into zero", () => {
  const html = profit([mug], base);
  expect(html).toContain("Chalk mug");
  expect(html).toContain("1 product has missing costs");
  expect(html).toContain("No cost recorded");
  expect(html).not.toContain(">0 minor<");
  expect(html.match(/>—</g)).toHaveLength(6);
});

it("keeps partial profit and a negative margin visible only for costed sales", () => {
  const bowl = { ...mug, product_id: "bowl", product_title: "Bowl", cost_recorded: true,
    units_costed: 1, units_uncosted: 0, cost_minor: 375, cogs: 375, gross_profit: -75, gross_margin_bps: -2500 };
  const html = profit([mug, bowl], { ...base, units_sold: 2, net_sales: 600, costed_net_sales: 300,
    cogs: 375, gross_profit: -75, gross_margin_bps: -2500 });
  expect(html).toContain("Products with complete costs only");
  expect(html).toContain("-75 minor");
  expect(html).toContain("-25.0%");
  expect(html).toContain("600 minor");
  expect(html).toContain("exclude 300 minor");
});

it("distinguishes incomplete variant costs from a product with no cost recorded", () => {
  const part = { ...mug, units_sold: 2, units_costed: 1, cost_minor: 100 };
  const html = profit([part], { ...base, units_sold: 2 });
  expect(html).toContain("Some variant costs missing");
  expect(html).not.toMatch(/No cost recorded|>100 minor<|>0 minor</);
});

it("preserves a genuine recorded zero cost", () => {
  const html = profit([{ ...mug, cost_recorded: true, units_costed: 1, units_uncosted: 0,
    cost_minor: 0, cogs: 0, gross_profit: 300, gross_margin_bps: 10000 }],
  { ...base, costed_net_sales: 300, uncosted_net_sales: 0, uncosted_products: 0, gross_profit: 300, gross_margin_bps: 10000 });
  expect(html).toContain(">0 minor<");
  expect(html).toContain("100.0%");
  expect(html).not.toMatch(/missing costs|No cost recorded|complete costs only/);
});

it("does not label an empty period as missing product costs", () => {
  const html = profit([], { ...base, units_sold: 0, net_sales: 0, uncosted_net_sales: 0, uncosted_products: 0 });
  expect(html).toContain("No rows for this selection");
  expect(html).not.toContain("missing costs");
});
