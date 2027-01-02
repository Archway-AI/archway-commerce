import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaymentsView, SettingsPageView } from "../../../../lib/settings-types.ts";
import {
  PROVIDER_CAPABILITY_ROWS,
  SUPPORTED_CHECKOUT_CURRENCIES,
  paymentCapabilityNotices,
  validatePaymentConfiguration,
  validatePaymentsViewConfiguration,
} from "./capabilities.ts";
import { ProviderCapabilities } from "./capabilities.tsx";
import { PayPalConnect } from "./paypal-connect.tsx";
import { RoutingRules } from "./routing-rules.tsx";
import { PlatformForm } from "../archway/[page]/platform-form.tsx";
import { TaxesAndDutiesClient } from "../taxes/taxes-client.tsx";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  return {
    active: false,
    begin() { cursor = 0; },
    reset() { slots.length = 0; cursor = 0; },
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? (next as (v: unknown) => unknown)(slots[i]) : next; }];
    },
    useRef(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
  };
});

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => (hooks.active ? hooks.useState(initial) : actual.useState(initial)),
    useRef: (initial: unknown) => (hooks.active ? hooks.useRef(initial) : actual.useRef(initial)),
    useMemo: (make: () => unknown, deps: unknown[]) => (hooks.active ? make() : actual.useMemo(make, deps)),
    useCallback: (fn: unknown, deps: unknown[]) => (hooks.active ? fn : actual.useCallback(fn as never, deps)),
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => "/settings/payments",
  useSearchParams: () => new URLSearchParams(),
}));

const basePayments = (over: Partial<PaymentsView> = {}): PaymentsView => ({
  provider: {
    id: "stripe",
    name: "Stripe",
    connected: true,
    mode: "test",
    livePaymentsAllowed: false,
    usable: true,
    problems: [],
  },
  methods: [
    { id: "stripe", name: "Cards and wallets through Stripe", enabled: true, detail: "Stripe shows the methods." },
    { id: "manual", name: "Manual payments", enabled: true, detail: "Staff can mark a draft order as paid." },
  ],
  capture: { method: "automatic", options: ["automatic", "manual", "manual_on_fulfill"], detail: "Capture payment at checkout." },
  ...over,
});

