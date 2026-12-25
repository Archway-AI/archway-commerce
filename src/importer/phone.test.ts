import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateAddress } from "../customer/addresses.ts";
import { normalizePhone } from "../customer/profile-input.ts";
import { addUniqueWarning, normalizeImportedPhone } from "./phone.ts";

describe("normalizeImportedPhone", () => {
  test("preserves valid E.164 phone numbers and strips standard formatting punctuation", () => {
    const cases: Array<[string, string | null | undefined, string]> = [
      ["+15035550101", "US", "+15035550101"],
      ["+1 (555) 555-0199", "US", "+15555550199"],
      [" +1.555.555.0199 ", null, "+15555550199"],
      ["(+1) 555\u2013555\u20130199", undefined, "+15555550199"],
      ["+44 20 7946 0958", "GB", "+442079460958"],
      ["+49 (30) 555-0199", "DE", "+49305550199"],
      ["+81 3-5550-0199", "JP", "+81355500199"],
    ];
    for (const [raw, country, expected] of cases) {
      const result = normalizeImportedPhone(raw, country);
      assert.deepEqual(result, { phone: expected, dropped: false }, raw);
      assert.equal(normalizePhone(result.phone!), expected, `must satisfy checkProfile E.164: ${raw}`);
      const addrErrors = validateAddress({
        address1: "100 Alpine Way",
        address2: null,
        city: "Portland",
        company: null,
        countryCode: country ?? "US",
        firstName: "Avery",
        lastName: "Northwind",
        phoneNumber: result.phone,
        zip: "97201",
        zoneCode: null,
      });
      assert.deepEqual(addrErrors, [], `must satisfy validateAddress: ${raw}`);
    }
  });

  test("normalizes US and CA 10-digit and leading-1 11-digit local numbers to E.164", () => {
    const cases: Array<[string, string, string]> = [
      ["(555) 555-0199", "US", "+15555550199"],
      ["555-555-0199", "US", "+15555550199"],
      ["555.555.0199", "US", "+15555550199"],
      ["555 555 0199", "ca", "+15555550199"],
      ["5555550199", "CA", "+15555550199"],
      ["1-555-555-0199", "US", "+15555550199"],
      ["1 (555) 555-0199", "CA", "+15555550199"],
      ["15555550199", "US", "+15555550199"],
      ["(1) 555-555-0199", "US", "+15555550199"],
    ];
    for (const [raw, country, expected] of cases) {
      const result = normalizeImportedPhone(raw, country);
      assert.deepEqual(result, { phone: expected, dropped: false }, `${raw} (${country})`);
      assert.equal(normalizePhone(result.phone!), expected);
      const addrErrors = validateAddress({
        address1: "200 Northwind Ave",
        address2: null,
        city: country.toUpperCase() === "CA" ? "Toronto" : "Seattle",
        company: null,
        countryCode: country.toUpperCase(),
        firstName: "Jordan",
        lastName: "Alpine",
        phoneNumber: result.phone,
        zip: country.toUpperCase() === "CA" ? "M5V 1A1" : "98101",
        zoneCode: country.toUpperCase() === "CA" ? "ON" : "WA",
      });
      assert.deepEqual(addrErrors, [], `must satisfy validateAddress: ${raw}`);
    }
  });

  test("omits unparseable phones, extensions, invalid lengths, and local non-US/CA numbers with dropped=true", () => {
    const cases: Array<[string, string | null | undefined]> = [
      ["(555) 555-0199 ext 42", "US"],
      ["+1 (555) 555-0199 x123", "US"],
      ["555-0199", "US"],
      ["555-555-0199", null],
      ["555-555-0199", "GB"],
      ["1-555-555-0199", null],
      ["1-555-555-0199", "DE"],
      ["020 7946 0958", "GB"],
      ["+0123456789", "US"],
      ["+123456", "US"],
      ["+1234567890123456", "US"],
      ["N/A", "US"],
      ["---", "US"],
      ["not-a-phone", "CA"],
    ];
    for (const [raw, country] of cases) {
      assert.deepEqual(normalizeImportedPhone(raw, country), { phone: null, dropped: true }, `${raw} (${country})`);
    }
  });

  test("treats null, undefined, and blank strings as absent without marking dropped", () => {
    assert.deepEqual(normalizeImportedPhone(null, "US"), { phone: null, dropped: false });
    assert.deepEqual(normalizeImportedPhone(undefined, "US"), { phone: null, dropped: false });
    assert.deepEqual(normalizeImportedPhone("", "US"), { phone: null, dropped: false });
    assert.deepEqual(normalizeImportedPhone("   ", "US"), { phone: null, dropped: false });
  });

  test("addUniqueWarning deduplicates repeated warning messages", () => {
    const warnings: string[] = [];
    addUniqueWarning(warnings, "omitted invalid address phone number");
    addUniqueWarning(warnings, "omitted invalid address phone number");
    addUniqueWarning(warnings, "omitted invalid customer phone number");
    assert.deepEqual(warnings, [
      "omitted invalid address phone number",
      "omitted invalid customer phone number",
    ]);
  });
});
