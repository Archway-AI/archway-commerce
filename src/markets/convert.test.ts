import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { convertMinor, formatRate, marketUnitPrice, parseRate, roundPrice, shopMoneyOf, shopShare, shopSharesInRun, toShopMinor } from "./convert.ts";

/** The five checkout currencies all have two decimals. */
const TWO = { from: 2, to: 2 };

describe("rates", () => {
  test("a rate is read and printed without a float", () => {
    assert.equal(parseRate("1.3612345678"), 13612345678n);
    assert.equal(formatRate(parseRate("0.7900000000")), "0.79");
    assert.equal(formatRate(parseRate("2")), "2");
    for (const bad of ["", "-1", "0", "0.00", "1,5", "1.12345678901", "abc"]) assert.throws(() => parseRate(bad), RangeError, bad);
  });
});

describe("convertMinor", () => {
  test("converts at the rate and rounds to the nearest minor unit, a tie up", () => {
    assert.equal(convertMinor(1000n, parseRate("1.36"), 0, TWO), 1360n);
    assert.equal(convertMinor(1999n, parseRate("0.79"), 0, TWO), 1579n); // 1579.21
    assert.equal(convertMinor(5n, parseRate("0.5"), 0, TWO), 3n); // 2.5 rounds up
    assert.equal(convertMinor(0n, parseRate("1.36"), 0, TWO), 0n);
  });
  test("a market adjustment in basis points is applied after the rate", () => {
    assert.equal(convertMinor(1000n, parseRate("1"), 500, TWO), 1050n);
    assert.equal(convertMinor(1000n, parseRate("1"), -1000, TWO), 900n);
  });
  test("does not lose precision on large amounts", () => {
    assert.equal(convertMinor(9_000_000_000_000n, parseRate("1.0000000001"), 0, TWO), 9_000_000_000_900n);
  });
});

describe("roundPrice", () => {
  test("ends_99 and ends_95 pick the nearest such price; a price below the first one is not rounded (F3)", () => {
    assert.equal(roundPrice(1240n, "ends_99", 2), 1199n);
    assert.equal(roundPrice(1260n, "ends_99", 2), 1299n);
    assert.equal(roundPrice(1250n, "ends_99", 2), 1299n);
    assert.equal(roundPrice(40n, "ends_99", 2), 40n);
    assert.equal(roundPrice(99n, "ends_99", 2), 99n);
    assert.equal(roundPrice(1240n, "ends_95", 2), 1195n);
  });
  test("whole_unit picks the nearest whole unit", () => {
    assert.equal(roundPrice(1240n, "whole_unit", 2), 1200n);
    assert.equal(roundPrice(1250n, "whole_unit", 2), 1300n);
  });
  test("none changes nothing and zero stays zero", () => {
    assert.equal(roundPrice(1234n, "none", 2), 1234n);
    for (const r of ["ends_99", "ends_95", "whole_unit"] as const) assert.equal(roundPrice(0n, r, 2), 0n);
  });
  test("marketUnitPrice converts, adjusts, then rounds", () => {
    assert.equal(marketUnitPrice(2500n, parseRate("1.36"), 0, "ends_99", TWO), 3399n);
    assert.equal(marketUnitPrice(2500n, parseRate("0.79"), 0, "ends_99", TWO), 1999n);
  });
});

describe("shop money", () => {
  test("toShopMinor reverses a conversion to the nearest minor unit", () => {
    assert.equal(toShopMinor(1360n, parseRate("1.36"), TWO), 1000n);
    assert.equal(toShopMinor(3399n, parseRate("1.36"), TWO), 2499n);
  });
  test("the shop-money total is the sum of its parts", () => {
    const rate = parseRate("1.3611");
    const m = shopMoneyOf({ subtotal: 3399n, discount: 340n, shipping: 1000n, tax: 0n }, rate, TWO);
    assert.equal(m.total, m.subtotal - m.discount + m.shipping + m.tax);
    assert.ok(m.discount <= m.subtotal);
  });
  test("a discount of the whole subtotal stays the whole subtotal", () => {
    const m = shopMoneyOf({ subtotal: 1001n, discount: 1001n, shipping: 0n, tax: 0n }, parseRate("1.7"), TWO);
    assert.equal(m.total, 0n);
  });
});

test("a zero-total order converts later amounts at the order's frozen rate", () => {
  assert.equal(shopShare(0n, 0n, 0n, "0.5", TWO), 0n);
  assert.equal(shopShare(125n, 0n, 0n, "0.5", TWO), 250n);
  assert.deepEqual(shopSharesInRun([100n, 25n], 0n, 0n, "0.5", TWO), [200n, 50n]);
});
