import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PaymentsPage from "../../src/app/(admin)/settings/payments/page.tsx";
import { requireServerSession } from "../../src/lib/principal.ts";
import type { SessionData } from "../../src/lib/session.ts";

vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/payments",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

const session: SessionData = {
  principal: {
    id: "owner-1",
    name: "Store owner",
    kind: "person",
    role: "owner",
    orgId: "org-1",
    orgName: "Harbor Goods",
    currency: "USD",
    timezone: "UTC",
  },
  key: "fixture",
  exp: 1800000000,
  sid: "fixture-session-id-0001",
};

beforeEach(() => {
  vi.mocked(requireServerSession).mockResolvedValue(session);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubPaymentsFetch(paymentsBody: unknown) {
  vi.stubGlobal("fetch", async (url: URL | string) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith("/payments")) return Response.json(paymentsBody);
    if (pathname.endsWith("/payments/routing-rules")) return Response.json({ rules: [], targets: [] });
    if (pathname.endsWith("/payments/acceptance")) return Response.json({ rows: [], nextOffset: null });
    throw new Error(`unexpected fetch: ${pathname}`);
  });
}

it("shows Not accepting payments and the missing publishable key sentence when Stripe lacks one", async () => {
  stubPaymentsFetch({
    provider: {
      name: "Stripe",
      connected: true,
      mode: "test",
      livePaymentsAllowed: false,
      usable: false,
      problems: ["Save your Stripe publishable key for embedded checkout."],
    },
    methods: [
      { id: "stripe", name: "Cards and wallets through Stripe", enabled: true, detail: "Stripe shows the methods." },
      { id: "manual", name: "Manual payments", enabled: true, detail: "Staff can mark a draft order as paid." },
    ],
    capture: { method: "automatic", options: ["automatic", "manual", "manual_on_fulfill"], detail: "Capture payment at checkout." },
  });

  const html = renderToStaticMarkup(await PaymentsPage({ searchParams: Promise.resolve({}) }));
  expect(html).toContain("Not accepting payments");
  expect(html).toContain('href="/drafts"');
  expect(html).toContain("only after receiving payment");
  expect(html).not.toContain("Accepting payments");
  expect(html).toContain("Save your Stripe publishable key for embedded checkout.");
});

it("does not duplicate the live-payments-off notice beside the page's own warning", async () => {
  stubPaymentsFetch({
    provider: {
      name: "Stripe",
      connected: true,
      mode: "live",
      livePaymentsAllowed: false,
      usable: false,
      problems: [
        "Live payments are off for this deployment.",
        "Save your Stripe publishable key for embedded checkout.",
      ],
    },
    methods: [],
    capture: { method: "automatic", options: ["automatic"], detail: "Capture payment at checkout." },
  });

  const html = renderToStaticMarkup(await PaymentsPage({ searchParams: Promise.resolve({}) }));
  expect(html).toContain("Live payments are turned off where this store is hosted, so the live key is not used yet.");
  expect(html).not.toContain("Live payments are off for this deployment.");
  expect(html).toContain("Save your Stripe publishable key for embedded checkout.");
});

it.each(["staff", "owner"] as const)("explains payouts and respects %s access", async role => {
  vi.mocked(requireServerSession).mockResolvedValue({ ...session, principal: { ...session.principal, role } });
  stubPaymentsFetch({ provider: { name: "Provider" }, methods: [], capture: { method: "automatic", options: ["automatic"] } });
  const out = renderToStaticMarkup(await PaymentsPage({ searchParams: Promise.resolve({}) }));
  expect(out.includes('href="/settings/payouts"')).toBe(role === "owner");
  expect(out).toContain("payout currency and payout settings");
});

it("shows the selected capture method once and keeps the restrictions in its editor", async () => {
  stubPaymentsFetch({ provider: { name: "Provider" }, methods: [], capture: { method: "automatic", options: ["automatic"], detail: "Automatically at checkout" } });
  const out = renderToStaticMarkup(await PaymentsPage({ searchParams: Promise.resolve({}) }));
  expect(out.match(/Automatically at checkout/g)).toHaveLength(1);
  expect(out).toContain("Payment capture");
});