describe("provider capabilities matrix", () => {
  it("matches the exact 12 CHECKOUT_CURRENCIES defined in src/money/currencies.ts", () => {
    const currenciesSource = readFileSync(
      path.resolve(import.meta.dirname, "../../../../../../../src/money/currencies.ts"),
      "utf8",
    );
    const block = /export const CHECKOUT_CURRENCIES[^=]*=\s*\[([\s\S]*?)\];/.exec(currenciesSource)?.[1] ?? "";
    const codes = [...block.matchAll(/"([A-Z]{3})"/g)].map((m) => m[1]);
    expect(codes).toHaveLength(12);
    expect([...SUPPORTED_CHECKOUT_CURRENCIES]).toEqual(codes);
  });

  it("reports accurate checkout capability support for Stripe, PayPal Complete Payments, and Braintree", () => {
    const byId = new Map(PROVIDER_CAPABILITY_ROWS.map((row) => [row.id, row]));
    expect(byId.get("conventional_checkout")).toMatchObject({
      stripe: { label: "Yes" },
      paypal: { label: "Yes" },
      braintree: { label: "Yes" },
    });
    expect(byId.get("stripe_tax")).toMatchObject({
      stripe: { label: "Yes" },
      paypal: { label: "No" },
      braintree: { label: "No" },
    });
    expect(byId.get("gift_cards_store_credit")).toMatchObject({
      stripe: { label: "Conditional" },
      paypal: { label: "No" },
      braintree: { label: "No" },
    });
    expect(byId.get("subscriptions_preorders")).toMatchObject({
      stripe: { label: "Conditional" },
      paypal: { label: "No" },
      braintree: { label: "No" },
    });
    expect(byId.get("agent_checkout")).toMatchObject({
      stripe: { label: "Conditional" },
      paypal: { label: "No" },
      braintree: { label: "No" },
    });
    expect(byId.get("card_auth_3ds")).toMatchObject({
      stripe: { label: "Full" },
      paypal: { label: "PayPal wallet" },
      braintree: { label: "Restricted" },
    });
  });

  it("shows Stripe combination limits notice when Stripe is configured", () => {
    const notices = paymentCapabilityNotices({ payments: basePayments(), taxMode: "none" });
    expect(notices.map((n) => n.id)).toEqual(["stripe-combination-limits"]);
    expect(notices[0]?.message).toContain("Gift cards cannot combine with subscriptions or preorders");
    expect(notices[0]?.message).toContain("Tax-inclusive subscriptions with Stripe Tax and calculated-tax preorders are refused");
  });

  it("warns when PayPal or Braintree is enabled alongside Stripe Tax", () => {
    const paypalAndStripe = basePayments({
      paypalConnect: {
        authMode: "oauth_partner",
        testEnabled: true,
        liveEnabled: false,
        live: false,
        usable: true,
        disconnected: false,
        banner: null,
        chargesEnabled: true,
        detailsSubmitted: true,
        capabilitiesSyncedAt: null,
        lastDisconnectedAt: null,
      },
    });
    const notices = paymentCapabilityNotices({ payments: paypalAndStripe, taxMode: "stripe_tax" });
    expect(notices.map((n) => n.id)).toEqual(["non-stripe-with-stripe-tax", "stripe-combination-limits"]);
    expect(notices[0]?.tone).toBe("warning");
    expect(notices[0]?.message).toContain("Stripe Tax runs on Stripe checkouts only, not PayPal or Braintree");
    expect(notices[0]?.message).toContain("delivery address on the cart before payment");

    const braintreeTargetNotices = paymentCapabilityNotices({
      payments: basePayments({
        provider: {
          id: "braintree",
          name: "Braintree",
          connected: true,
          mode: "test",
          livePaymentsAllowed: false,
          usable: false,
          problems: ["Braintree checkout is unavailable while automatic tax is enabled. Switch to Stripe or set tax calculation to none."],
        },
        methods: [{ id: "braintree", name: "Cards through Braintree", enabled: false, detail: "3DS unavailable" }],
      }),
      taxMode: null,
    });
    expect(braintreeTargetNotices.map((n) => n.id)).toEqual(["non-stripe-with-stripe-tax"]);
    expect(braintreeTargetNotices[0]?.title).toContain("Braintree");
  });

  it("renders the Provider capabilities table, currencies, and contextual notices", () => {
    const html = renderToStaticMarkup(
      createElement(ProviderCapabilities, {
        payments: basePayments(),
        routingTargets: [{ merchantAccountId: "acct-pp", providerAccountId: "prov-pp", paymentProvider: "paypal", name: "PayPal", live: false }],
        taxMode: "stripe_tax",
      }),
    );
    expect(html).toContain("Provider capabilities");
    expect(html).toContain("PayPal Complete Payments");
    expect(html).toContain("Braintree");
    expect(html).toContain('data-testid="capability-notice-non-stripe-with-stripe-tax"');
    expect(html).toContain('data-testid="capability-notice-stripe-combination-limits"');
    expect(html).toContain('data-testid="provider-compatibility-conflicts"');
    expect(html).toContain("CAD, USD, EUR, GBP, AUD, MXN, BRL, CHF, PLN, SEK, NOK, DKK");
    expect(html).not.toContain("<h1");
  });
});

