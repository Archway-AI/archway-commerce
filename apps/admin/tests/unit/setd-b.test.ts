import { describe, expect, it } from "vitest";
import { countriesLine, rateCondition, ratePrice } from "../../src/app/(admin)/settings/shipping/shipping-text.ts";
import { locationsSummary } from "../../src/app/(admin)/settings/shipping/shipping-data.ts";
import { filterSource } from "../../src/app/(admin)/settings/settings-actions.tsx";
import { addressLine } from "../../src/app/(admin)/settings/locations/location-values.ts";
import type { ShippingRateView } from "../../src/lib/engine-types.ts";

const rate = (over: Partial<ShippingRateView>): ShippingRateView => ({
  id: "r", version: 1, zoneId: "z", name: "Standard", kind: "flat", amountMinor: "500", minWeightGrams: null, maxWeightGrams: null,
  minSubtotalMinor: null, maxSubtotalMinor: null, freeOverMinor: null, position: 0, active: true, ...over,
});

describe("shipping words", () => {
  it("names the first two countries and counts the rest", () => {
    const names = { US: "United States", CA: "Canada", MX: "Mexico" };
    expect(countriesLine(["US"], names)).toBe("United States");
    expect(countriesLine(["US", "CA", "MX"], names)).toBe("United States, Canada +1 more");
    expect(countriesLine(["*"], names)).toBe("Rest of world");
  });

  it("says each rate's condition in words", () => {
    expect(rateCondition(rate({}), "USD")).toBe("Flat rate");
    expect(rateCondition(rate({ kind: "weight", minWeightGrams: 0, maxWeightGrams: 500 }), "USD")).toBe("Item weight: 0 g to 500 g");
    expect(rateCondition(rate({ kind: "weight", minWeightGrams: 500 }), "USD")).toBe("Item weight: 500 g and over");
    expect(rateCondition(rate({ kind: "price", maxSubtotalMinor: "5000" }), "USD")).toBe("Order price: Up to $50.00");
    expect(rateCondition(rate({ freeOverMinor: "10000" }), "USD")).toBe("Flat rate. Free over $100.00");
    expect(rateCondition(rate({ kind: "pickup", zoneId: null }), "USD")).toBe("Pickup in store");
  });

  it("shows a zero price as Free", () => {
    expect(ratePrice(rate({ amountMinor: "0" }), "USD")).toBe("Free");
    expect(ratePrice(rate({ amountMinor: "999" }), "USD")).toBe("$9.99");
  });

  it("counts the locations that fulfill online orders out of the active ones", () => {
    const loc = (active: boolean, fulfillsOnlineOrders: boolean) => ({ id: "x", name: "x", active, fulfillsOnlineOrders, address: {} });
    expect(locationsSummary([loc(true, true), loc(true, false), loc(false, true)])).toBe("1 of 2 locations");
    expect(locationsSummary([loc(true, true)])).toBe("1 of 1 location");
    expect(locationsSummary(null)).toBe("Locations unavailable");
  });
});

describe("storefront filters and locations", () => {
  it("describes a filter without showing its key", () => {
    expect(filterSource("availability")).toBe("Whether products are in stock");
    expect(filterSource("option:Color")).toBe("Product option: Color");
    expect(filterSource("variant_metafield:custom.size")).toBe("Variant metafield");
    expect(filterSource("metafield:custom.size")).toBe("Product metafield");
  });

  it("writes an address on one line and leaves the contact phone out", () => {
    expect(addressLine({ address1: "1 Main", city: "Ottawa", provinceCode: "ON", zip: "K1A", countryCode: "CA" }, "Canada")).toBe("1 Main, Ottawa ON K1A, Canada");
    expect(addressLine({ city: "Ottawa", countryCode: "CA" })).toBe("Ottawa, CA");
  });
});
