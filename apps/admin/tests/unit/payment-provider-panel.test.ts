import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { connectionSections } from "../../src/app/(admin)/settings/archway/[page]/connection-sections.ts";
import { PaymentProviderPanel, type PaymentProviderStatus } from "../../src/app/(admin)/settings/archway/[page]/payment-provider-panel.tsx";
import TaxesAndDutiesPage from "../../src/app/(admin)/settings/taxes/page.tsx";

const read = vi.hoisted(() => vi.fn());
const sessionRole = vi.hoisted(() => ({ current: "staff" as "staff" | "agent" }));
const frameCalls = vi.hoisted(() => [] as Array<{ title: string; back?: { label: string; href?: string } }>);
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { role: sessionRole.current } }) }));
vi.mock("../../src/components/frame-page.tsx", () => ({
  TitleSlot: ({ children }: { children: unknown }) => children,
  FramePage(props: { title: string; back?: { label: string; href?: string } }) {
    frameCalls.push(props);
    return null;
  },
}));

const ready = { configured: true, usable: true, mode: "test" as const, problems: [] };
const missing = { configured: false, usable: false, mode: null, problems: [] };
const blocked = { configured: true, usable: false, mode: "live" as const, problems: ["Live payments are off for this deployment."] };
const status: PaymentProviderStatus = {
  routing: { primary: "braintree", wallet: "braintree" },
  livePaymentsAllowed: false,
  landedCostProvider: "zonos",
  fraudProvider: "signifyd",
  providers: { paypal: ready, zonos: ready, signifyd: ready, nofraud: blocked, stripe: missing, braintree: ready, adyen: blocked, nmi: ready, authorizenet: ready },
  webhooks: {
    paypal: "https://store.example/webhooks/paypal/org",
    signifyd: "https://store.example/webhooks/fraud/signifyd/org",
    nofraud: "https://store.example/webhooks/fraud/nofraud/org",
    stripe: "https://store.example/webhooks/stripe/org",
    braintree: "https://store.example/webhooks/payments/braintree/org",
    nmi: "https://store.example/webhooks/payments/nmi/org",
    authorizenet: "https://store.example/webhooks/payments/authorizenet/org",
    adyen: "https://store.example/webhooks/payments/adyen/org",
  },
  tax: { ...ready, provider: "avalara" },
  taxProviders: { avalara: ready, anrok: missing },
};

it("shows routing, selectable webhook addresses and tests only usable saved configurations", () => {
  const out = html(createElement(PaymentProviderPanel, { status }));
  expect(out).toContain("Braintree PayPal");
  expect(out).toContain("Avalara");
  expect(out).toContain("Taxes and duties");
  expect(out).toContain("Fraud protection");
  expect(out).toContain("Landed cost provider");
  expect(out).toContain("Fraud provider");
  expect(out).toContain("Test mode");
  expect(out).toContain("Blocked");
  expect(out).toContain("Live payments are off for this deployment.");
  expect(out).toContain("Not set up");
  for (const url of Object.values(status.webhooks)) expect(out).toContain(url);
  const buttons = out.match(/<button[^>]*>/g) ?? [];
  expect(buttons).toHaveLength(11);
  for (const name of ["Stripe", "Adyen", "Anrok", "NoFraud"]) {
    expect(buttons.find(b => b.includes(`Test connection for ${name}`))).toContain("disabled=");
  }
  for (const name of ["Direct PayPal", "Braintree", "Avalara", "NMI", "Authorize.Net", "Zonos DDP", "Signifyd v3"]) {
    const button = buttons.find(b => b.includes(`Test connection for ${name}`));
    expect(button).toBeDefined();
    expect(button).not.toContain("disabled=");
  }
});

it("omits missing webhook URLs and identifies Stripe Tax", () => {
  const out = html(createElement(PaymentProviderPanel, {
    status: { ...status, tax: { ...missing, provider: "stripe_tax" }, webhooks: { paypal: null, signifyd: null, nofraud: null, stripe: null, adyen: null, nmi: null, authorizenet: null, braintree: null } },
  }));
  expect(out).toContain("Stripe Tax");
  expect(out).not.toContain("Webhook URL");
});

it.each(["Avalara", "Anrok"])("shows %s on Taxes without reading Stripe registrations or origin", async name => {
  read.mockReset().mockResolvedValueOnce({ ok: true, data: { taxMode: "none", activeTaxProvider: name.toLowerCase() } });
  const out = html(await TaxesAndDutiesPage());
  expect(read.mock.calls.map(call => call[1])).toEqual(["/tax"]);
  expect(out).toContain(name);
  expect(out).toContain("Configure Zonos DDP");
  expect(out).toContain('href="/settings/archway/payment-provider"');
  expect(out).not.toContain("Powered by Stripe Tax");
});

