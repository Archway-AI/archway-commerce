import { expect, it } from "vitest";
import { formatShippingRate } from "../../src/lib/format.ts";

it("distinguishes zero carrier and zone rates from missing prices", () => {
  expect(formatShippingRate(0, "USD")).toBe("Free");
  expect(formatShippingRate("0", "USD")).toBe("Free");
  expect(formatShippingRate(300, "USD")).toBe("$3.00");
  for (const missing of [null, undefined, "", " ", "invalid"]) {
    expect(formatShippingRate(missing, "USD")).toBe("—");
  }
});
