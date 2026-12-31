import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectPaymentProvider, StaleNotice } from "../../src/components/finance.tsx";

const { read, session, redirect } = vi.hoisted(() => ({
  read: vi.fn(),
  session: vi.fn(),
  redirect: vi.fn((href: string) => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect,
}));
vi.mock("../../src/lib/engine.ts", async (actual) => {
  const real = await actual<typeof import("../../src/lib/engine.ts")>();
  return { ...real, engineOrgFetch: read };
});
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: async () => [] }));

const DomainsPage = (await import("../../src/app/(admin)/settings/domains/page.tsx")).default;
const SettingsPage = (await import("../../src/app/(admin)/settings/page.tsx")).default;
const ArchwayCommerceRedirect = (await import("../../src/app/(admin)/settings/archway/page.tsx")).default;
const PayoutsSettingsPage = (await import("../../src/app/(admin)/settings/payouts/page.tsx")).default;
const FinancePage = (await import("../../src/app/(admin)/finance/page.tsx")).default;
const TransactionsPage = (await import("../../src/app/(admin)/finance/transactions/page.tsx")).default;
const { PayoutsSplitView } = await import("../../src/app/(admin)/finance/payouts/split-view.tsx");
const { engineBaseUrl } = await import("../../src/lib/engine.ts");

async function renderAsync(node: unknown): Promise<string> {
  let el = node as { type?: unknown; props?: unknown };
  while (el && typeof el.type === "function" && el.type.constructor.name === "AsyncFunction") {
    el = await (el.type as (p: unknown) => Promise<typeof el>)(el.props);
  }
  return html(el as never);
}

beforeEach(() => {
  read.mockReset();
  redirect.mockClear();
  session.mockResolvedValue({
    key: "k",
    sid: "s",
    exp: 0,
    principal: { id: "owner-1", kind: "person", role: "owner", name: "Owner", orgId: "org-1", orgName: "Fieldwork Goods", currency: "USD" },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Wave A admin copy, routing, and engine URL polish", () => {
  it("defaults COMMERCE_ENGINE_URL to http://127.0.0.1:4318", () => {
    vi.stubEnv("COMMERCE_ENGINE_URL", undefined);
    expect(engineBaseUrl()).toBe("http://127.0.0.1:4318");
  });

  it("redirects /settings/archway to /settings without a stale hash", () => {
    expect(() => ArchwayCommerceRedirect()).toThrow("NEXT_REDIRECT:/settings");
    expect(redirect).toHaveBeenCalledWith("/settings");
  });

  it("scrubs platform operator copy from Domains empty state and missing DNS targets", async () => {
    read.mockResolvedValueOnce({ ok: true, data: { domains: [], shopDomain: null, primary: null, apiHost: null, verification: "" } });
    const emptyOut = html(await DomainsPage());
    expect(emptyOut).not.toMatch(/platform operator/i);

    read.mockResolvedValueOnce({
      ok: true,
      data: {
        domains: [
          {
            host: "shop.example.com",
            primary: false,
            status: "awaiting_verification",
            verified: false,
            records: [{ type: "CNAME", name: "shop.example.com", value: null }],
            challenge: null,
            removable: true,
            checkedAt: null,
            verifiedAt: null,
          },
        ],
        shopDomain: "shop.example.com",
        primary: null,
        apiHost: null,
        verification: "Check DNS after saving.",
      },
    });
    const pendingOut = html(await DomainsPage());
    expect(pendingOut).not.toMatch(/platform operator/i);
    expect(pendingOut).toContain("Hosting and URLs");
  });

  it("links Settings Taxes additional configuration directly to /markets without 'cannot be changed here yet'", async () => {
    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path === "/tax") return { ok: true, data: { taxMode: "stripe_tax" } };
      if (path === "/tax/stripe-status") return { ok: true, data: { configured: false } };
      if (path === "/markets?first=50") {
        return { ok: true, data: { markets: [{ name: "EU", enabled: true, priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" } }] } };
      }
      return { ok: false, status: 404, error: "not found" };
    });
    const out = await renderAsync(await SettingsPage({ searchParams: Promise.resolve({ section: "taxes" }) }));
    expect(out).not.toContain("cannot be changed here yet");
    expect(out).toContain('href="/markets"');
    expect(out).toContain("Prices include tax");
  });

  it("uses payment-provider-neutral copy across Finance, Payouts, Transactions, and Settings > Payouts", async () => {
    const connectOut = html(createElement(ConnectPaymentProvider));
    expect(connectOut).not.toContain("Connect Stripe");
    expect(connectOut).toContain("Connect a payment provider");
    expect(connectOut).toContain('href="/settings/payments"');

    const staleOut = html(createElement(StaleNotice, { syncedAt: null, timeZone: "UTC" }));
    expect(staleOut).not.toContain("Stripe");
    expect(staleOut).toContain("payment provider");

    const emptySummary = {
      configured: true,
      stale: false,
      syncedAt: null,
      balance: [],
      pendingBalance: [],
      nextPayout: null,
      totals: [],
      recentPayouts: [],
      disputes: { open: 0, total: 0 },
    };

    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path.startsWith("/finance/summary")) return { ok: true, data: emptySummary };
      if (path.startsWith("/finance/payouts")) return { ok: true, data: { configured: true, stale: false, syncedAt: null, payouts: [] } };
      if (path.startsWith("/finance/transactions")) return { ok: true, data: { configured: false, stale: false, syncedAt: null, transactions: [], nextCursor: null } };
      if (path === "/payments") return { ok: true, data: { provider: { name: "PayPal", connected: false, mode: null, livePaymentsAllowed: false, usable: false }, methods: [], capture: { method: "automatic", options: ["automatic"], detail: "" } } };
      return { ok: false, status: 404, error: "not found" };
    });

    const financeOut = html(await FinancePage({ searchParams: Promise.resolve({}) }));
    expect(financeOut).not.toContain("once Stripe sends");
    expect(financeOut).toContain("your payment provider");

    const splitOut = html(await PayoutsSplitView({ params: {}, selectedId: null }));
    expect(splitOut).not.toContain("once Stripe sends");
    expect(splitOut).toContain("your payment provider");

    const txOut = html(await TransactionsPage({ searchParams: Promise.resolve({}) }));
    expect(txOut).not.toContain("Connect Stripe");
    expect(txOut).toContain("Connect a payment provider");

    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path.startsWith("/finance/summary")) return { ok: true, data: { ...emptySummary, configured: false } };
      if (path.startsWith("/finance/payouts")) return { ok: true, data: { configured: false, stale: false, syncedAt: null, payouts: [] } };
      if (path === "/payments") return { ok: true, data: { provider: { name: "Braintree", connected: false, mode: null, livePaymentsAllowed: false, usable: false }, methods: [], capture: { method: "automatic", options: ["automatic"], detail: "" } } };
      return { ok: false, status: 404, error: "not found" };
    });
    const settingsPayoutsOut = html(await PayoutsSettingsPage());
    expect(settingsPayoutsOut).not.toContain("Connect Stripe in Payments");
    expect(settingsPayoutsOut).not.toContain("once Stripe sends");
    expect(settingsPayoutsOut).toContain("payment provider");
  });
});
