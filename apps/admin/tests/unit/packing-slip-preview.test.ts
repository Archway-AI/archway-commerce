import { it, expect } from "vitest";
import { slipDestination } from "../../src/app/(admin)/settings/packing-slips/preview.ts";

it("shows only the shipping contact and address on the packing slip", () => {
  expect(slipDestination(null)).toEqual({ name: "Not known", address: "Not known" });
  expect(slipDestination({ name: null, firstName: "Theo", lastName: "Banks", address1: "22 Mill Lane", address2: null,
    city: "Portland", province: null, provinceCode: null, zip: null, country: null, countryCode: null, phone: null, company: null }))
    .toEqual({ name: "Theo Banks", address: "22 Mill Lane, Portland" });
});