describe("payment configuration compatibility validator and pre-save guards", () => {
  it("accepts Stripe + Stripe Tax with zero conflicts or warnings", () => {
    const result = validatePaymentConfiguration({
      primaryProvider: "stripe",
      enabledProviders: ["stripe"],
      taxMode: "stripe_tax",
    });
    expect(result).toEqual({
      valid: true,
      hasBlockingConflicts: false,
      requiresAcknowledgment: false,
      issues: [],
    });
  });

  it("blocks PayPal or Braintree combined with automatic Stripe Tax", () => {
    const paypalTax = validatePaymentConfiguration({
      primaryProvider: "stripe",
      enabledProviders: ["paypal"],
      taxMode: "stripe_tax",
    });
    expect(paypalTax.valid).toBe(false);
    expect(paypalTax.hasBlockingConflicts).toBe(true);
    expect(paypalTax.issues.find((i) => i.code === "stripe_tax_with_non_stripe_provider")).toMatchObject({
      severity: "block",
      providers: ["paypal"],
    });

    const braintreeTax = validatePaymentConfiguration({
      primaryProvider: "braintree",
      taxMode: "stripe_tax",
    });
    expect(braintreeTax.valid).toBe(false);
    expect(braintreeTax.hasBlockingConflicts).toBe(true);
    expect(braintreeTax.issues.map((i) => i.code)).toContain("stripe_tax_with_non_stripe_provider");
  });

  it("blocks Braintree when 3DS challenge linkage is required or shop/shipping country is outside US/CA, and warns when either is unknown", () => {
    for (const blockedCase of [
      { shippingCountry: "GB" },
      { shippingCountry: "AU" },
      { shopCountry: "AU" },
      { shopCountry: "DE", shippingCountry: "DE" },
      { shopCountry: "AU", shippingCountry: "AU" },
      { shopCountry: "US", shippingCountry: "AU" },
      { shopCountry: "AU", shippingCountry: "US" },
      { shopCountry: "US", shippingCountry: "XX" },
      { shopCountry: "US", shippingCountry: "US", require3dsLinkage: true },
    ]) {
      const result = validatePaymentConfiguration({
        primaryProvider: "braintree",
        taxMode: "none",
        ...blockedCase,
      });
      expect(result.valid).toBe(false);
      expect(result.hasBlockingConflicts).toBe(true);
      const issue = result.issues.find((i) => i.code === "braintree_3ds_restriction");
      expect(issue).toMatchObject({ severity: "block" });
      expect(issue?.message).toContain("shop country and shipping destination");
    }

    for (const allowedCase of [
      { shopCountry: "US", shippingCountry: "US" },
      { shopCountry: "CA", shippingCountry: "CA" },
      { shopCountry: "US", shippingCountry: "CA" },
      { shopCountry: "CA", shippingCountry: "US" },
    ]) {
      const result = validatePaymentConfiguration({
        primaryProvider: "braintree",
        taxMode: "none",
        ...allowedCase,
      });
      expect(result.valid).toBe(true);
      expect(result.hasBlockingConflicts).toBe(false);
      expect(result.requiresAcknowledgment).toBe(true);
      expect(result.issues.map((i) => i.code)).toEqual(["non_stripe_unsupported_cart_features"]);
    }

    for (const unknownCase of [
      {},
      { shopCountry: "US" },
      { shippingCountry: "US" },
      { shopCountry: "", shippingCountry: "CA" },
      { shopCountry: "US", shippingCountry: "" },
    ]) {
      const result = validatePaymentConfiguration({
        primaryProvider: "braintree",
        taxMode: "none",
        ...unknownCase,
      });
      expect(result.valid).toBe(true);
      expect(result.hasBlockingConflicts).toBe(false);
      expect(result.requiresAcknowledgment).toBe(true);
      expect(result.issues.map((i) => i.code)).toEqual([
        "braintree_3ds_restriction",
        "non_stripe_unsupported_cart_features",
      ]);
      expect(result.issues[0]?.severity).toBe("warning");
      expect(result.issues[0]?.message).toContain("shop country and shipping destination");
    }

    const auView = validatePaymentsViewConfiguration({
      payments: basePayments({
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
        ],
      }),
      taxMode: "none",
    });
    expect(auView.hasBlockingConflicts).toBe(true);
    expect(auView.issues.find((i) => i.code === "braintree_3ds_restriction")).toMatchObject({ severity: "block" });

    const auHtml = renderToStaticMarkup(
      createElement(ProviderCapabilities, {
        payments: basePayments({
          shopCountry: "AU",
          provider: {
            id: "braintree",
            name: "Braintree",
            connected: true,
            mode: "test",
            livePaymentsAllowed: false,
            usable: false,
            problems: [],
          },
          methods: [
            { id: "braintree", name: "Cards through Braintree", enabled: false, detail: "Cards are unavailable." },
            { id: "paypal", name: "PayPal", enabled: false, detail: "Through Braintree." },
          ],
        }),
        taxMode: "none",
      }),
    );
    expect(auHtml).toContain('data-testid="provider-compatibility-conflicts"');
    expect(auHtml).toContain('data-testid="compatibility-issue-braintree_3ds_restriction"');
    expect(auHtml).toContain('data-severity="block"');
    expect(auHtml).not.toContain('data-testid="capability-notice-braintree-cards-blocked"');

    const usRequiredHtml = renderToStaticMarkup(
      createElement(ProviderCapabilities, {
        payments: basePayments({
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
          ],
        }),
        taxMode: "none",
      }),
    );
    expect(usRequiredHtml).not.toContain('data-testid="provider-compatibility-conflicts"');
    expect(usRequiredHtml).toContain('data-testid="capability-notice-braintree-cards-blocked"');
    expect(usRequiredHtml).toContain("Braintree card payments blocked");
  });

  it("flags active gift cards, subscriptions, and preorders on non-Stripe routes for acknowledgment", () => {
    const result = validatePaymentConfiguration({
      primaryProvider: "paypal",
      taxMode: "none",
      enabledFeatures: { giftCards: true, subscriptions: true, preorders: true },
    });
    expect(result.hasBlockingConflicts).toBe(false);
    expect(result.requiresAcknowledgment).toBe(true);
    const featureIssue = result.issues.find((i) => i.code === "non_stripe_unsupported_cart_features");
    expect(featureIssue?.message).toContain("gift cards, subscriptions, preorders");
    expect(featureIssue?.message).toContain("PayPal");
  });

  it("validates PaymentsView directly and surfaces blocking alerts in PayPalConnect, PlatformForm, and TaxesAndDutiesClient", () => {
    const viewCheck = validatePaymentsViewConfiguration({
      payments: basePayments({
        paypalConnect: {
          authMode: "oauth_partner",
          testEnabled: true,
          liveEnabled: false,
          live: false,
          usable: true,
          disconnected: false,
          banner: null,
          chargesEnabled: true,
          detailsSubmitted: true,
          capabilitiesSyncedAt: null,
          lastDisconnectedAt: null,
        },
      }),
      taxMode: "stripe_tax",
    });
    expect(viewCheck.hasBlockingConflicts).toBe(true);

    const paypalHtml = renderToStaticMarkup(
      createElement(PayPalConnect, {
        orgId: "org-1",
        taxMode: "stripe_tax",
        summary: {
          authMode: null,
          testEnabled: true,
          liveEnabled: false,
          live: false,
          usable: false,
          disconnected: false,
          banner: null,
          chargesEnabled: false,
          detailsSubmitted: false,
          capabilitiesSyncedAt: null,
          lastDisconnectedAt: null,
        },
      }),
    );
    expect(paypalHtml).toContain('data-testid="paypal-compatibility-alert"');
    expect(paypalHtml).toMatch(/<button[^>]*disabled[^>]*>Connect PayPal \(sandbox\)/);

    const conflictView: SettingsPageView = {
      id: "payment-provider",
      group: "platform",
      title: "Payment provider credentials",
      hint: "",
      href: "/settings/archway/payment-provider",
      settings: { "payments.primary": "paypal", "tax.provider": "stripe_tax" },
      secrets: {},
      destinations: {},
      destinationFields: {},
      sections: [
        {
          title: "Active payment routing",
          fields: [
            { name: "payments.primary", label: "Primary payment provider", input: [{ value: "stripe", label: "Stripe" }, { value: "paypal", label: "Direct PayPal" }] },
            { name: "tax.provider", label: "Tax engine", input: [{ value: "none", label: "None" }, { value: "stripe_tax", label: "Stripe Tax" }] },
          ],
        },
      ],
      status: { experimentalAdaptersEnabled: false },
    };
    const platformHtml = renderToStaticMarkup(createElement(PlatformForm, { view: conflictView }));
    expect(platformHtml).toContain('data-testid="payment-provider-compatibility-alerts"');
    expect(platformHtml).toContain("PayPal cannot run with automatic Stripe Tax");

    const taxHtml = renderToStaticMarkup(
      createElement(TaxesAndDutiesClient, {
        initialTaxMode: "none",
        configured: true,
        initialRegistrations: [],
        initialOrigin: null,
        initialOriginStatus: "active",
        paymentProviders: { primaryProvider: "paypal", enabledProviders: ["paypal"] },
        loadError: null,
      }),
    );
    expect(taxHtml).toContain('data-testid="tax-payment-compatibility-alert"');
    expect(taxHtml).toMatch(/role="switch"[^>]*disabled/);
  });

  it("blocks conflicting auto-tax routing rules before save and requires acknowledgment for non-Stripe warning routes in RoutingRules", () => {
    type Props = Record<string, unknown> & { children?: ReactNode };
    const elements = (node: unknown): ReactElement<Props>[] => {
      if (Array.isArray(node)) return node.flatMap(elements);
      if (!isValidElement<Props>(node)) return [];
      const expanded =
        typeof node.type === "function"
          ? elements((node.type as (props: Props) => ReactNode)(node.props))
          : Object.values(node.props).flatMap((v) => (Array.isArray(v) || isValidElement(v) ? elements(v) : []));
      return [node, ...expanded];
    };
    const targets = [
      { paymentProvider: "stripe", providerAccountId: "a", merchantAccountId: "m-stripe", name: "Stripe Main", live: false },
      { paymentProvider: "paypal", providerAccountId: "b", merchantAccountId: "m-paypal", name: "PayPal Main", live: false },
      { paymentProvider: "braintree", providerAccountId: "c", merchantAccountId: "m-bt", name: "Braintree Main", live: false },
    ];

    try {
      hooks.active = true;
      hooks.reset();
      const renderWithTax = (taxMode: "stripe_tax" | "none") => {
        hooks.begin();
        return RoutingRules({ rules: [], targets, taxMode });
      };

      let tree = renderWithTax("stripe_tax");
      const createBtn = elements(tree).find((el) => el.type === "button" && el.props.children === "Create rule");
      expect(createBtn).toBeDefined();
      (createBtn!.props.onClick as () => void)();

      tree = renderWithTax("stripe_tax");
      const primarySelect = elements(tree).find((el) => el.type === "select" && el.props.name === "primary");
      expect(primarySelect).toBeDefined();
      (primarySelect!.props.onChange as (e: unknown) => void)({ target: { value: "m-paypal" } });

      tree = renderWithTax("stripe_tax");
      const saveBtnBlocked = elements(tree).find((el) => el.type === "button" && el.props.children === "Save rule");
      expect(saveBtnBlocked?.props.disabled).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === "routing-compatibility-ack")).toBe(false);

      hooks.reset();
      tree = renderWithTax("none");
      (elements(tree).find((el) => el.type === "button" && el.props.children === "Create rule")!.props.onClick as () => void)();
      tree = renderWithTax("none");
      (elements(tree).find((el) => el.type === "select" && el.props.name === "primary")!.props.onChange as (e: unknown) => void)({ target: { value: "m-bt" } });

      tree = renderWithTax("none");
      expect(elements(tree).find((el) => el.type === "button" && el.props.children === "Save rule")?.props.disabled).toBe(true);
      const ackBox = elements(tree).find((el) => el.props["data-testid"] === "routing-compatibility-ack");
      expect(ackBox).toBeDefined();
      (ackBox!.props.onChange as (e: unknown) => void)({ target: { checked: true } });

      tree = renderWithTax("none");
      expect(elements(tree).find((el) => el.type === "button" && el.props.children === "Save rule")?.props.disabled).toBe(false);

      // Non-US/CA shopCountry blocks Braintree routing rules in RoutingRules even when shippingCountry is US.
      hooks.reset();
      const renderWithShop = (shopCountry: string | null) => {
        hooks.begin();
        return RoutingRules({ rules: [], targets, taxMode: "none", shopCountry });
      };
      tree = renderWithShop("AU");
      (elements(tree).find((el) => el.type === "button" && el.props.children === "Create rule")!.props.onClick as () => void)();
      tree = renderWithShop("AU");
      (elements(tree).find((el) => el.type === "select" && el.props.name === "primary")!.props.onChange as (e: unknown) => void)({ target: { value: "m-bt" } });
      tree = renderWithShop("AU");
      (elements(tree).find((el) => el.type === "input" && el.props.name === "shippingCountry")!.props.onChange as (e: unknown) => void)({ target: { value: "US" } });
      tree = renderWithShop("AU");
      expect(elements(tree).find((el) => el.type === "button" && el.props.children === "Save rule")?.props.disabled).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === "routing-compatibility-ack")).toBe(false);
      expect(
        elements(tree).some(
          (el) =>
            el.props["data-testid"] === "compatibility-issue-braintree_3ds_restriction" &&
            el.props["data-severity"] === "block",
        ),
      ).toBe(true);

      // US shopCountry with US shippingCountry clears the Braintree 3DS warning and only requires non-Stripe scope ack.
      hooks.reset();
      tree = renderWithShop("US");
      (elements(tree).find((el) => el.type === "button" && el.props.children === "Create rule")!.props.onClick as () => void)();
      tree = renderWithShop("US");
      (elements(tree).find((el) => el.type === "select" && el.props.name === "primary")!.props.onChange as (e: unknown) => void)({ target: { value: "m-bt" } });
      tree = renderWithShop("US");
      (elements(tree).find((el) => el.type === "input" && el.props.name === "shippingCountry")!.props.onChange as (e: unknown) => void)({ target: { value: "US" } });
      tree = renderWithShop("US");
      expect(
        elements(tree).some((el) => el.props["data-testid"] === "compatibility-issue-braintree_3ds_restriction"),
      ).toBe(false);
      expect(elements(tree).some((el) => el.props["data-testid"] === "routing-compatibility-ack")).toBe(true);

      // AU Braintree-primary store usable only via Stripe fallback must not show the Braintree wallets-available notice.
      const auFallbackNotices = paymentCapabilityNotices({
        payments: basePayments({
          shopCountry: "AU",
          provider: {
            id: "braintree",
            name: "Braintree",
            connected: true,
            mode: "test",
            livePaymentsAllowed: false,
            usable: true,
            problems: ["Braintree cannot process checkouts for store country AU while 3DS linkage is unproven; active routing rules fall back to another provider."],
          },
          methods: [
            { id: "braintree", name: "Cards through Braintree", enabled: false, detail: "Cards unavailable." },
            { id: "paypal", name: "PayPal", enabled: false, detail: "Through Braintree." },
            { id: "venmo", name: "Venmo", enabled: false, detail: "Through Braintree." },
            { id: "stripe_fallback", name: "Cards and wallets through Stripe (routing fallback)", enabled: true, detail: "Fallback active." },
          ],
        }),
        taxMode: "none",
      });
      expect(auFallbackNotices.some((n) => n.id === "braintree-cards-blocked")).toBe(false);
    } finally {
      hooks.active = false;
      hooks.reset();
    }
  });
});

afterEach(() => {
  hooks.active = false;
});
