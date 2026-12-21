// The shop's default consent mode (privacy.defaultConsentMode). opt_in, the default, tracks nothing until the shopper says yes;
// opt_out tracks until the shopper says no. The checkout and thank-you pages tell their tracker which, and only an opt_out shop's pages say anything.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { settingsPatch } from "../shop/admin.ts";
import { ignoredReason, settingsFromEnv } from "../shop/settings.ts";
import { SETTING_PAGE } from "../shop/settings-registry.ts";
import { checkoutDepsFor } from "./config.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { checkoutPage } from "./checkout-page.ts";
import { fixture } from "./checkout-page-test-support.ts";
import { thanksPage } from "./thanks-page.ts";
import type { ThanksOrder } from "./thanks-page.ts";

describe("privacy.defaultConsentMode", () => {
  test("is a setting that takes opt_in or opt_out, on the Customer privacy page", () => {
    assert.equal(ignoredReason("privacy.defaultConsentMode", "opt_out"), null);
    assert.equal(ignoredReason("privacy.defaultConsentMode", "opt_in"), null);
    assert.equal(ignoredReason("privacy.defaultConsentMode", "maybe"), "invalid");
    assert.deepEqual(settingsPatch({ privacy: { defaultConsentMode: "opt_out" } }), { "privacy.defaultConsentMode": "opt_out" });
    assert.throws(() => settingsPatch({ privacy: { defaultConsentMode: "sometimes" } }), /opt_in or opt_out/);
    assert.equal(SETTING_PAGE["privacy.defaultConsentMode"], "customer-privacy");
  });

  test("reaches the checkout deps: opt_out only when the shop says so", () => {
    const deps = (mode?: string) => {
      const base = settingsFromEnv({});
      const settings = { ...base, privacy: { defaultConsentMode: mode } };
      return checkoutDepsFor({}, settings, paymentsFromSettings(settings, {})).consentMode;
    };
    assert.equal(deps("opt_out"), "opt_out");
    assert.equal(deps("opt_in"), "opt_in");
    assert.equal(deps(undefined), "opt_in");
  });

  const render = (consentMode?: "opt_in" | "opt_out") => checkoutPage({
    checkout: fixture("payment"), clientSecret: "cs_test_fixture_secret_x", sessionId: "cs_test_fixture", publishableKey: "pk_test_fixture", storefrontUrl: "https://shop.example",
    context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, countries: ["CA"], consentMode,
  });

  test("an opt_out shop's checkout and thank-you pages name the mode; an opt_in shop's pages are unchanged", () => {
    assert.match(render("opt_out"), /id="checkout-root"[^>]* data-consent-mode="opt_out"/);
    assert.ok(!render("opt_in").includes("data-consent-mode"));
    const order = { number: 1001, legacyId: 1000000000042n, email: null, phone: null, currency: "USD", subtotalMinor: 1000n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 1000n, capturedMinor: 1000n, refundedMinor: 0n, financialStatus: "paid", status: "open", holdReason: null, shippingAddress: null, billingAddress: null, lines: [] } as unknown as ThanksOrder;
    const analytics = { token: "t", currencyCode: "USD", subtotalPrice: { amount: 10, currencyCode: "USD" }, shippingLine: { price: { amount: 0, currencyCode: "USD" } }, totalTax: { amount: 0, currencyCode: "USD" }, totalPrice: { amount: 10, currencyCode: "USD" }, discountsAmount: { amount: 0, currencyCode: "USD" }, discountApplications: [], attributes: [], lineItems: [], order: { id: "1000000000042", customer: null } };
    assert.match(thanksPage(order, { storefrontUrl: "https://shop.example", analytics, consentMode: "opt_out" }), /id="thanks-root"[^>]* data-consent-mode="opt_out"/);
    assert.ok(!thanksPage(order, { storefrontUrl: "https://shop.example", analytics }).includes("data-consent-mode"));
  });
});
