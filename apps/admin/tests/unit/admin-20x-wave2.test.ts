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
    expect(html).toContain("Austin, United States");
    expect(html).toContain("USD 420.00");
    expect(html).toContain(">14<");
    expect(html).toContain('aria-label="Selection options"');

    const filtered = await CustomersPage({ searchParams: Promise.resolve({ orders: "2" }) });
    const filteredHtml = renderToStaticMarkup(createElement(TooltipProvider, null, filtered));
    expect(filteredHtml).toContain('aria-label="Select all on page"');
    expect(filteredHtml).not.toContain('aria-label="Selection options"');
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
