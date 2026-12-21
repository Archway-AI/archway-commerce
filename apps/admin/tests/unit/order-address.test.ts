import { expect, test } from "vitest";
import type { MailingAddress } from "../../src/lib/engine-types.ts";
import { addressLines } from "../../src/lib/format.ts";

const draftAddress: MailingAddress = {
  name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: "Analytical",
  address1: "1 Main St", address2: "Unit 4", city: "Toronto", province: null, provinceCode: "ON",
  zip: "M5V 1A1", country: "Canada", countryCode: "CA", phone: null,
};

test("a draft address shows the name, company, street, city line and country", () => {
  expect(addressLines(draftAddress)).toEqual(["Ada Lovelace", "Analytical", "1 Main St", "Unit 4", "Toronto, ON M5V 1A1", "Canada"]);
});

test("a region with only a name still appears on the city line", () => {
  expect(addressLines({ ...draftAddress, provinceCode: null, province: "Ontario" })).toContain("Toronto, Ontario M5V 1A1");
});

test("a draft without an address has no lines", () => {
  expect(addressLines(null)).toEqual([]);
});
