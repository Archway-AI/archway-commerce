import { describe, expect, it } from "vitest";
import { formatApprovalAmount, formatRefundAmount, supportedCurrencyCode } from "../../src/lib/format.ts";

describe("Stored refund display", () => {
  it.each([
    [1, "USD", "$0.01"],
    [100, "USD", "$1.00"],
    [Number.MAX_SAFE_INTEGER, "USD", "$90,071,992,547,409.91"],
    ["9007199254740990", "USD", "$90,071,992,547,409.90"],
    ["9007199254740987", "USD", "$90,071,992,547,409.87"],
    [Number.MAX_SAFE_INTEGER, "JPY", "¥9,007,199,254,740,991"],
    ["9007199254740992", "USD", null],
    ["3200", "USD", "$32.00"],
    [1200, "JPY", "¥1,200"],
    [1200, undefined, "1,200 minor units (currency not recorded)"],
    [1200, "12", "1,200 minor units (currency scale unavailable)"],
    [1200, "XYZ", "1,200 minor units (currency scale unavailable)"],
    [1.5, "USD", null],
    ["12x", "USD", null],
    [Number.MAX_SAFE_INTEGER + 1, "USD", null],
  ] as const)("shows %s in %s without rounding or guessing", (amountMinor, currency, expected) => {
    expect(formatApprovalAmount({ action: "cm.payment.refund", params: { amountMinor, currency } })).toBe(expected);
  });

  it("distinguishes zero shipping, invalid totals and an unknown scale", () => {
    expect(formatRefundAmount(0, "USD", "shipping")).toBe("$0.00");
    expect(formatRefundAmount(0, "USD")).toBeNull();
    expect(formatRefundAmount(-1, "USD")).toBeNull();
    expect(formatRefundAmount(1, null)).toBe("1 minor unit (currency not recorded)");
    expect(formatRefundAmount(500, "KWD")).toBe("500 minor units (currency scale unavailable)");
  });

  it("keeps the supported market currency helper available", () => {
    expect(supportedCurrencyCode("usd")).toBe("USD");
    expect(supportedCurrencyCode("JPY")).toBe("JPY");
    for (const code of ["KWD", "XYZ", null, " US", ""]) expect(supportedCurrencyCode(code)).toBeNull();
  });
});
