import { describe, expect, it } from "vitest";
import { formatMoney, fractionDigitsForCurrency, inputToMinor, minorToInput } from "../../src/lib/format.ts";
import { variantDetailToGridRow, variantGridRowToPayload } from "../../src/lib/variant-grid.ts";

describe("currency-aware money formatting and parsing", () => {
  it("formats zero-decimal currencies like JPY without dividing by 100", () => {
    expect(fractionDigitsForCurrency("JPY")).toBe(0);
    expect(fractionDigitsForCurrency("KRW")).toBe(0);
    expect(fractionDigitsForCurrency("USD")).toBe(2);
    expect(formatMoney(500, "JPY")).toBe("¥500");
    expect(formatMoney("1500", "JPY")).toBe("¥1,500");
    expect(formatMoney(1250, "USD")).toBe("$12.50");
  });

  it("round-trips variant cost and price in JPY without multiplying or dividing by 100", () => {
    expect(inputToMinor("500", "JPY")).toBe(500);
    expect(minorToInput("500", "JPY")).toBe("500");
    expect(inputToMinor("12.50", "USD")).toBe(1250);
    expect(minorToInput("1250", "USD")).toBe("12.50");

    // Simulate editing a JPY variant (price 1500, cost 500), saving to engine payload, then reloading from engine response.
    const loaded = variantDetailToGridRow(
      {
        id: "var-jpy-1",
        title: "Default Title",
        sku: "TEA-01",
        priceMinor: "1500",
        compareAtMinor: "2000",
        costMinor: "500",
        weightGrams: 250,
        inventoryPolicy: "deny",
        onHand: 10,
        version: 1,
      },
      "JPY",
    );
    expect(loaded.price).toBe("1500");
    expect(loaded.compareAt).toBe("2000");
    expect(loaded.cost).toBe("500");

    const edited = { ...loaded, price: "1800", cost: "650" };
    const payload = variantGridRowToPayload(edited, "JPY", false);
    expect(payload.priceMinor).toBe(1800);
    expect(payload.compareAtMinor).toBe(2000);
    expect(payload.costMinor).toBe(650);

    // Reload what the engine persisted
    const reloaded = variantDetailToGridRow(
      {
        id: "var-jpy-1",
        title: "Default Title",
        sku: "TEA-01",
        priceMinor: String(payload.priceMinor),
        compareAtMinor: String(payload.compareAtMinor),
        costMinor: String(payload.costMinor),
        weightGrams: 250,
        inventoryPolicy: "deny",
        onHand: 10,
        version: 2,
      },
      "JPY",
    );
    expect(reloaded.price).toBe("1800");
    expect(reloaded.cost).toBe("650");
  });
});
