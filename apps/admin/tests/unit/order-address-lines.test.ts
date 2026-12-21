// An order's address as the order page shows it. The engine keeps every value a merchant gave (ADMINFIX2), so a partial address reaches the page with all
// thirteen keys and nulls: the page must show what is there and not trip on what is not.
import { describe, expect, it } from "vitest";
import type { MailingAddress } from "../../src/lib/engine-types.ts";
import { addressLines } from "../../src/lib/format.ts";

const empty: MailingAddress = {
  name: null, firstName: null, lastName: null, company: null, address1: null, address2: null, city: null,
  province: null, provinceCode: null, zip: null, country: null, countryCode: null, phone: null,
};

describe("addressLines on addresses the engine keeps whole", () => {
  it("shows a zip, a province code and a phone when that is all the draft had", () => {
    expect(addressLines({ ...empty, zip: "M5V 1A1", provinceCode: "ON", phone: "+14165550100" })).toEqual(["ON M5V 1A1", "+14165550100"]);
  });
  it("shows a country name, a province name and a zip with no country code", () => {
    expect(addressLines({ ...empty, country: "Canada", province: "Ontario", zip: "M5V 1A1" })).toEqual(["Ontario M5V 1A1", "Canada"]);
  });
  it("shows a second address line that holds address3, and a zip that arrived as a number", () => {
    expect(addressLines({ ...empty, address1: "1 Main St", address2: "Apt 2, Floor 3", city: "Toronto", province: "Ontario", zip: "12345", countryCode: "CA", country: "Canada", phone: "4165550100" }))
      .toEqual(["1 Main St", "Apt 2, Floor 3", "Toronto, Ontario 12345", "Canada", "4165550100"]);
  });
});
