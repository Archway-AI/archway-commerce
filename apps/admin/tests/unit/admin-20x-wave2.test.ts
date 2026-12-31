import CheckoutLinksPage from "../../src/app/(admin)/checkout-links/page.tsx";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAME, sealSession, type Principal, type SessionData } from "../../src/lib/session.ts";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const { engineRead, sessionMock } = vi.hoisted(() => ({
  engineRead: vi.fn(),
  sessionMock: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/customers", useSearchParams: () => new URLSearchParams() }));
vi.mock("../../src/lib/engine.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/engine.ts")>();
  return { ...actual, engineOrgFetch: engineRead };
});
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: vi.fn(async () => []) }));

import { routeSession } from "../../src/lib/principal.ts";
import { getItemsByIds } from "../../src/lib/inv/reads.ts";
import DraftsPage from "../../src/app/(admin)/drafts/page.tsx";
import ReturnDetailPage from "../../src/app/(admin)/returns/[id]/page.tsx";
import ReturnsPage from "../../src/app/(admin)/returns/page.tsx";
import GiftCardsPage from "../../src/app/(admin)/gift-cards/page.tsx";
import CustomersPage from "../../src/app/(admin)/customers/page.tsx";
import MarketingPage from "../../src/app/(admin)/marketing/page.tsx";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";

const SECRET = "wave2-admin-test-secret";
const PRINCIPAL: Principal = {
  id: "01950000-0000-7000-8000-000000000001",
  name: "Olive Owner",
  kind: "person",
  role: "owner",
  orgId: "01950000-0000-7000-8000-000000000099",
  orgName: "Archway Goods",
  currency: "USD",
  timezone: "UTC",
};
const SESSION: SessionData = {
  key: "cmk_test_wave2_key",
  principal: PRINCIPAL,
  exp: Date.now() + 3600_000,
  sid: "wave2_session_id_0001",
};

