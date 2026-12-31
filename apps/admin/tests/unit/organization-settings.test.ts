import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Billing from "../../src/app/(admin)/settings/billing/page.tsx";
import Organization from "../../src/app/(admin)/settings/organization/page.tsx";
import PartnerBilling from "../../src/app/(admin)/settings/partner-billing/page.tsx";
import Payouts from "../../src/app/(admin)/settings/payouts/page.tsx";
import Plan from "../../src/app/(admin)/settings/plan/page.tsx";
import { requireServerSession } from "../../src/lib/principal.ts";
import type { SessionData } from "../../src/lib/session.ts";

const redirectMock = vi.hoisted(() => vi.fn((target: string): never => {
  throw new Error(`NEXT_REDIRECT:${target}`);
}));

vi.mock("next/navigation", () => ({ redirect: redirectMock, usePathname: () => "/settings/billing" }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: vi.fn() }));

const session: SessionData = {
  principal: {
    id: "owner", name: "Store owner", kind: "person", role: "owner", orgId: "org-1",
    orgName: "Harbor Goods", currency: "CAD",
  },
  key: "fixture", exp: 1800000000, sid: "fixture-session-id-0001",
};

beforeEach(() => {
  redirectMock.mockClear();
  vi.mocked(requireServerSession).mockResolvedValue(session);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("redirects /settings/organization to /settings/general so old links keep working", () => {
  expect(() => Organization()).toThrow("NEXT_REDIRECT:/settings/general");
  expect(redirectMock).toHaveBeenCalledWith("/settings/general");
});

const win = (orders: number, gmv: string) => ({
  orders: { count: orders, gmvMinorByCurrency: { CAD: gmv } }, outbox: { events: 12, delivered: 11 }, webhooks: { deliveries: 7 }, apps: { installed: 2, platform: 1 },
});
const billing = {
  schema: "archway.commerce.billing.v1", generatedAt: "2026-12-01T00:00:00Z",
  usage: { window: { from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" }, last30Days: win(3, "12500"), allTime: win(40, "987600") },
  shipping: {
    account: { billingMode: "platform_consolidated", markupBps: 250, status: "active", mode: "live", walletFunded: false, walletMethodPriority: null },
    labels: { labelCount: 4, voidedCount: 1, carrierCostMinor: { CAD: "3000" }, platformFeeMinor: { CAD: "75" }, billedMinor: { CAD: "3075" } },
  },
  processingFees: { provider: "stripe", byCurrency: [{ currency: "CAD", transactions: 3, grossMinor: "12500", feeMinor: "400", recentFeeMinor: "400" }] },
  platformApps: [{ id: "a1", title: "Loyalty Plus", handle: "loyalty-plus", installedAt: "2026-10-01T00:00:00Z" }],
};
const payouts = {
  summary: { configured: true, balance: [{ amount: "50.00", currencyCode: "CAD" }], pendingBalance: [], nextPayout: null },
  list: { payouts: [] },
  payments: { connect: { payoutsEnabled: true } },
};

function stubEngine(billingBody: unknown) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.includes("/billing") ? billingBody
      : url.includes("/finance/summary") ? payouts.summary
      : url.includes("/finance/payouts") ? payouts.list
      : url.includes("/payments") ? payouts.payments : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
}

it("shows standalone self-hosted framing on Plan and Partner billing when platform mode is off, and provider-neutral Billing copy", async () => {
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
  vi.stubEnv("ARCHWAY_PLATFORM_MODE", "");
  stubEngine(billing);

  const planHtml = renderToStaticMarkup(await Plan());
  expect(planHtml).toContain("Plan details");
  expect(planHtml).toContain("Self-hosted (Apache-2.0) — 0% revenue share");
  expect(planHtml).toContain("40 orders");
  expect(planHtml).not.toContain("Archway Commerce is billed on what this store uses");
  expect(planHtml).not.toMatch(/not available yet/i);
  expect(planHtml).not.toMatch(/organization/i);
  expect(planHtml).not.toMatch(/<(?:button|form|input)\b/);

  const partnerHtml = renderToStaticMarkup(await PartnerBilling());
  expect(partnerHtml).toContain("Standalone self-hosted store");
  expect(partnerHtml).toContain("Apache-2.0");
  expect(partnerHtml).not.toContain("Partner expenses");
  expect(partnerHtml).not.toMatch(/<(?:button|form|input)\b/);

  const billingHtml = renderToStaticMarkup(await Billing());
  expect(billingHtml).toContain("Current billing cycle");
  expect(billingHtml).toContain("Payment processing fees");
  expect(billingHtml).not.toContain("Stripe processing fees");
  expect(billingHtml).not.toMatch(/not available yet/i);
  expect(billingHtml).not.toMatch(/organization/i);
  expect(billingHtml).not.toMatch(/<(?:button|form|input)\b/);
});

it.each([
  ["Partner expenses", PartnerBilling, "Loyalty Plus"],
  ["Plan details", Plan, "Archway Commerce is billed on what this store uses"],
  ["Current billing cycle", Billing, "Payment processing fees"],
] as const)("shows %s in platform mode from the engine's billing read, with no placeholder or payment control", async (section, page, expected) => {
  vi.stubEnv("ARCHWAY_PLATFORM_MODE", "1");
  stubEngine(billing);
  const html = renderToStaticMarkup(await page());
  expect(html).toContain(section);
  expect(html).toContain(expected);
  expect(html).not.toContain("Stripe processing fees");
  expect(html).not.toMatch(/not available yet/i);
  expect(html).not.toMatch(/organization/i);
  expect(html).not.toMatch(/<(?:button|form|input)\b/);
});

it("shows Next payout with the settlement balance and a link to the payout list", async () => {
  stubEngine(billing);
  const html = renderToStaticMarkup(await Payouts());
  expect(html).toContain("Next payout");
  expect(html).toContain("/finance/payouts");
  expect(html).toContain("Your payment provider can pay out to your bank account.");
  expect(html).not.toMatch(/not available yet/i);
});

it("shows a load error, not a placeholder, when the billing read fails", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  const html = renderToStaticMarkup(await Plan());
  expect(html).not.toMatch(/not available yet/i);
  expect(html).not.toContain("Plan details");
});

it("says the payout status could not be loaded when only the payments read fails, never that the setup does not report it", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/finance/summary")) return new Response(JSON.stringify(payouts.summary), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/finance/payouts")) return new Response(JSON.stringify(payouts.list), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 500 });
  }));
  const html = renderToStaticMarkup(await Payouts());
  expect(html).toContain("Next payout");
  expect(html).toContain("Payout status could not be loaded.");
  expect(html).not.toContain("is not reported for this payment setup");
});