it.each([[true, true], [false, true], [true, false]])("tax mode loads=%s, service configured=%s", async (loaded, configured) => {
  read.mockReset()
    .mockResolvedValueOnce(loaded ? { ok: true, data: { taxMode: "stripe_tax" } } : { ok: false, status: 503 })
    .mockResolvedValueOnce({ ok: true, data: { configured, registrations: [] } })
    .mockResolvedValueOnce({ ok: true, data: { configured, origin: null, status: "active" } })
    .mockResolvedValueOnce({ ok: true, data: { windowDays: 365, summary: { exceeded: 0, approaching: 0, activeSalesStates: 0, monitored: 0 }, states: [] } })
    .mockResolvedValueOnce({ ok: true, data: { overrides: [] } })
    .mockResolvedValueOnce({ ok: true, data: { collections: [] } })
    .mockResolvedValueOnce({ ok: true, data: { configured: false } })
    .mockResolvedValueOnce({ ok: true, data: { markets: [] } });
  const out = html(await TaxesAndDutiesPage());
  expect(read.mock.calls.map(call => call[1])).toEqual([
    "/tax",
    "/tax/registrations?status=all",
    "/tax/origin",
    "/tax/nexus",
    "/tax/overrides",
    "/collections?first=100",
    "/tax/stripe-status",
    "/markets",
  ]);
  if (!loaded) {
    expect(out).toContain("Not known");
    expect(out).not.toMatch(/class="[^"]*capitalize[^"]*">Not known/);
    expect(out).toContain("Try again");
  }
  if (loaded) expect(out).toMatch(/Tax service.*Works out tax at checkout.*Stripe Tax.*Tax regions/s);
  else expect(out).not.toContain('aria-haspopup="dialog">Stripe Tax');
  expect(out).toMatch(/Tax regions.*More.*Tax provider setup/s);
  expect(out).toContain('href="/settings/archway/payment-provider"');
  if (!configured) {
    expect(out).toContain("Not connected");
    expect(out).not.toMatch(/class="[^"]*capitalize[^"]*">Not connected/);
    return;
  }
  expect(out).toContain("Add region");
  expect(out).toContain("Business origin");
  expect(out).toContain("Configure Zonos DDP");
});

it("gives Taxes and duties no Settings back link in the title bar, like the other settings pages", async () => {
  frameCalls.length = 0;
  try {
    sessionRole.current = "agent";
    html(await TaxesAndDutiesPage());
    expect(frameCalls.at(-1)).toEqual({ title: "Taxes", back: undefined });

    sessionRole.current = "staff";
    read.mockReset().mockResolvedValueOnce({ ok: true, data: { taxMode: "none", activeTaxProvider: "avalara" } });
    html(await TaxesAndDutiesPage());
    expect(frameCalls.at(-1)).toEqual({ title: "Taxes", back: undefined });

    read.mockReset()
      .mockResolvedValueOnce({ ok: true, data: { taxMode: "stripe_tax" } })
      .mockResolvedValueOnce({ ok: true, data: { configured: true, registrations: [] } })
      .mockResolvedValueOnce({ ok: true, data: { configured: true, origin: null, status: "active" } })
      .mockResolvedValueOnce({ ok: true, data: { windowDays: 365, summary: { exceeded: 0, approaching: 0, activeSalesStates: 0, monitored: 0 }, states: [] } })
      .mockResolvedValueOnce({ ok: true, data: { overrides: [] } })
      .mockResolvedValueOnce({ ok: true, data: { collections: [] } })
    .mockResolvedValueOnce({ ok: true, data: { configured: false } })
    .mockResolvedValueOnce({ ok: true, data: { markets: [] } });
    html(await TaxesAndDutiesPage());
    expect(frameCalls.at(-1)).toEqual({ title: "Taxes", back: undefined });
  } finally {
    sessionRole.current = "staff";
  }
});

it("orders connection fields by account then keys and leaves method configuration outside", () => {
  const sections = [
    { title: "Keys", fields: [{ name: "stripe.secretKey", label: "Key", input: "secret" as const }] },
    { title: "Methods", fields: [{ name: "stripe.paymentMethodConfiguration", label: "Methods", input: "text" as const }] },
    { title: "Payouts", fields: [{ name: "stripe.settlementCurrency", label: "Currency", input: "text" as const }] },
  ];
  expect(connectionSections(sections, "stripe").map(section => section.title)).toEqual(["Payouts", "Keys"]);
  expect(connectionSections(sections, "adyen")).toEqual([]);
});

it("keeps a saved payout code in the currency choices and allows the store default", async () => {
  const { payoutOptions } = await import("../../src/app/(admin)/settings/archway/[page]/connection-sections.ts");
  const options = payoutOptions("XYZ");
  expect(options[0]?.value).toBe("");
  expect(options.some(o => o.value === "XYZ")).toBe(true);
  expect(options.filter(o => o.value === "USD")).toHaveLength(1);
});
