import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PaymentsView } from "../../../../lib/settings-types.ts";
import {
  PROVIDER_CAPABILITY_ROWS,
  SUPPORTED_CHECKOUT_CURRENCIES,
  paymentCapabilityNotices,
} from "./capabilities.ts";
import { ProviderCapabilities } from "./capabilities.tsx";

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
    expect(html).toContain("CAD, USD, EUR, GBP, AUD, MXN, BRL, CHF, PLN, SEK, NOK, DKK");
    expect(html).not.toContain("<h1");
  });
});
