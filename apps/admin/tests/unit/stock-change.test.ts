import { expect, it } from "vitest";
import { adjustedQuantity } from "../../src/lib/inv/stock-change.ts";

it("previews signed changes without allowing negative or unsafe quantities", () => {
  expect(adjustedQuantity(10, "-2")).toBe(8);
  expect(adjustedQuantity(10, "5")).toBe(15);
  expect(adjustedQuantity(10, "-10")).toBe(0);
  for (const value of ["", " ", "-11", "2.5", "9007199254740991"]) {
    expect(adjustedQuantity(10, value)).toBeNull();
  }
});
