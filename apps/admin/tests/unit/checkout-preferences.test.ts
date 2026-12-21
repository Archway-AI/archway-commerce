import { expect, it } from "vitest";
import { checkoutPatch } from "../../src/app/(admin)/settings/checkout/checkout-form.tsx";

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