describe("Wave 2 Admin 20x optimizations", () => {
  beforeEach(() => {
    vi.stubEnv("ADMIN_SESSION_SECRET", SECRET);
    vi.stubEnv("COMMERCE_ENGINE_URL", "http://engine.test");
    jar.clear();
    engineRead.mockReset();
    sessionMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("routeSession({ verifyUpstream: true }) unseals locally without a duplicate GET /session round-trip", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));

    const local = await routeSession("Not signed in.", { verifyUpstream: true });
    expect(local).not.toBeInstanceOf(Response);
    expect((local as SessionData).principal.id).toBe(PRINCIPAL.id);
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    const verified = await routeSession();
    expect(verified).not.toBeInstanceOf(Response);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("filters the loaded drafts by both status and tag", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));
    const draft = { created: "2026-12-01T12:00:00Z", status: "open", currency: "USD", lines: [], totals: { totalMinor: "0" }, tags: ["pickup"] };
    engineRead.mockResolvedValue({ ok: true, data: { draftOrders: [
      { ...draft, id: "one", name: "D101" },
      { ...draft, id: "two", name: "D102", tags: ["delivery"] },
      { ...draft, id: "three", name: "D103", status: "completed" },
    ] } });
    const page = await DraftsPage({ searchParams: Promise.resolve({ tag: "pickup", status: "open" }) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, page));
    expect(html).toContain("D101");
    expect(html).toContain("Select Draft D101");
    expect(html).not.toMatch(/D102|D103/);
    expect(html).toContain("Tagged with");
  });

  it("links a return and its order beside the refund balance", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));
    engineRead.mockResolvedValue({ ok: true, data: { returns: [
      { id: "one", name: "100-R1", order: { number: 100 }, status: "REQUESTED", isExchange: false,
        requestedAt: "2026-12-01T12:00:00Z", totalQuantity: 2, financialSummary: { netDifferenceMinor: "-1200", currency: "USD" } },
    ], pageInfo: { nextCursor: null } } });
    const page = await ReturnsPage({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, page));
    expect(html).toContain('href="/returns/one"');
    expect(html).toContain('href="/orders/100"');
    expect(html).toContain("Refund $12.00");
    expect(html).not.toContain("Approve returns");
  });

  it("keeps return prices, label failure and the approval decision visible together", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));
    engineRead.mockImplementation(async (_, path) => path === "/returns/one" ? { ok: true, data: {
      id: "one", name: "100-R1", order: { id: "order", number: 100, name: "#100" }, status: "REQUESTED",
      requestedBy: "Staff", requestedAt: "2026-12-01T12:00:00Z", totalQuantity: 1, settlements: [], exchangeLineItems: [],
      returnLineItems: [{ id: "line", quantity: 1, returnReason: "OTHER", lineItem: { title: "Tee", unitPriceMinor: "1200" } }],
      financialSummary: { currency: "USD", netDifferenceMinor: "-1200", returnValueMinor: "1200",
        restockingFeeMinor: "0", returnShippingFeeMinor: "0", balanceDueMinor: "0", pendingChargeMinor: "0" },
    } } : { ok: false, status: 503 });
    const page = await ReturnDetailPage({ params: Promise.resolve({ id: "one" }) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, page));
    expect(html).toMatch(/Product<.*Reason<.*Quantity<.*Value<.*Tee.*Other.*\$12.00/s);
    expect(html).toContain("$12.00 each");
    expect(html).toContain("Approve return");
    expect(html).toContain("Shipping labels could not be loaded");
    expect(html).toMatch(/>100<a [^>]*href="\/orders\/100"[^>]*>Open order<\/a>/);
  });

  it("gives each checkout link a copy action beside the address and a status filter", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));
    engineRead.mockResolvedValue({ ok: true, data: { checkoutLinks: [
      { id: "one", title: "Bundle", slug: "bundle", enabled: true, tags: [], usesCount: 1, createdAt: "2025-10-03" },
    ], pageInfo: { nextCursor: null } } });
    const page = await CheckoutLinksPage({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, page));
    expect(html).not.toContain('aria-label="Choose columns"');
    expect(html).toMatch(/Search checkout links.*Add filter.*Bundle.*buy\/bundle.*Copy link for Bundle/s);
  });

  it("keeps export and ending search together without offering deactivation before selection", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));
    engineRead.mockResolvedValue({ ok: true, data: { giftCards: [
      { id: "one", lastCharacters: "12AB", enabled: true, expiresOn: null },
    ], pageInfo: { nextCursor: null } } });
    const page = await GiftCardsPage({ searchParams: Promise.resolve({ q: "12AB" }) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, page));
    expect(html).toMatch(/Export.*Search gift cards.*Ending 12AB/s);
    expect(html).toContain(">—<");
    expect(html).not.toContain(">Unknown<");
    expect(html).toMatch(/>Customer<.*data-phone="secondary">—</s);
    expect(html).not.toContain("Deactivate gift cards");
    expect(engineRead.mock.calls.some(([, path]) => path.includes("q=12AB"))).toBe(true);
  });

  it("excludes unknown order counts from customers with no orders", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));
    engineRead.mockResolvedValue({ ok: true, status: 200, data: {
      customers: [{ id: "a", email: "unknown@example.test" }, { id: "b", email: "none@example.test", ordersCount: 0 }],
      pageInfo: { nextCursor: null },
    } });
    const el = await CustomersPage({ searchParams: Promise.resolve({ orders: "0" }) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, el));
    expect(html).toContain("none@example.test");
    expect(html).not.toContain("unknown@example.test");
    expect(html).not.toContain('aria-label="Selection options"');
  });

  it("CustomersPage uses single batched /customers?includeStats=true&includeDefaultAddress=true with zero N+1 or /orders?limit=100 calls", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));
    engineRead.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        customers: [
          {
            id: "c1",
            email: "ada@example.test",
            firstName: "Ada",
            lastName: "Lovelace",
            acceptsMarketing: true,
            ordersCount: 14,
            totalSpentMinor: "42000",
            defaultAddress: { city: "Austin", provinceCode: "TX", countryCode: "US" },
          },
        ],
        pageInfo: { nextCursor: null },
      },
    });

    const el = await CustomersPage({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, el));
    const paths = engineRead.mock.calls.map(([, path]) => String(path));
    expect(paths).toHaveLength(1);
    expect(paths[0]).toContain("/customers?");
    expect(paths[0]).toContain("includeStats=true");
    expect(paths[0]).toContain("includeDefaultAddress=true");
    expect(paths.some((p) => p.includes("/orders"))).toBe(false);
    expect(paths.some((p) => p.includes("/customers/c1"))).toBe(false);
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("ada@example.test");
    expect(html).toContain("Gets email");
    expect(html).toContain(">Yes<");
    expect(html).toContain("Austin, United States");
    expect(html).toContain("$420.00");
    expect(html).toContain(">14<");
  });

  it("MarketingPage requests /reports/overview with compare=none and only required cards", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);
    jar.set(SESSION_COOKIE_NAME, sealSession({ key: SESSION.key, principal: PRINCIPAL }));
    engineRead.mockImplementation(async (_s: unknown, path: string) => {
      if (path.startsWith("/reports/overview")) {
        return {
          ok: true,
          status: 200,
          data: {
            currency: "USD",
            metrics: { orders: 5, returning_customer_rate: 0.4, sessions: 120 },
            cards: { sales_by_channel: { rows: [] } },
          },
        };
      }
      if (path.startsWith("/reports/sales-by-discount")) return { ok: true, status: 200, data: { rows: [] } };
      if (path.startsWith("/discounts")) return { ok: true, status: 200, data: { discounts: [] } };
      if (path.startsWith("/abandoned-checkouts")) return { ok: true, status: 200, data: { counts: { all: 0, notRecovered: 0, recovered: 0 } } };
      if (path.startsWith("/notifications")) return { ok: true, status: 200, data: { notifications: [] } };
      if (path.startsWith("/customers")) return { ok: true, status: 200, data: { customers: [], pageInfo: { nextCursor: null } } };
      if (path.startsWith("/customer-events")) return { ok: true, status: 200, data: { pixels: [] } };
      return { ok: false, status: 404, error: "unexpected" };
    });

    await MarketingPage({ searchParams: Promise.resolve({}) });
    const overviewPath = engineRead.mock.calls.map(([, p]) => String(p)).find((p) => p.startsWith("/reports/overview"))!;
    expect(overviewPath).toContain("compare=none");
    expect(overviewPath).toContain("cards=metrics,sales_by_channel,returning,sessions");
  });

  it("getItemsByIds fetches requested inventory items in one batched /inventory/items?ids=... request", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      seen.push(String(url));
      return Response.json({
        items: [{ inventoryItemId: "v1", sku: "SKU-1", levels: [] }],
        pageInfo: { nextCursor: "ignored-cursor" },
      });
    }));

    const result = await getItemsByIds(SESSION, ["v1", "v2"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("/inventory/items?ids=v1%2Cv2&includeUnstocked=true&limit=2");
    expect(result.get("v1")?.sku).toBe("SKU-1");
  });
});
