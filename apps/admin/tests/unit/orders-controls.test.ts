import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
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
  it("omits unsourced Fulfill by and Delivery status columns and keeps fulfillment available in the column picker", async () => {
    const element = await OrdersPage({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, element));
    expect(html).not.toContain(">Fulfill by<");
    expect(html).not.toContain(">Fulfillment<");
    expect(html).toContain(">Next step<");
    expect(html).toMatch(/data-phone="state"[^>]*>[^<]*<span[^>]*><span aria-hidden="true"[^>]*><\/span>Pack/);
    expect(html).toMatch(/whitespace-nowrap[^>]*><span[^>]*warning-dot[^>]*><\/span>Pack/);
    expect(html).not.toContain(">Delivery<");
    expect(html).not.toContain(">Channel<");
    expect(html).not.toContain(">Delivery status<");
    expect(html).not.toMatch(/<select(?![^>]*aria-hidden="true")/);
    expect(html).toContain('aria-label="Date range"');
    expect(html).toContain('aria-label="More order actions"');
  });

  it("forwards server-side sort param to the engine and preserves sort across built-in view tabs", async () => {
    vi.mocked(engineOrgFetch).mockClear();
    const element = await OrdersPage({ searchParams: Promise.resolve({ sort: "total_desc", cursor: "abc" }) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, element));
    const ordersCall = vi.mocked(engineOrgFetch).mock.calls.find(([, path]) => path.startsWith("/orders?"));
    expect(ordersCall?.[1]).toContain("sort=total_desc");
    expect(ordersCall?.[1]).toContain("cursor=abc");
    expect(html).toContain(">Open<");
    expect(html).toMatch(/<a [^>]*href="\/orders\?status=open&amp;sort=total_desc"[^>]*>Open<\/a>/);
  });
});
