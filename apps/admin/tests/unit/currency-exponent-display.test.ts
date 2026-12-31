// Money amounts are minor units of the shop's or the document's currency: every screen that shows or parses one reads that currency's exponent.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { formatMoneyAxis, inputToMinor, minorToInput } from "../../src/lib/format.ts";
import { toMinor } from "../../src/lib/inv/po-types.ts";
import { moneyFormatPreview } from "../../src/lib/settings-form.ts";
import type { ReturnPolicyView } from "../../src/lib/engine-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));
const { ReturnPolicyForm } = await import("../../src/app/(admin)/settings/return-policy-form.tsx");

const policy = (feeMinor: string): ReturnPolicyView => ({
  returnWindowDays: 30, finalSaleTags: [], restockingFeePercent: 0, freeReturnShipping: false,
  returnShippingFeeMinor: feeMinor, effectiveReturnShippingFeeMinor: feeMinor, allowExchanges: true, updatedAt: null, version: 1,
});
const feeInput = (currency: string, feeMinor: string) =>
  /<input id="ret-ship-fee"[^>]*value="([^"]*)"/.exec(renderToString(createElement(ReturnPolicyForm, { initialPolicy: policy(feeMinor), currency })))?.[1];

describe("return policy shipping fee", () => {
  it("shows the stored fee in the shop currency's major unit", () => {
    expect(feeInput("USD", "1234")).toBe("12.34");
    expect(feeInput("JPY", "1234")).toBe("1234");
    expect(feeInput("KRW", "500")).toBe("500");
  });
});

describe("typed amounts round-trip through minor units", () => {
  it.each([
    ["USD", "12.34", 1234],
    ["EUR", "0.10", 10],
    ["JPY", "1234", 1234],
    ["XOF", "500", 500],
    // KWD is not in the engine's currency table, so src/money/currencies.ts storedExponent reads it at two decimals; the admin reads it the same way.
    ["KWD", "12.34", 1234],
  ])("%s %s -> %d -> %s", (currency, typed, minor) => {
    expect(inputToMinor(typed, currency)).toBe(minor);
    expect(minorToInput(minor, currency)).toBe(typed);
  });
});

describe("currency format preview", () => {
  it("fills the amount in the shop currency's major unit", () => {
    expect(moneyFormatPreview("${{amount}}", 1000, "USD")).toBe("$10.00");
    expect(moneyFormatPreview("¥{{amount}}", 1000, "JPY")).toBe("¥1,000");
    expect(moneyFormatPreview("{{amount_no_decimals}} ¥", 1000, "JPY")).toBe("1000 ¥");
    expect(moneyFormatPreview("{{amount_with_comma_separator}} ₩", 123456, "KRW")).toBe("123.456 ₩");
  });
});

describe("analytics money axis", () => {
  it("abbreviates thousands of the currency's major unit", () => {
    expect(formatMoneyAxis(500_000, "USD")).toBe("5.0k");
    expect(formatMoneyAxis(5_000, "USD")).toBe("$50.00");
    expect(formatMoneyAxis(500_000, "JPY")).toBe("500.0k");
    expect(formatMoneyAxis(500, "JPY")).toBe("¥500");
    expect(formatMoneyAxis(5_000, "JPY")).toBe("5.0k");
  });
});

describe("purchase order money", () => {
  it("reads every zero-decimal currency at its own scale", () => {
    expect(toMinor("1500", "XOF")).toBe(1500);
    expect(minorToInput(1500, "ISK")).toBe("1500");
    expect(toMinor("12.34", "USD")).toBe(1234);
    expect(minorToInput(1234, "USD")).toBe("12.34");
  });
});

describe("market fixed-price dialog currency exponent", () => {
  it("formats zero-decimal and two-decimal fixed prices via minorToInput without hardcoding / 100", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const src = readFileSync(
      path.resolve(import.meta.dirname, "../../src/app/(admin)/markets/market-catalog-dialog.tsx"),
      "utf8",
    );
    expect(src).toContain("minorToInput(");
    expect(src).not.toContain("/ 100");
    expect(minorToInput("1500", "JPY")).toBe("1500");
    expect(minorToInput("1500", "USD")).toBe("15.00");
  });
});

describe("order edit shipping fee currency exponent", () => {
  it("formats staged shipping fee prices via minorToInput without hardcoding / 100", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const src = readFileSync(
      path.resolve(import.meta.dirname, "../../src/app/(admin)/orders/[id]/edit/edit-order.tsx"),
      "utf8",
    );
    expect(src).toContain("minorToInput(s.priceMinor, currency)");
    expect(src).not.toContain("/ 100");
    expect(minorToInput("850", "JPY")).toBe("850");
    expect(minorToInput("850", "KRW")).toBe("850");
    expect(minorToInput("850", "USD")).toBe("8.50");
  });
});
