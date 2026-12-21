import { expect, it } from "vitest";
import { checkoutPatch, tippingPatch } from "../../src/app/(admin)/settings/checkout/checkout-form.tsx";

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
