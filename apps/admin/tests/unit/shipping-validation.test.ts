import { describe, expect, it } from "vitest";
import {
  parseCountryCodes,
  validateRateInput,
  validateZoneInput,
} from "../../src/app/(admin)/settings/shipping/shipping-validation.ts";

describe("shipping zone and rate validation (Item 14)", () => {
  it("normalizes, deduplicates, and validates zone country codes and cross-zone conflicts", () => {
    expect(parseCountryCodes("us, ca, US")).toEqual(["US", "CA"]);

    const existing = [
      { id: "z1", name: "North America", countries: ["US", "CA"], regions: [], active: true },
      { id: "z2", name: "Inactive Europe", countries: ["DE"], regions: [], active: false },
    ];

    expect(validateZoneInput({ name: "", rawCountries: "GB", active: true, existingZones: existing })).toEqual({
      ok: false,
      error: "Enter a zone name.",
    });

    expect(validateZoneInput({ name: "Bad Code", rawCountries: "USA", active: true, existingZones: existing })).toEqual({
      ok: false,
      error: 'Invalid country code "USA". Use two-letter ISO codes such as US, CA, or * for rest of world.',
    });

    // Conflicting country with another active zone is caught
    const conflict = validateZoneInput({ name: "US Express", rawCountries: "US, MX", active: true, existingZones: existing });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error).toContain("US");
    if (!conflict.ok) expect(conflict.error).toContain("North America");

    // Editing the same zone with its own country is allowed
    expect(
      validateZoneInput({ name: "North America", rawCountries: "US, CA, MX", active: true, existingZones: existing, editingZoneId: "z1" }),
    ).toEqual({ ok: true, name: "North America", countries: ["US", "CA", "MX"] });

    // Inactive existing zone does not block an active new zone
    expect(
      validateZoneInput({ name: "Europe", rawCountries: "DE, FR", active: true, existingZones: existing }),
    ).toEqual({ ok: true, name: "Europe", countries: ["DE", "FR"] });
  });

  describe("zone overlap, as the pricing engine resolves it (region beats country beats '*')", () => {
    const us = { id: "us", name: "United States", countries: ["US"], regions: [] as string[], active: true };
    const cal = { id: "cal", name: "California", countries: ["US"], regions: ["US-CA"], active: true };
    const eu = { id: "eu", name: "Europe", countries: ["DE", "FR"], regions: [] as string[], active: true };
    const base = { active: true as const };

    it("lets a rename-only edit of a region-split zone save", () => {
      expect(
        validateZoneInput({ ...base, name: "Calif.", rawCountries: "US", existingZones: [us, cal], editingZoneId: "cal" }),
      ).toEqual({ ok: true, name: "Calif.", countries: ["US"] });
    });

    it("lets an edit keep an unchanged country that another active zone also covers", () => {
      const a = { id: "a", name: "A", countries: ["US", "CA"], regions: [] as string[], active: true };
      const b = { id: "b", name: "B", countries: ["CA"], regions: [] as string[], active: true };
      expect(
        validateZoneInput({ ...base, name: "A renamed", rawCountries: "US, CA", existingZones: [a, b], editingZoneId: "a" }),
      ).toEqual({ ok: true, name: "A renamed", countries: ["US", "CA"] });
    });

    it("refuses an edit that adds a country another active, region-free zone covers", () => {
      const r = validateZoneInput({ ...base, name: "Europe", rawCountries: "DE, FR, US", existingZones: [us, eu], editingZoneId: "eu" });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toContain("Country US is already covered by another active shipping zone (United States)");
      }
    });

    it("refuses an edit that reactivates a zone into an overlap with an active, region-free zone", () => {
      const off = { id: "off", name: "Off", countries: ["US"], regions: [] as string[], active: false };
      const r = validateZoneInput({ ...base, name: "Off", rawCountries: "US", existingZones: [us, off], editingZoneId: "off" });
      expect(r.ok).toBe(false);
    });

    it("refuses a new active region-free zone with a country another active region-free zone covers", () => {
      const r = validateZoneInput({ ...base, name: "US again", rawCountries: "US", existingZones: [us, eu] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("Country US is already covered by another active shipping zone (United States)");
    });

    it("allows a country-only zone and a region zone to share a country, in either direction", () => {
      // A new country-only zone over an existing region zone.
      expect(validateZoneInput({ ...base, name: "United States", rawCountries: "US", existingZones: [cal] })).toEqual({
        ok: true,
        name: "United States",
        countries: ["US"],
      });
      // An edit that adds a country an existing region zone covers.
      const ca = { id: "ca", name: "Canada", countries: ["CA"], regions: [] as string[], active: true };
      expect(validateZoneInput({ ...base, name: "Canada", rawCountries: "CA, US", existingZones: [ca, cal], editingZoneId: "ca" })).toEqual({
        ok: true,
        name: "Canada",
        countries: ["CA", "US"],
      });
      // The zone being edited is the region zone, and it adds a country another country-only zone covers.
      const calEdit = { ...cal, countries: ["CA"] };
      expect(
        validateZoneInput({ ...base, name: "California", rawCountries: "CA, US", existingZones: [us, calEdit], editingZoneId: "cal" }),
      ).toEqual({ ok: true, name: "California", countries: ["CA", "US"] });
    });
  });

  it("rejects inverted weight and order-price ranges on shipping rates", () => {
    const badWeight = validateRateInput({
      name: "Heavy",
      kind: "weight",
      pickup: false,
      amountMinor: 1200,
      freeOverMinor: null,
      minWeightGrams: 5000,
      maxWeightGrams: 1000,
      minSubtotalMinor: null,
      maxSubtotalMinor: null,
    });
    expect(badWeight).toEqual({ ok: false, error: "Minimum weight cannot exceed maximum weight." });

    const badPrice = validateRateInput({
      name: "Mid tier",
      kind: "price",
      pickup: false,
      amountMinor: 500,
      freeOverMinor: null,
      minWeightGrams: null,
      maxWeightGrams: null,
      minSubtotalMinor: 10000,
      maxSubtotalMinor: 5000,
    });
    expect(badPrice).toEqual({ ok: false, error: "Minimum order price cannot exceed maximum order price." });

    const goodPrice = validateRateInput({
      name: "Mid tier",
      kind: "price",
      pickup: false,
      amountMinor: 500,
      freeOverMinor: 15000,
      minWeightGrams: null,
      maxWeightGrams: null,
      minSubtotalMinor: 5000,
      maxSubtotalMinor: 10000,
    });
    expect(goodPrice).toEqual({ ok: true });
  });
});
