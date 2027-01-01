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
import ApprovalsPage from "../../src/app/(admin)/approvals/page.tsx";
import ApprovalDetailPage from "../../src/app/(admin)/approvals/[id]/page.tsx";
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

  it.each([
    [1, "USD", "$0.01"],
    [100, "USD", "$1.00"],
    [Number.MAX_SAFE_INTEGER, "USD", "$90,071,992,547,409.91"],
    ["9007199254740990", "USD", "$90,071,992,547,409.90"],
    ["9007199254740987", "USD", "$90,071,992,547,409.87"],
    [Number.MAX_SAFE_INTEGER, "JPY", "¥9,007,199,254,740,991"],
    ["9007199254740992", "USD", null],
    ["3200", "USD", "$32.00"],
    [1200, "JPY", "¥1,200"],
    [1200, undefined, "1,200 minor units (currency not recorded)"],
    [1200, "12", "1,200 minor units (currency scale unavailable)"],
    [1200, "XYZ", "1,200 minor units (currency scale unavailable)"],
    [1.5, "USD", null],
    ["12x", "USD", null],
    [Number.MAX_SAFE_INTEGER + 1, "USD", null],
  ] as const)("renders a single pending refund with amount %s and currency %s", async (amountMinor, currency, expected) => {
    const html = await orderTasks({ params: { amountMinor, currency } });
    expect(html).toContain("Pending refunds");
    expect(html).toContain(`href="/approvals/${refundId}"`);
    expect(html).toContain(`>View pending refund${expected ? ` · ${expected}` : ""}</a>`);
    expect(engineFetch.mock.calls.map(([, path]) => path)).not.toContain(`/approvals/${refundId}`);
    expect(html).toContain('href="/payments-check"');
    expect(html).toContain("9,991");
  });

  it.each([undefined, "", null, "../other", "wrong", "1ffcd20a-07e0-4f37-beb4-28a236ee3b01?x", 5])(
    "keeps the list link for an unverified refund id %s", async id => {
      const html = await orderTasks({ id, omitId: id === undefined });
      expect(html).toContain('href="/approvals?status=pending"');
      expect(html).toContain(">View pending approvals · $1.00</a>");
      expect(html).not.toContain('href="/approvals/');
    },
  );

  it.each(["capped", "error", "changed", "duplicate"] as const)("does not count %s approvals as complete", async mode => {
    const html = await orderTasks({ mode });
    expect(html).toContain("Pending refunds");
    expect(html).toContain("Unavailable");
    expect(html).toContain('href="/approvals?status=pending"');
    expect(html).toContain(">View pending approvals</a>");
    expect(html).not.toContain('href="/approvals/');
    expect(html).not.toContain("9,991");
  });

  it.each([0, 2])("shows a complete count of %i without inventing a total", async refunds => {
    const html = await orderTasks({ refunds });
    expect(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toContain(`Pending refunds ${refunds} View pending approvals`);
    expect(html).toContain('href="/approvals?status=pending"');
    expect(html).toContain(">View pending approvals</a>");
    expect(html).not.toContain('href="/approvals/');
  });

  it.each(["denied", "countDenied", "listDenied"] as const)("omits the protected tasks if the server denies access (%s)", async mode => {
    const html = await orderTasks({ mode });
    expect(html).toContain("To pack");
    expect(html).not.toContain("Pending refunds");
    expect(html).not.toContain('href="/approvals');
    if (mode === "denied") expect(html).not.toContain('href="/payments-check"');
  });

  it("skips the payment lookup without finance access", async () => {
    session.mockResolvedValueOnce({ principal: { id: "staff", role: "staff", scopes: ["read_orders"] } });
    const html = await orderTasks({});
    expect(html).toContain(`href="/approvals/${refundId}"`);
    expect(html).not.toContain("Payments to check");
    expect(engineFetch.mock.calls.map(([, path]) => path)).not.toContain("/payments-check?first=1");
  });

  it.each(["empty", "unavailable"] as const)("does not issue any task reads for an %s list", async mode => {
    const html = await orderTasks({ mode });
    expect(html).not.toContain("Pending refunds");
    expect(engineFetch.mock.calls.map(([, path]) => path)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^\/orders\?/), expect.stringMatching(/^\/orders\/summary\?/),
    ]));
    expect(engineFetch).toHaveBeenCalledTimes(2);
  });

  const refundId = "fbcda28e-1735-48bf-b458-ec4ce0422ef7";

  async function orderTasks({ params = { amountMinor: 100, currency: "USD" }, refunds = 1, mode, id = refundId, omitId = false }: {
    omitId?: boolean;
    id?: unknown;
    params?: Record<string, unknown>;
    refunds?: number;
    mode?: "capped" | "error" | "changed" | "denied" | "empty" | "unavailable" | "duplicate" | "countDenied" | "listDenied";
  }) {
    engineFetch.mockImplementation(async (_session: unknown, path: string) => {
      if (path.startsWith("/orders/summary")) return { ok: true, data: { openUnfulfilledCount: 3, daily: [] } };
      if (path.startsWith("/orders?")) {
        if (mode === "unavailable") return { ok: false, status: 503 };
        return {
          ok: true,
          data: {
            orders: mode === "empty" ? [] : [{
              id: "sample", number: 1000, created: "2026-12-20T12:00:00Z", lineCount: 1, itemCount: 1,
              email: "example@example.test", currency: "USD", totals: { totalMinor: "2300" },
              financialStatus: "paid", fulfillmentStatus: "unfulfilled", status: "open",
            }],
            pageInfo: { hasNextPage: false, nextCursor: null },
          },
        };
      }
      if (mode === "listDenied" && path.startsWith("/approvals?")) return { ok: false, status: 401 };
      if (mode === "countDenied" && path.startsWith("/approvals/count")) return { ok: false, status: 403 };
      if (mode === "denied") return { ok: false, status: 403 };
      if (mode === "error") return { ok: false, status: 503 };
      if (path === "/approvals?status=pending") return { ok: true, data: { approvals: [
        ...Array.from({ length: refunds }, (_, i) => ({ id: omitId ? undefined : i === 0 ? id : "d571ac24-1960-440d-92d8-4ae23d27cd45", action: "cm.payment.refund", status: mode === "changed" ? "approved" : "pending", params })),
        { id: mode === "duplicate" ? id : "fadd95b1-bf03-4310-8804-7dde6ed32f72", action: "cm.price.set", status: "pending" },
      ] } };
      if (path === "/approvals/count?status=pending") return { ok: true, data: { count: refunds + (mode === "capped" ? 2 : 1) } };
      if (path === "/payments-check?first=1") return { ok: true, data: {
        lastCheck: { latestStatus: mode ? "failed" : "complete", finishedAt: "2026-12-19T10:15:00Z" }, openCount: 9991,
      } };
      throw new Error("Unexpected order task read");
    });
    const page = await OrdersPage({ searchParams: Promise.resolve({}) });
    return renderToStaticMarkup(createElement(TooltipProvider, null, page));
  }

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
    expect(html).toMatch(/data-archway-action="cm\.product\.bulk_edit"[^>]*class="[^"]*border border-\[var\(--ds-edge\)\] bg-transparent[^"]*"[^>]*>Bulk edit page</);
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

