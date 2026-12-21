import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import TransfersPage from "../../src/app/(admin)/inventory/transfers/page.tsx";
import TrafficAndOrdersPage from "../../src/app/(admin)/reports/briefing/page.tsx";

const { getTransfers, engineOrgFetch } = vi.hoisted(() => ({
  getTransfers: vi.fn(),
  engineOrgFetch: vi.fn(),
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/inventory/transfers", useRouter: () => ({}) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: {} }) }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/inv/reads.ts", () => ({
  getLocations: async () => [],
  getShop: async () => ({ ianaTimezone: "UTC" }),
  getTransfers,
}));

it("25 warns when a search only covers the latest 250 transfers", async () => {
  const searchParams = Promise.resolve({ q: "out of range" });
  getTransfers.mockResolvedValueOnce(Array.from({ length: 250 }, (_, i) => ({ name: `#T${i}` })));
  const limited = renderToStaticMarkup(await TransfersPage({ searchParams }));
  expect(limited).toContain("No transfers match");
  expect(limited).toContain("most recent 250 transfers");
  getTransfers.mockResolvedValueOnce([{ name: "#T1" }]);
  const complete = renderToStaticMarkup(await TransfersPage({ searchParams }));
  expect(complete).not.toContain("most recent 250 transfers");
});

it("30 reports more than a page of orders and the shop's revenue after refunds", async () => {
  engineOrgFetch.mockResolvedValueOnce({
    ok: true,
    data: {
      metrics: [],
      operations: { orders: 153, currency: "USD", revenueMinor: "39675", refundedMinor: "725" },
    },
  });
  const html = renderToStaticMarkup(await TrafficAndOrdersPage({ searchParams: Promise.resolve({ range: "live" }) }));
  expect(html).toContain("Orders placed");
  expect(html).toContain(">153<");
  expect(html).toContain("$396.75");
  expect(html).toContain("$7.25");
  expect(html).toContain("After refunds");
});

it("30 a failed read shows an error without reporting zero sales", async () => {
  engineOrgFetch.mockResolvedValueOnce({ ok: false, error: "Temporary failure" });
  const html = renderToStaticMarkup(await TrafficAndOrdersPage({ searchParams: Promise.resolve({ range: "constructor" }) }));
  expect(html).toContain("Temporary failure");
  expect(html).not.toContain("Orders placed");
  expect(html).not.toContain("$0.00");
  expect(html).not.toContain("No metric data returned");
});
