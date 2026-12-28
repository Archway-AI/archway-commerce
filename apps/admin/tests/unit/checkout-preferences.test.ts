import { CustomerAccountsForm } from "../../src/app/(admin)/settings/customer-accounts/customer-accounts-form.tsx";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CheckoutForm, checkoutPatch, tippingPatch, tipPresetError } from "../../src/app/(admin)/settings/checkout/checkout-form.tsx";

it("sends a country list and changed checkout settings without copying sign-in or order processing", () => {
  const values = {
    shippingPhone: "REQUIRED", customerAccounts: "OPTIONAL", emailMarketingPreselectCountries: "us, CA, US ",
    orderActions: { buyAgain: true, cancel: false, return: true },
  } as const;
  expect(checkoutPatch(values, ["customerAccounts", "emailMarketingPreselectCountries", "orderActions"], 7)).toEqual({
    emailMarketingPreselectCountries: ["CA", "US"], orderActions: values.orderActions, expectedVersion: 7,
  });
  expect(checkoutPatch({ ...values, emailMarketingPreselectCountries: "" }, ["emailMarketingPreselectCountries"], 8))
    .toEqual({ emailMarketingPreselectCountries: [], expectedVersion: 8 });
  expect(checkoutPatch(values, ["shippingPhone"], 9)).toEqual({ shippingPhone: "REQUIRED", expectedVersion: 9 });
});

it("routes tipping changes to shop settings and keeps decimal percentages exact", () => {
  const values = {
    shippingPhone: "REQUIRED", customerAccounts: null, tippingEnabled: true, tippingPresets: "0.01, 5, 12.50, 50", tippingMaxBps: "33.33", tippingLabel: " ",
  } as const;
  const changed = ["shippingPhone", "tippingEnabled", "tippingPresets", "tippingMaxBps", "tippingLabel"] as const;
  expect(checkoutPatch(values, [...changed], 7)).toEqual({ shippingPhone: "REQUIRED", expectedVersion: 7 });
  expect(tippingPatch(values, [...changed])).toEqual({
    checkout: { tippingEnabled: true, tippingPresets: [1, 500, 1250, 5000], tippingMaxBps: 3333, tippingLabel: null },
  });
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it("keeps the email requirement and both tip limits visible", () => {
  const html = renderToStaticMarkup(createElement(CheckoutForm, {
    settings: { version: 1, contactMethod: "EMAIL", shippingPhone: "OPTIONAL", autoFulfill: "NONE", autoArchive: false },
    accounts: { version: 1, customerAccounts: "OPTIONAL", customerAccountsVersion: "NEW_CUSTOMER_ACCOUNTS", signInMethods: ["email"], loginRequiredAtCheckout: false },
    tipping: { "checkout.tippingEnabled": "true" },
  }));
  expect(html).toMatch(/type="radio".*Require customers to sign in before checkout.*Email is still required/s);
  expect(html).toMatch(/Suggested tips.*0.01 to 50.*Allow a custom tip.*Maximum custom tip.*0.01 to 50.*Tip heading/s);
});

it("distinguishes storefronts and keeps the guest checkout warning in view", () => {
  const html = renderToStaticMarkup(createElement(CustomerAccountsForm, {
    settings: { version: 1, customerAccounts: "OPTIONAL", customerAccountsVersion: "NEW_CUSTOMER_ACCOUNTS", signInMethods: ["email"], loginRequiredAtCheckout: false },
    clients: ["first", "second"].map(clientId => ({ clientId, public: true, redirectUris: [`https://example.org/${clientId}`], scopes: [], createdAt: "" })),
  }));
  expect(html).toMatch(/When off, customers cannot sign in or see orders. Everyone checks out as a guest.*Sign-in method.*Public client.*first.*second/s);
});

it("checks tip percentages at the same precision used for saving", () => {
  expect(tipPresetError("0.01, 5, 12.50, 50")).toBeUndefined();
  for (const input of ["", "5, 10, 55", "5, 5.0", "1,2,3,4,5", "0.001", "10, "]) {
    expect(tipPresetError(input)).toBe("Use up to four different percentages from 0.01 to 50.");
  }
});
