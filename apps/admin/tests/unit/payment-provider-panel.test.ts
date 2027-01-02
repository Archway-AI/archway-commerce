import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PaymentProviderPanel, type PaymentProviderStatus } from "../../src/app/(admin)/settings/archway/[page]/payment-provider-panel.tsx";
import { PlatformForm } from "../../src/app/(admin)/settings/archway/[page]/platform-form.tsx";
import TaxesAndDutiesPage from "../../src/app/(admin)/settings/taxes/page.tsx";
import { TaxesAndDutiesClient } from "../../src/app/(admin)/settings/taxes/taxes-client.tsx";
import type { SettingsPageView } from "../../src/lib/settings-types.ts";

const read = vi.hoisted(() => vi.fn());
const sessionRole = vi.hoisted(() => ({ current: "staff" as "staff" | "agent" }));
const frameCalls = vi.hoisted(() => [] as Array<{ title: string; back?: { label: string; href?: string } }>);
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { role: sessionRole.current } }) }));
vi.mock("../../src/components/frame-page.tsx", () => ({
  FramePage(props: { title: string; back?: { label: string; href?: string } }) {
    frameCalls.push(props);
    return null;
  },
  // Static rendering has no title bar, where the real TitleSlot also returns its children.
  TitleSlot: ({ children }: { children?: ReactNode }) => children,
}));

