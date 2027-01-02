import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/orders",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: vi.fn(async () => ({
    key: "test-key",
    principal: { id: "p1", kind: "person", role: "owner", display: "Owner", orgId: "org1", shopName: "Shop", currency: "USD" },
  })),
}));

let orderFields: Record<string, unknown> = {};

vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: vi.fn(async (_session: unknown, path: string) => {
    if (path.startsWith("/orders/summary")) {
      return { ok: true, status: 200, data: { ordersCount: 1, itemsOrdered: 2, fulfilledCount: 0, returnsCount: 0, daily: [] } };
    }
    return {
      ok: true,
      status: 200,
      data: {
        orders: [
          {
            id: "ord-1",
            number: 1001,
            created: "2026-12-01T12:00:00Z",
            email: "ada@example.com",
            customerName: "Ada Lovelace",
            currency: "USD",
            totals: { subtotalMinor: "2000", discountMinor: "0", shippingMinor: "0", taxMinor: "0", totalMinor: "2000", capturedMinor: "2000", refundedMinor: "0" },
            financialStatus: "paid",
            fulfillmentStatus: "unfulfilled",
            status: "open",
            attentionReason: null,
            hold: null,
            lineCount: 1,
            itemCount: 2,
            tags: ["vip"],
            ...orderFields,
          },
        ],
        pageInfo: { hasNextPage: false, nextCursor: null },
      },
    };
  }),
}));

vi.mock("../../src/lib/views.ts", () => ({
  savedViewsFor: vi.fn(async () => []),
}));

vi.mock("../../src/lib/shop-timezone.ts", () => ({
  getShopTimezone: vi.fn(async () => "America/New_York"),
}));

import { engineOrgFetch } from "../../src/lib/engine.ts";
import OrdersPage from "../../src/app/(admin)/orders/page.tsx";

describe("Orders page controls and default columns", () => {
  it("shows supported fulfillment and delivery fields without placeholder columns or metrics", async () => {
    const element = await OrdersPage({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, element));
    expect(html).toContain(">Fulfillment status<");
    expect(html).toContain(">Delivery method<");
    expect(html).not.toContain(">Fulfill by<");
    expect(html).not.toContain(">Delivery status<");
    expect(html).not.toContain("No data");
    expect(html).not.toContain("<select");
  });

  it("forwards server-side sort param to the engine and preserves sort across built-in view tabs", async () => {
    vi.mocked(engineOrgFetch).mockClear();
    const element = await OrdersPage({ searchParams: Promise.resolve({ sort: "total_desc", cursor: "abc" }) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, element));
    const ordersCall = vi.mocked(engineOrgFetch).mock.calls.find(([, path]) => path.startsWith("/orders?"));
    expect(ordersCall?.[1]).toContain("sort=total_desc");
    expect(ordersCall?.[1]).toContain("cursor=abc");
    expect(html).toContain('href="/orders?status=open&amp;sort=total_desc"');
  });
});

describe("Orders at a glance", () => {
  afterEach(() => { orderFields = {}; });

  async function list(fields: Record<string, unknown>) {
    orderFields = fields;
    const element = await OrdersPage({ searchParams: Promise.resolve({}) });
    return renderToStaticMarkup(createElement(TooltipProvider, null, element));
  }

  it.each([
    [{ hold: { reason: "review", resolution: null } }, "Held"],
    [{ hold: { resolution: "released" }, riskLevel: "HIGH" }, "Review risk"],
    [{ attentionReason: "internal note", financialStatus: "paid" }, "Needs attention"],
    [{ status: "cancelled", financialStatus: "pending" }, "Cancelled"],
    [{ status: "closed", financialStatus: "pending" }, "Archived"],
    [{ financialStatus: "pending" }, "Check payment"],
    [{ financialStatus: "partially_paid" }, "Partially paid"],
    [{ fulfillmentStatus: "fulfilled" }, "Fulfilled"],
  ] as const)("pairs the order with %s without fabricating delivery", async (fields, cue) => {
    const out = await list(fields);
    const link = out.indexOf('href="/orders/1001"');
    expect(link).toBeGreaterThan(0);
    const first = out.slice(link, out.indexOf("</td>", link));
    expect(first).toContain(cue);
    expect(first).not.toContain("internal note");
    expect(first).not.toContain("Delivered");
    expect(first).toContain("max-sm:min-h-11");
    const next = out.slice(out.indexOf("</td>", link) + 5);
    expect(next.slice(0, next.indexOf("</td>"))).toContain("$20.00");
  });

  it("distinguishes a line count from units and leaves the actual shipping method intact", async () => {
    const out = await list({ itemCount: undefined, shippingMethodTitle: "Express" });
    expect(out).toContain("1 line");
    expect(out).not.toContain(">1 item<");
    expect(out).toContain('title="Express"');
    expect(await list({ itemCount: 0, lineCount: 2 })).toContain("0 items");
  });
});
