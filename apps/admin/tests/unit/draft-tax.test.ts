import { describe, expect, test } from "vitest";
import { taxLine } from "../../src/lib/draft-tax.ts";

const money = (minor: string) => `$${(Number(minor) / 100).toFixed(2)}`;
const totals = { subtotalMinor: "2000", discountMinor: "0", shippingMinor: "700", taxMinor: "351", totalMinor: "3051" };

describe("a draft order's tax line", () => {
  test("shows the calculated tax with no note", () => {
    expect(taxLine({ tax: { status: "calculated" }, totals }, money)).toEqual({ value: "$3.51", note: null });
  });
  test("says the tax is not calculated, and what to do, while it is pending", () => {
    const line = taxLine({ tax: { status: "pending" }, totals: { ...totals, taxMinor: "0" } }, money);
    expect(line.value).toBe("Not calculated");
    expect(line.note).toMatch(/shipping address/);
  });
  test("a pending quote with a valid address asks for a retry", () => {
    const line = taxLine({ tax: { status: "pending", pendingReason: "calculation_unavailable" }, totals }, money);
    expect(line.note).toMatch(/try again|retry/i);
    expect(line.note).not.toMatch(/needs a shipping address/i);
  });
  test("an exempt draft shows no tax and says why; a hand-entered one says so", () => {
    expect(taxLine({ tax: { status: "exempt" }, totals: { ...totals, taxMinor: "0" } }, money)).toEqual({ value: "$0.00", note: "This order is tax exempt." });
    expect(taxLine({ tax: { status: "manual" }, totals }, money).note).toBe("Tax entered by hand.");
  });
  test("an engine without the tax block still shows the tax it has", () => {
    expect(taxLine({ totals }, money)).toEqual({ value: "$3.51", note: null });
  });
});
