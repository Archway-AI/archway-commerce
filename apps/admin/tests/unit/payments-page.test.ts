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

function stubPaymentsFetch(
  paymentsBody: unknown,
  reconciliationBody: unknown = { items: [], counts: { total: 0, reconciling: 0, needsManualResolution: 0, unknown: 0 } },
) {
  vi.stubGlobal("fetch", async (url: URL | string) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith("/payments")) return Response.json(paymentsBody);
    if (pathname.endsWith("/payments/routing-rules")) return Response.json({ rules: [], targets: [] });
    if (pathname.endsWith("/payments/acceptance")) return Response.json({ rows: [], nextOffset: null });
    if (pathname.endsWith("/payments/reconciliation")) return Response.json(reconciliationBody);
    if (pathname.endsWith("/tax")) return Response.json({ taxMode: "none" });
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
  expect(html).toContain('data-testid="payments-phase1-note"');
});

it("omits the Phase 1 preview-adapters note when experimentalAdaptersEnabled is true", async () => {
  stubPaymentsFetch({
    experimentalAdaptersEnabled: true,
    provider: {
      name: "Stripe",
      connected: true,
      mode: "test",
      livePaymentsAllowed: false,
      usable: true,
      problems: [],
    },
    methods: [],
    capture: { method: "automatic", options: ["automatic"], detail: "Capture payment at checkout." },
  });

  const html = renderToStaticMarkup(await PaymentsPage({ searchParams: Promise.resolve({}) }));
  expect(html).not.toContain('data-testid="payments-phase1-note"');
  expect(html).toContain('href="/settings/payments/reconciliation"');
  expect(html).toContain('data-testid="reconciliation-clear-status"');
});

it("highlights open reconciliation count on /settings/payments when unresolved operations exist", async () => {
  stubPaymentsFetch(
    {
      provider: {
        name: "Stripe",
        connected: true,
        mode: "test",
        livePaymentsAllowed: false,
        usable: true,
        problems: [],
      },
      methods: [],
      capture: { method: "automatic", options: ["automatic"], detail: "Capture payment at checkout." },
    },
    {
      items: [],
      counts: { total: 3, reconciling: 1, needsManualResolution: 2, unknown: 0 },
    },
  );

  const html = renderToStaticMarkup(await PaymentsPage({ searchParams: Promise.resolve({}) }));
  expect(html).toContain('data-testid="reconciliation-open-banner"');
  expect(html).toContain("3 unresolved payment operations require review");
  expect(html).toContain("Review queue (3)");
  expect(html).toContain('href="/settings/payments/reconciliation"');
});

it("shows Not accepting payments and a blocking Braintree 3DS conflict for a non-US/CA store", async () => {
  stubPaymentsFetch({
    shopCountry: "AU",
    provider: {
      id: "braintree",
      name: "Braintree",
      connected: true,
      mode: "test",
      livePaymentsAllowed: false,
      usable: false,
      problems: [
        "Braintree requires a US or CA store and shipping destination while 3DS linkage is unproven (store country is AU). Switch to Stripe or update your store country.",
      ],
    },
    methods: [
      { id: "braintree", name: "Cards through Braintree", enabled: false, detail: "Cards are unavailable." },
      { id: "paypal", name: "PayPal", enabled: false, detail: "Through Braintree." },
      { id: "venmo", name: "Venmo", enabled: false, detail: "Through Braintree, for eligible US shoppers." },
      { id: "gift_cards", name: "Gift cards", enabled: false, detail: "Checkout gift cards require Stripe as the primary provider." },
      { id: "manual", name: "Manual payments", enabled: true, detail: "Staff can mark a draft order as paid." },
    ],
    capture: { method: "automatic", options: ["automatic", "manual", "manual_on_fulfill"], detail: "Capture payment at checkout." },
  });

  const html = renderToStaticMarkup(await PaymentsPage({ searchParams: Promise.resolve({}) }));
  expect(html).toContain("Not accepting payments");
  expect(html).not.toContain("Accepting payments");
  expect(html).toContain("No payment method is active");
  expect(html).toContain("Braintree requires a US or CA store and shipping destination while 3DS linkage is unproven (store country is AU)");
  expect(html).toContain('data-testid="provider-compatibility-conflicts"');
  expect(html).toContain('data-testid="compatibility-issue-braintree_3ds_restriction"');
});

it("shows wallets active and cards blocked when a US Braintree store sets 3DS policy to required", async () => {
  stubPaymentsFetch({
    shopCountry: "US",
    provider: {
      id: "braintree",
      name: "Braintree",
      connected: true,
      mode: "test",
      livePaymentsAllowed: false,
      usable: true,
      problems: [
        "Braintree card payments are blocked while 3D Secure 2 is set to required without proven 3DS linkage. Eligible Braintree wallets remain available, or switch to Stripe for 3DS cards.",
      ],
    },
    methods: [
      { id: "braintree", name: "Cards through Braintree", enabled: false, detail: "Cards are blocked." },
      { id: "paypal", name: "PayPal", enabled: true, detail: "Through Braintree." },
      { id: "venmo", name: "Venmo", enabled: true, detail: "Through Braintree, for eligible US shoppers." },
      { id: "gift_cards", name: "Gift cards", enabled: false, detail: "Checkout gift cards require Stripe as the primary provider." },
      { id: "manual", name: "Manual payments", enabled: true, detail: "Staff can mark a draft order as paid." },
    ],
    capture: { method: "automatic", options: ["automatic", "manual", "manual_on_fulfill"], detail: "Capture payment at checkout." },
  });

  const html = renderToStaticMarkup(await PaymentsPage({ searchParams: Promise.resolve({}) }));
  expect(html).toContain("Accepting payments");
  expect(html).toContain("PayPal, Venmo");
  expect(html).not.toContain("Cards through Braintree, PayPal");
  expect(html).toContain("Braintree card payments are blocked while 3D Secure 2 is set to required");
  expect(html).toContain('data-testid="capability-notice-braintree-cards-blocked"');
});
