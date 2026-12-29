import assert from "node:assert/strict";
import { test } from "node:test";
import { costsInCartOrder } from "../pricing/engine.ts";
import { priceCart, type PriceDiscount } from "./pricing.ts";

const lines = [
  { id: "a", quantity: 2, unitMinor: 1001n },
  { id: "b", quantity: 1, unitMinor: 499n },
  { id: "free", quantity: 1, unitMinor: 0n },
];
const percentage: PriceDiscount = {
  code: "SAVE10",
  value: { kind: "percentage", basisPoints: 1000 },
  minimumMinor: 0n,
};

test("cart and line totals reconcile to exact minor units, including rounded allocations", () => {
  const result = priceCart(lines, [percentage], "USD");
  assert.equal(result.subtotalMinor, 2501n);
  assert.equal(result.discountMinor, 250n);
  assert.equal(result.totalMinor, result.subtotalMinor - result.discountMinor);
  assert.equal(result.checkoutChargeMinor, result.subtotalMinor);
  assert.equal(result.lines.reduce((sum, line) => sum + line.totalMinor, 0n), result.totalMinor);
  assert.equal(result.lines.reduce((sum, line) => sum + (line.allocations.get("SAVE10") ?? 0n), 0n), 250n);
  assert.deepEqual(result.lines.map(line => line.totalMinor), [1802n, 449n, 0n]);
});

test("line costs follow their cart IDs through reordering and refuse incomplete or conflicting results", () => {
  const costs = priceCart(lines, [percentage], "USD").lines;
  assert.equal(costsInCartOrder(lines, costs), costs);
  const reversed = [...costs].reverse();
  assert.deepEqual(costsInCartOrder(lines, reversed), costs);
  assert.deepEqual(reversed, [...costs].reverse());
  assert.throws(() => costsInCartOrder(lines, costs.slice(1)), /number of cart lines/);
  assert.throws(() => costsInCartOrder(lines, [costs[0], costs[0], costs[2]]), /do not match/);
  const duplicate = [lines[0], lines[0], lines[2]];
  assert.throws(() => costsInCartOrder(duplicate, costs), /do not match/);
  assert.throws(() => priceCart(duplicate, [], "USD"), /do not match/);
});

test("stacked discounts cannot make any total negative", () => {
  const result = priceCart(lines, [percentage, {
    code: "BIG",
    value: { kind: "fixed_amount", amountMinor: 10_000n, currency: "USD" },
    minimumMinor: 0n,
  }], "USD");
  assert.equal(result.discountMinor, result.subtotalMinor);
  assert.equal(result.totalMinor, 0n);
  assert.ok(result.lines.every(line => line.totalMinor === 0n));
});

test("percentage discounts over 100% are rejected", () => {
  assert.throws(() => priceCart(lines, [{
    ...percentage, value: { kind: "percentage", basisPoints: 10_001 },
  }], "USD"), RangeError);
});

test("a code below its minimum subtotal is inapplicable", () => {
  const result = priceCart(lines, [{ ...percentage, minimumMinor: 2502n }], "USD");
  assert.deepEqual(result.discountCodes, [
    { code: "SAVE10", applicable: false, reason: "DISCOUNT_PURCHASE_NOT_IN_RANGE" },
  ]);
  assert.equal(result.totalMinor, result.subtotalMinor);
});

test("codes are assessed in order and case-insensitive repeats are applied once", () => {
  const result = priceCart(lines, [
    { code: "MISSING", unavailable: "DISCOUNT_NOT_FOUND" },
    percentage,
    { ...percentage, code: "save10" },
    { code: "CAD5", value: { kind: "fixed_amount", amountMinor: 500n, currency: "CAD" }, minimumMinor: 0n },
  ], "USD");
  assert.deepEqual(result.discountCodes.map(({ code, applicable }) => [code, applicable]), [
    ["MISSING", false], ["SAVE10", true], ["CAD5", false],
  ]);
  assert.equal(result.discountMinor, 250n);
});

test("a percentage discount that rounds to nothing is not applied, so no use of its code is counted", () => {
  const result = priceCart([{ id: "a", quantity: 1, unitMinor: 49n }], [{ ...percentage, value: { kind: "percentage", basisPoints: 100 } }], "USD");
  assert.equal(result.discountMinor, 0n);
  assert.deepEqual(result.discountCodes.map((d) => d.applicable), [false]);
});
