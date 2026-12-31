import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TimeSeriesChart } from "../../src/components/analytics-charts.tsx";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import { formatInt } from "../../src/lib/format.ts";

const { engineFetch, session } = vi.hoisted(() => ({
  engineFetch: vi.fn(),
  session: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/orders",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: engineFetch }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: vi.fn(async () => []) }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: vi.fn(async () => "UTC") }));

import AnalyticsOverviewPage from "../../src/app/(admin)/analytics/page.tsx";
import HomePage from "../../src/app/(admin)/page.tsx";
import OrdersPage from "../../src/app/(admin)/orders/page.tsx";
import ProductsPage from "../../src/app/(admin)/products/page.tsx";

beforeEach(() => {
  engineFetch.mockReset();
  session.mockResolvedValue({
    key: "test-key",
    principal: {
      id: "owner-1",
      name: "Ada Lovelace",
      kind: "person",
      role: "owner",
      orgId: "org-1",
      orgName: "Fieldwork Goods",
      currency: "USD",
    },
  });
});

describe("formatInt helper", () => {
  it("formats integers with locale grouping and handles edge inputs", () => {
    expect(formatInt(0)).toBe("0");
    expect(formatInt(42)).toBe("42");
    expect(formatInt(1234)).toBe("1,234");
    expect(formatInt(253832)).toBe("253,832");
    expect(formatInt(1234567n)).toBe("1,234,567");
    expect(formatInt(null)).toBe("—");
    expect(formatInt(undefined)).toBe("—");
    expect(formatInt(Number.NaN)).toBe("—");
  });
});

describe("TimeSeriesChart Y-axis ceiling clamping", () => {
  it("clamps max Y-axis tick to 100% when maxY=100 so returning customer rate never draws 106% or 110%", () => {
    const html = renderToStaticMarkup(
      createElement(TimeSeriesChart, {
        title: "Returning customer rate over time",
        current: [
          { label: "2026-12-01", value: 82.4 },
          { label: "2026-12-02", value: 96.4 },
          { label: "2026-12-03", value: 100 },
        ],
        formatValue: (v) => `${Math.round(v)}%`,
        maxY: 100,
      }),
    );
    expect(html).toContain(">100%<");
    expect(html).toContain(">50%<");
    expect(html).toContain(">0%<");
    expect(html).not.toContain(">106%<");
    expect(html).not.toContain(">110%<");
  });

  it("keeps 10% headroom for smaller percentages below 100%", () => {
    const html = renderToStaticMarkup(
      createElement(TimeSeriesChart, {
        title: "Returning customer rate over time",
        current: [
          { label: "2026-12-01", value: 20 },
          { label: "2026-12-02", value: 40 },
        ],
        formatValue: (v) => `${Math.round(v)}%`,
        maxY: 100,
      }),
    );
    expect(html).toContain(">44%<");
    expect(html).not.toContain(">100%<");
  });
});

describe("Archway New v3 KPI formatting and table/button polish", () => {
  it("formats Home Orders KPI and pending approvals button count with Intl.NumberFormat", async () => {
    engineFetch.mockImplementation(async (_s: unknown, path: string) => {
      if (path.startsWith("/reports/overview")) return { ok: true, data: { currency: "USD", metrics: { total_sales: 12_500_000, orders: 12345 } } };
      if (path.startsWith("/orders")) return { ok: true, data: { orders: [{ id: "o1", number: 5001, email: "buyer@example.test", lineCount: 1200, financialStatus: "paid", currency: "USD", totals: { totalMinor: "2500" } }] } };
      if (path.startsWith("/approvals/count")) return { ok: true, data: { count: 1051 } };
      if (path === "/reports/low-stock") return { ok: true, data: { report: "low_stock", rows: [
        { product_id: "first", location_id: "here" }, { product_id: "first", location_id: "there" }, { product_id: "second" },
      ] } };
      if (path.startsWith("/approvals")) return { ok: true, data: { approvals: Array.from({ length: 1050 }, (_, i) => ({ id: `a${i}`, action: "cm.price.set", requester: { display: "Staff" }, createdAt: "2026-12-20T00:00:00Z", status: "pending", movesMoney: false })) } };
      if (path.startsWith("/metrics")) return { ok: true, data: { metrics: [] } };
      return { ok: false, error: "unexpected", status: 404 };
    });

    const html = renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain(">12,345<");
    expect(html).not.toContain(">12345<");
    expect(html).toContain("Review approvals (1,051)");
    expect(html).toContain("2 products low on stock");
    expect(html).toContain('href="/inventory/levels?view=low"');
    expect(html).toContain('href="/abandoned-checkouts?recovery_status=not_recovered"');
    expect(html).toContain("Unavailable for this period");
    expect(html).toContain("Orders to ship");
    expect(html).not.toContain("1,200 lines");
    expect(html).toContain("Recent orders");
    const phoneDetails = [...html.matchAll(/<td[^>]*data-phone="extra"[^>]*>(.*?)<\/td>/g)]
      .map((cell) => cell[1]!.replace(/<[^>]*>/g, " ").trim().replace(/\s+/g, " "));
    expect(phoneDetails).toContain("Payment Paid");
    expect(html).toContain('href="/orders/5001"');
  });

  it("formats Orders page KPIs, enforces single-line whitespace-nowrap rows, and uses min-w-max horizontal scrolling", async () => {
    engineFetch.mockImplementation(async (_s: unknown, path: string) => {
      if (path.startsWith("/orders/summary")) {
        return {
          ok: true,
          status: 200,
          data: { ordersCount: 12345, itemsOrdered: 48910, fulfilledCount: 11900, returnsCount: 1250, daily: [] },
        };
      }
      if (path.startsWith("/orders?")) {
        return {
          ok: true,
          status: 200,
          data: {
            orders: [
              {
                id: "ord-1",
                number: 1001,
                created: "2026-12-20T12:00:00Z",
                email: "ada@example.test",
                customerName: "Ada Lovelace",
                channel: "Online Store",
                shippingMethodTitle: "Priority Express International Shipping (3-5 days)",
                currency: "USD",
                totals: { subtotalMinor: "2000", discountMinor: "0", shippingMinor: "0", taxMinor: "0", totalMinor: "2000", capturedMinor: "2000", refundedMinor: "0" },
                financialStatus: "paid",
                fulfillmentStatus: "unfulfilled",
                status: "open",
                attentionReason: null,
                hold: null,
                lineCount: 1,
                itemCount: 1500,
                tags: ["priority", "wholesale", "seasonal"],
              },
            ],
            pageInfo: { hasNextPage: false, nextCursor: null },
          },
        };
      }
      return { ok: false, status: 404, error: "unexpected" };
    });

    const element = await OrdersPage({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, element));
    expect(html).toContain(">12,345<");
    expect(html).toContain(">48,910<");
    expect(html).toContain(">1,250<");
    expect(html).toContain(">11,900<");
    expect(html).toContain("1,500 items");
    expect(html).toContain("min-w-max");
    expect(html).toContain("overflow-x-auto");
    expect(html).toContain("h-10");
    expect(html).toContain('title="Priority Express International Shipping (3-5 days)"');
    expect(html).toContain('title="priority, wholesale, seasonal"');
    expect(html).toMatch(/<td[^>]*class="[^"]*whitespace-nowrap[^"]*align-middle/);
  });

  it("formats Products inventory counts and styles Bulk edit page as a subtle ghost/outline button", async () => {
    engineFetch.mockImplementation(async (_s: unknown, path: string) => {
      if (path.startsWith("/products")) {
        return {
          ok: true,
          status: 200,
          data: {
            products: [
              {
                id: "p-1",
                handle: "mug",
                title: "Ceramic Mug",
                status: "active",
                version: 1,
                variants: Array.from({ length: 1200 }, (_, i) => ({
                  id: `v-${i}`,
                  onHand: 10,
                  committed: 0,
                  reserved: 0,
                  available: 10,
                })),
              },
            ],
            pageInfo: { hasNextPage: false, nextCursor: null },
          },
        };
      }
      if (path.startsWith("/collections")) return { ok: true, status: 200, data: { collections: [] } };
      return { ok: false, status: 404, error: "unexpected" };
    });

    const element = await ProductsPage({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, element));
    expect(html).toContain("12,000 in stock");
    expect(html).toContain("for 1,200 variants");
    expect(html).toMatch(/data-archway-action="cm\.product\.bulk_edit"[^>]*class="[^"]*border border-line bg-transparent[^"]*"[^>]*>Bulk edit page</);
  });

  it("formats Analytics returning/first-time and channel order counts and clamps Returning customer rate chart to 100%", async () => {
    engineFetch.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        currency: "USD",
        comparison_period: null,
        metrics: { total_sales: 500_000, orders: 2450 },
        cards: {
          total_sales_over_time: { total_sales: 500_000, comparison_total_sales: null, delta: null, series: [], comparison_series: [] },
          sales_breakdown: { rows: [] },
          orders_over_time: { orders: 2450, units_sold: 5120, delta: null, series: [], comparison_series: [] },
          average_order_value: { average_order_value: 20408, comparison_average_order_value: null, delta: null, series: [], comparison_series: [] },
          returning_customer_rate: {
            returning_customer_rate: 0.964,
            returning_customers: 1250,
            first_time_customers: 3400,
            delta: null,
            series: [
              { date: "2026-12-01", returning_customer_rate: 0.9 },
              { date: "2026-12-02", returning_customer_rate: 0.964 },
            ],
            comparison_series: [],
          },
          top_products: { rows: [] },
          sales_by_channel: {
            rows: [{ channel_type: "online_store", channel: "Online Store", total_sales: 500_000, orders: 2450 }],
          },
          sessions: { sessions: 14500, comparison_sessions: null, delta: null, series: [], comparison_series: [] },
        },
      },
    });

    const html = renderToStaticMarkup(await AnalyticsOverviewPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("1,250 returning");
    expect(html).toContain("3,400 first-time");
    expect(html).toContain("2,450 orders");
    expect(html).toContain(">100%<");
    expect(html).not.toContain(">106%<");
  });
});
