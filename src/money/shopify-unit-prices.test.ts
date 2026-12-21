import assert from "node:assert/strict";
import { test } from "node:test";
import { money } from "./money.ts";
import { allocateLinePrices, shopOrderLines } from "./shopify.ts";

test("SAVE10 market order with Book1, Book2 and Book4 minimizes exact CAD unit skew", () => {
  const products = [
    { id: "Book1", quantity: 1, unitPriceMinor: 724n, discountMinor: 72n },
    { id: "Book2", quantity: 2, unitPriceMinor: 1539n, discountMinor: 308n },
    { id: "Book4", quantity: 10, unitPriceMinor: 1096n, discountMinor: 1096n },
  ].map((line) => ({ ...line, taxMinor: 0n, addedByEditId: null, addedByReturnId: null }));
  const order = {
    currency: "USD", shopCurrency: "CAD", exchangeRate: "0.73", totalMinor: 13286n, shopTotalMinor: 18200n,
    shopSubtotalMinor: 20222n, shopDiscountMinor: 2022n, shopTaxMinor: 0n, taxMinor: 0n,
  };
  const prices = [...shopOrderLines(order, products).values()];
  assert.deepEqual(prices.map(({ unit }) => unit), [992n, 2110n, 1501n]);
  assert.deepEqual(prices.map(({ total }) => total), [992n, 4220n, 15010n]);
});

test("Exact unit sets with the same worst skew prefer the earlier line's lower skew", () => {
  const lines = [1, 2, 10].map((quantity) => ({ quantity, unitPriceMinor: 1n }));
  const gross = money(17n, "CAD");
  const units = (order: typeof lines) => allocateLinePrices(gross, order).map(({ unit }) => unit);
  assert.deepEqual(units(lines), [1n, 3n, 1n]);
  assert.deepEqual(units([lines[1], lines[0], lines[2]]), [2n, 3n, 1n]);
});

test("A gross with no exact unit set keeps the nearest unit sum and the exact line totals", () => {
  const lines = [2, 4].map((quantity) => ({ quantity, unitPriceMinor: 1n }));
  assert.deepEqual(allocateLinePrices(money(17n, "CAD"), lines), [
    { unit: 2n, total: 5n }, { unit: 3n, total: 12n },
  ]);
});

test("A gross outside the skew search bound keeps the nearest unit sum", () => {
  const lines = [1, 100].map((quantity) => ({ quantity, unitPriceMinor: 1n }));
  assert.deepEqual(allocateLinePrices(money(151n, "CAD"), lines), [
    { unit: 51n, total: 51n }, { unit: 1n, total: 100n },
  ]);
});

test("Small market orders attain the minimum worst skew when an exact sum is within ten minor units", (t) => {
  const quantities = [[1, 2, 10], [2, 4, 10], [2, 3, 7], [3, 5, 9], [1, 10, 10]];
  const rates = [68n, 73n, 91n];
  let exactCases = 0;
  for (const [a, b, c] of quantities) for (const rate of rates) for (let seed = 0n; seed < 6n; seed++) {
    const lines = [
      { quantity: a, unitPriceMinor: 51n + seed * 73n },
      { quantity: b, unitPriceMinor: 189n - seed * 19n },
      { quantity: c, unitPriceMinor: 93n + seed * 39n },
    ];
    const weight = lines.reduce((total, { quantity, unitPriceMinor }) => total + BigInt(quantity) * unitPriceMinor, 0n);
    const gross = (weight * 100n + rate / 2n) / rate;
    const ideals = lines.map(({ unitPriceMinor }) => gross * unitPriceMinor);
    const error = (unit: bigint, i: number) => {
      const difference = unit * weight - ideals[i];
      return difference < 0n ? -difference : difference;
    };
    let best: bigint | undefined;
    for (let first = 0n; first <= gross / BigInt(a); first++) {
      if (error(first, 0) > 10n * weight) continue;
      for (let second = 0n; second <= (gross - first * BigInt(a)) / BigInt(b); second++) {
        if (error(second, 1) > 10n * weight) continue;
        const left = gross - first * BigInt(a) - second * BigInt(b);
        if (left % BigInt(c) !== 0n) continue;
        const worst = [error(first, 0), error(second, 1), error(left / BigInt(c), 2)].reduce((x, y) => x > y ? x : y);
        if (best === undefined || worst < best) best = worst;
      }
    }
    if (best === undefined || best > 10n * weight) continue;
    exactCases++;
    const prices = allocateLinePrices(money(gross, "CAD"), lines);
    const unitGross = prices.reduce((total, { unit }, i) => total + unit * BigInt(lines[i].quantity), 0n);
    const skew = prices.map(({ unit }, i) => error(unit, i)).reduce((x, y) => x > y ? x : y);
    const label = `quantities ${a},${b},${c}, rate ${rate}, seed ${seed}`;
    assert.equal(unitGross, gross, label);
    assert.equal(skew, best, label);
  }
  assert.ok(exactCases > 75);
  t.diagnostic(`${exactCases} of 90 orders had an exact unit set within ten minor units`);
});
