import { expect, test } from "vitest";
import { marketTaxLabel } from "../../src/lib/markets.ts";

test("tax settings summarize all markets only when their strategies are known", () => {
  const inclusive = { priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" } };
  const extra = { priceInclusions: { taxPricingStrategy: "ADD_TAXES_AT_CHECKOUT" } };
  expect(marketTaxLabel([inclusive, inclusive])).toBe("Prices include tax");
  expect(marketTaxLabel([extra])).toBe("Tax added at checkout");
  expect(marketTaxLabel([extra, inclusive])).toBe("Differs by market");
  expect(marketTaxLabel([])).toBe("—");
  expect(marketTaxLabel([extra, {}])).toBe("—");
  expect(marketTaxLabel([{ priceInclusions: { taxPricingStrategy: "UNKNOWN" } }])).toBe("—");
});