const ready = { configured: true, usable: true, mode: "test" as const, problems: [] };
const missing = { configured: false, usable: false, mode: null, problems: [] };
const blocked = { configured: true, usable: false, mode: "live" as const, problems: ["Live payments are off for this deployment."] };
const status: PaymentProviderStatus = {
  experimentalAdaptersEnabled: true,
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

it("shows routing, selectable webhook addresses and tests only usable saved configurations when experimental adapters are enabled", () => {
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
  expect(out).not.toContain('data-testid="experimental-adapters-note"');
  for (const url of Object.values(status.webhooks)) expect(out).toContain(url);
  const buttons = out.match(/<button[^>]*Test connection for[^>]*>/g) ?? [];
  expect(buttons).toHaveLength(11);
  expect(out.match(/aria-label="Copy URL to clipboard"/g)).toHaveLength(Object.values(status.webhooks).length);
  for (const name of ["Stripe", "Adyen", "Anrok", "NoFraud"]) {
    expect(buttons.find(b => b.includes(`Test connection for ${name}`))).toContain("disabled=");
  }
  for (const name of ["Direct PayPal", "Braintree", "Avalara", "NMI", "Authorize.Net", "Zonos DDP", "Signifyd v3"]) {
    const button = buttons.find(b => b.includes(`Test connection for ${name}`));
    expect(button).toBeDefined();
    expect(button).not.toContain("disabled=");
  }
});

it("keeps active providers visible when experimental options are hidden", () => {
  const out = html(createElement(PaymentProviderPanel, {
    status: { ...status, experimentalAdaptersEnabled: false, taxProviders: {} },
  }));
  for (const name of ["Avalara", "Zonos DDP", "Signifyd v3"]) {
    expect(out).toContain(`Test connection for ${name}`);
  }
  expect(out).toContain(status.webhooks.signifyd);
  expect(out).not.toContain("Test connection for NoFraud");
  expect(out).not.toContain("Test connection for Anrok");
});

it("hides experimental providers by default and shows one concise ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1 opt-in note", () => {
  const { experimentalAdaptersEnabled: _ignored, ...withoutFlag } = status;
  void _ignored;
  const phase1Status: PaymentProviderStatus = {
    ...withoutFlag,
    routing: { primary: "stripe", wallet: "none" },
    landedCostProvider: "none",
    fraudProvider: "none",
    tax: { ...missing, provider: "stripe_tax" },
  };
  const out = html(createElement(PaymentProviderPanel, { status: phase1Status }));
  const buttons = out.match(/<button[^>]*Test connection for[^>]*>/g) ?? [];
  expect(buttons).toHaveLength(3);
  expect(out.match(/aria-label="Copy URL to clipboard"/g)).toHaveLength(3);
  for (const name of ["Stripe", "Braintree", "Direct PayPal"]) {
    expect(buttons.find(b => b.includes(`Test connection for ${name}`))).toBeDefined();
  }
  for (const hidden of ["Test connection for Adyen", "Test connection for NMI", "Test connection for Authorize.Net", "Test connection for Avalara", "Test connection for Anrok", "Test connection for Zonos DDP", "Test connection for Signifyd v3", "Test connection for NoFraud"]) {
    expect(out).not.toContain(hidden);
  }
  expect(out).not.toContain("Taxes and duties");
  expect(out).not.toContain("Fraud protection");
  expect(out).toContain('data-testid="experimental-adapters-note"');
  expect(out).toContain("ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1");
});

it("hides experimental adapters and unimplemented tax providers in PlatformForm dropdowns when experimentalAdaptersEnabled is false", () => {
  const baseView: SettingsPageView = {
    id: "payment-provider",
    group: "platform",
    title: "Payment provider credentials",
    hint: "",
    href: "/settings/archway/payment-provider",
    settings: { "payments.primary": "stripe", "tax.provider": "stripe_tax", "landedCost.provider": "none", "fraud.provider": "none" },
    secrets: {},
    destinations: {},
    destinationFields: {},
    sections: [
      {
        title: "Active payment routing",
        fields: [
          {
            name: "payments.primary",
            label: "Primary payment provider",
            input: [
              { value: "stripe", label: "Stripe" },
              { value: "braintree", label: "Braintree" },
              { value: "adyen", label: "Adyen" },
              { value: "nmi", label: "NMI" },
              { value: "authorizenet", label: "Authorize.Net" },
              { value: "paypal", label: "Direct PayPal" },
            ],
          },
          {
            name: "tax.provider",
            label: "Tax engine",
            input: [
              { value: "none", label: "No tax engine" },
              { value: "stripe_tax", label: "Stripe Tax" },
              { value: "built_in_rates", label: "Built-in rates" },
              { value: "avalara", label: "Avalara" },
              { value: "taxjar", label: "TaxJar" },
              { value: "anrok", label: "Anrok" },
            ],
          },
        ],
      },
      {
        title: "Taxes and duties",
        fields: [{ name: "landedCost.provider", label: "Landed cost provider", input: [{ value: "none", label: "None" }, { value: "zonos", label: "Zonos" }] }],
      },
      {
        title: "Fraud protection",
        fields: [{ name: "fraud.provider", label: "Fraud provider", input: [{ value: "none", label: "None" }, { value: "signifyd", label: "Signifyd" }, { value: "nofraud", label: "NoFraud" }] }],
      },
    ],
    status: { experimentalAdaptersEnabled: false },
  };

  const locked = html(createElement(PlatformForm, { view: baseView }));
  for (const allowed of ['value="stripe"', 'value="braintree"', 'value="paypal"', 'value="none"', 'value="stripe_tax"']) {
    expect(locked).toContain(allowed);
  }
  for (const blockedOpt of ['value="adyen"', 'value="nmi"', 'value="authorizenet"', 'value="avalara"', 'value="anrok"', 'value="built_in_rates"', 'value="taxjar"', 'value="zonos"', 'value="signifyd"', 'value="nofraud"']) {
    expect(locked).not.toContain(blockedOpt);
  }
  expect(locked).not.toContain("Taxes and duties");
  expect(locked).not.toContain("Fraud protection");

  const unlocked = html(createElement(PlatformForm, { view: { ...baseView, status: { experimentalAdaptersEnabled: true } } }));
  for (const previewOpt of ['value="adyen"', 'value="nmi"', 'value="authorizenet"', 'value="avalara"', 'value="anrok"', 'value="zonos"', 'value="signifyd"', 'value="nofraud"']) {
    expect(unlocked).toContain(previewOpt);
  }
  // Unimplemented tax providers remain hidden even when experimental BYOK adapters are enabled.
  expect(unlocked).not.toContain('value="built_in_rates"');
  expect(unlocked).not.toContain('value="taxjar"');
});

it("omits missing webhook URLs and identifies Stripe Tax", () => {
  const out = html(createElement(PaymentProviderPanel, {
    status: { ...status, tax: { ...missing, provider: "stripe_tax" }, webhooks: { paypal: null, signifyd: null, nofraud: null, stripe: null, adyen: null, nmi: null, authorizenet: null, braintree: null } },
  }));
  expect(out).toContain("Stripe Tax");
  expect(out).not.toContain("Webhook URL");
});

it.each(["Avalara", "Anrok"])("shows %s on Taxes without reading Stripe registrations or origin and gates Zonos DDP link", async name => {
  read.mockReset()
    .mockResolvedValueOnce({ ok: true, data: { taxMode: "none", activeTaxProvider: name.toLowerCase() } })
    .mockResolvedValueOnce({ ok: true, data: { experimentalAdaptersEnabled: false } });
  const locked = html(await TaxesAndDutiesPage());
  expect(read.mock.calls.map(call => call[1])).toEqual(["/tax", "/payments"]);
  expect(locked).toContain(name);
  expect(locked).not.toContain("Configure Zonos DDP");
  expect(locked).toContain('href="/settings/archway/payment-provider"');
  expect(locked).not.toContain("Powered by Stripe Tax");

  read.mockReset()
    .mockResolvedValueOnce({ ok: true, data: { taxMode: "none", activeTaxProvider: name.toLowerCase() } })
    .mockResolvedValueOnce({ ok: true, data: { experimentalAdaptersEnabled: true } });
  const unlocked = html(await TaxesAndDutiesPage());
  expect(unlocked).toContain("Configure Zonos DDP");
});

it("keeps Stripe Tax registrations and origin on the existing tax page and gates Zonos DDP link by experimentalAdaptersEnabled", async () => {
  const mockTaxReads = (experimentalAdaptersEnabled: boolean) =>
    read.mockReset()
      .mockResolvedValueOnce({ ok: true, data: { taxMode: "stripe_tax" } })
      .mockResolvedValueOnce({ ok: true, data: { experimentalAdaptersEnabled } })
      .mockResolvedValueOnce({ ok: true, data: { configured: true, registrations: [] } })
      .mockResolvedValueOnce({ ok: true, data: { configured: true, origin: null, status: "active" } })
      .mockResolvedValueOnce({ ok: true, data: { windowDays: 365, summary: { exceeded: 0, approaching: 0, activeSalesStates: 0, monitored: 0 }, states: [] } })
      .mockResolvedValueOnce({ ok: true, data: { overrides: [] } })
      .mockResolvedValueOnce({ ok: true, data: { collections: [] } })
      .mockResolvedValueOnce({ ok: true, data: { markets: [{ name: "EU", priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" } }] } });

  mockTaxReads(false);
  const locked = html(await TaxesAndDutiesPage());
  expect(read.mock.calls.map(call => call[1])).toEqual([
    "/tax",
    "/payments",
    "/tax/registrations?status=all",
    "/tax/origin",
    "/tax/nexus",
    "/tax/overrides",
    "/collections?first=100",
    "/markets?first=50",
  ]);
  expect(locked).toContain("Powered by Stripe Tax");
  expect(locked).toContain("Add registration");
  expect(locked).toContain("Business origin");
  expect(locked).not.toContain("Configure Zonos DDP");
  expect(locked).not.toContain("All prices exclude tax");
  expect(locked).toContain("Prices include tax");
  expect(locked).toContain('href="/markets"');

  mockTaxReads(true);
  const unlocked = html(await TaxesAndDutiesPage());
  expect(unlocked).toContain("Configure Zonos DDP");
});

it("reflects mixed or empty market tax-inclusive settings and links to /markets on TaxesAndDutiesClient", () => {
  const base = {
    initialTaxMode: "stripe_tax" as const,
    configured: true,
    initialRegistrations: [],
    initialOrigin: null,
    initialOriginStatus: "active",
    loadError: null,
  };
  const mixed = html(createElement(TaxesAndDutiesClient, {
    ...base,
    markets: [
      { name: "US", priceInclusions: { taxPricingStrategy: "ADD_TAXES_AT_CHECKOUT" } },
      { name: "UK", priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" } },
    ],
  }));
  expect(mixed).toContain("1 of 2 markets include tax");
  expect(mixed).toContain('href="/markets"');
  expect(mixed).not.toContain("All prices exclude tax");

  const empty = html(createElement(TaxesAndDutiesClient, { ...base, markets: [] }));
  expect(empty).toContain("Configured per market");
  expect(empty).toContain('href="/markets"');
  expect(empty).not.toContain("All prices exclude tax");
});

it("gives Taxes and duties no Settings back link in the title bar, like the other settings pages", async () => {
  frameCalls.length = 0;
  try {
    sessionRole.current = "agent";
    html(await TaxesAndDutiesPage());
    expect(frameCalls.at(-1)).toEqual({ title: "Taxes and duties", back: undefined });

    sessionRole.current = "staff";
    read.mockReset()
      .mockResolvedValueOnce({ ok: true, data: { taxMode: "none", activeTaxProvider: "avalara" } })
      .mockResolvedValueOnce({ ok: true, data: { experimentalAdaptersEnabled: true } });
    html(await TaxesAndDutiesPage());
    expect(frameCalls.at(-1)).toEqual({ title: "Taxes and duties", back: undefined });

    read.mockReset()
      .mockResolvedValueOnce({ ok: true, data: { taxMode: "stripe_tax" } })
      .mockResolvedValueOnce({ ok: true, data: { experimentalAdaptersEnabled: false } })
      .mockResolvedValueOnce({ ok: true, data: { configured: true, registrations: [] } })
      .mockResolvedValueOnce({ ok: true, data: { configured: true, origin: null, status: "active" } })
      .mockResolvedValueOnce({ ok: true, data: { windowDays: 365, summary: { exceeded: 0, approaching: 0, activeSalesStates: 0, monitored: 0 }, states: [] } })
      .mockResolvedValueOnce({ ok: true, data: { overrides: [] } })
      .mockResolvedValueOnce({ ok: true, data: { collections: [] } })
      .mockResolvedValueOnce({ ok: true, data: { markets: [] } });
    html(await TaxesAndDutiesPage());
    expect(frameCalls.at(-1)).toEqual({ title: "Taxes and duties", back: undefined });
  } finally {
    sessionRole.current = "staff";
  }
});