describe("Refund approval detail", () => {
  const id = "fbcda28e-1735-48bf-b458-ec4ce0422ef7";

  async function detail(params: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
    engineFetch.mockResolvedValueOnce({ ok: true, data: { approval: {
      id, action: "cm.payment.refund", requester: { id: "other", kind: "person", display: "Maya" },
      status: "pending", createdAt: "2026-12-15T00:00:00Z", expiresAt: "2026-12-25T00:00:00Z", movesMoney: true,
      reason: "Changed order", params, ...overrides,
    } } });
    const page = await ApprovalDetailPage({ params: Promise.resolve({ id }) });
    expect(engineFetch.mock.calls.map(([, path]) => path)).toEqual([`/approvals/${id}`]);
    return renderToStaticMarkup(createElement(TooltipProvider, null, page));
  }

  it("preserves the last cent of a large historical refund amount", async () => {
    const html = await detail({ amountMinor: "9007199254740991", currency: "USD" });
    expect(html).toContain("$90,071,992,547,409.91");
    expect(html).not.toContain("$90,071,992,547,409.90");
  });

  it("distinguishes units from lines and shows the amount without exposing raw minor units", async () => {
    const html = await detail({ refundLineItems: [{ quantity: 2 }], amountMinor: 12345, currency: "USD", reason: "Changed order" });
    expect(html).toContain("2 units on 1 line");
    expect(html).toContain("$123.45");
    expect(html).not.toContain("12345");
    expect(html).not.toContain("1 item");
    expect(html).toContain("Changed order");
    expect(html).not.toContain("Decision unavailable");
  });

  it("supports stored lineItems, string quantities and zero decimal amounts", async () => {
    const html = await detail({ lineItems: [{ quantity: "2" }, { quantity: 3 }], amountMinor: "1234", currency: "JPY" });
    expect(html).toContain("5 units on 2 lines");
    expect(html).toContain("¥1,234");
  });

  it("does not count the same lines under both legacy keys", async () => {
    const html = await detail({ refundLineItems: [{ quantity: "1" }], lineItems: [{ quantity: 2 }] });
    expect(html).toContain("1 unit on 1 line");
    expect(html).not.toContain("2 units");
  });

  it.each([undefined, null, 0, -1, 0.5, "2.5", "2x", "1e3", "", true, Number.MAX_SAFE_INTEGER])(
    "does not present a partial or invalid unit total with %s", async quantity => {
      const html = await detail({ refundLineItems: [{ quantity: 1 }, { quantity }] });
      expect(html).toContain("2 lines (unit count unavailable)");
    },
  );

  it("shows a GraphQL refund and its shipping portion without guessing the shop currency", async () => {
    const html = await detail({
      idOrNumber: "test-order", amountMinor: 5500, reason: "Refund via Admin GraphQL", surface: "graphql",
      lineItems: [{ lineId: "line", quantity: 2 }], shippingMinor: 500, notify: false,
    });
    expect(html).toContain("5,500 minor units (currency not recorded)");
    expect(html).toContain("Shipping included in refund");
    expect(html).toContain("500 minor units (currency not recorded)");
    expect(html).toContain("2 units on 1 line");
    expect(html).not.toContain("$");
  });

  it("shows the submitted return quantities without adding transactions as items", async () => {
    const html = await detail({
      idOrNumber: "test-order", returnId: "test-return", amountMinor: 5500, reason: "Refund for processed return",
      transactions: [{ parentId: "payment", amountMinor: 5500 }], notify: false, surface: "graphql",
      processReturn: { id: "test-return", returnLineItems: [{ returnLineItemId: "one", quantity: 3 }] },
    });
    expect(html).toContain("5,500 minor units (currency not recorded)");
    expect(html).toContain("Returned items");
    expect(html).toContain("3 units on 1 line");
    expect(html).not.toContain("$");
  });

  it("keeps a stored amount visible in the approvals list without a second read", async () => {
    engineFetch.mockResolvedValueOnce({ ok: true, data: { approvals: [{
      id, action: "cm.payment.refund", movesMoney: true, requester: { id: "other", kind: "person", display: "Maya" },
      status: "pending", createdAt: "2026-12-15T00:00:00Z", reason: "Refund via Admin GraphQL",
      params: { surface: "graphql", amountMinor: 5500, idOrNumber: "test-order" },
    }] } });
    const page = await ApprovalsPage({ searchParams: Promise.resolve({ status: "pending" }) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, page));
    expect(html).toContain("5,500 minor units (currency not recorded)");
    expect(html).toContain(`href="/approvals/${id}"`);
    expect(engineFetch.mock.calls.map(([, path]) => path)).toEqual(["/approvals?status=pending"]);
  });

  it.each([
    [{ amountMinor: "12345" }, "12,345 minor units (currency not recorded)"],
    [{ amountMinor: 12345, currency: "KWD" }, "12,345 minor units (currency scale unavailable)"],
    [{ amountMinor: 1, currency: "US" }, "1 minor unit (currency scale unavailable)"],
    [{ amountMinor: 1, currency: "" }, "1 minor unit (currency not recorded)"],
  ] as const)("shows stored units without imposing a display scale on %j", async (data, expected) => {
    const html = await detail(data);
    expect(html).toContain(expected);
    expect(html).toContain("No lines listed");
    expect(html).not.toContain("$");
  });

  it("formats known shipping with the recorded currency and includes explicit zero", async () => {
    const html = await detail({ amountMinor: 300, shippingMinor: 0, currency: "JPY" });
    expect(html).toContain("¥300");
    expect(html).toContain("¥0");
    expect(html).not.toContain("minor units");
  });

  it.each([
    {}, { amountMinor: true, currency: "JPY" }, { amountMinor: "12.34", currency: "USD" },
    { amountMinor: -1 }, { amountMinor: 0, currency: "USD" }, { amountMinor: "9007199254740992" },
  ])("marks missing or invalid amounts as unavailable %j", async data => {
    const html = await detail(data);
    expect(html).toContain("Amount unavailable");
    expect(html).toContain("No lines listed");
    expect(html).not.toContain("minor units");
  });

  it("keeps the requester unable to approve their own request", async () => {
    const html = await detail({ refundLineItems: [] }, { requester: { id: "owner-1", kind: "person", display: "Ada" } });
    expect(html).toContain("No lines listed");
    expect(html).toContain("Four-eyes rule");
    expect(html).toMatch(/<button[^>]*data-archway-action="cm.approval.approve"[^>]*disabled/);
  });

  it("keeps unknown execution separate from a new refund", async () => {
    const html = await detail({}, { status: "outcome_unknown", outcome: { unknown: true, reason: "Waiting for confirmation" } });
    expect(html).toContain("Do not refund again until it settles.");
    expect(html).toContain("Waiting for confirmation");
  });

  it("leaves a different action’s field display unchanged", async () => {
    const html = await detail({ lineItems: [{ quantity: 3 }] }, { action: "cm.price.set", movesMoney: false });
    expect(html).toContain("1 item");
    expect(html).not.toContain("Refund amount");
    expect(html).not.toContain("3 units");
  });
});
