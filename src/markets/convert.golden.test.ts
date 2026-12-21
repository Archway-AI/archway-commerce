// Golden test for the market conversions (MKC rule 3): 1e5 random prices in the five checkout currencies give the results of convert.ts as it
// was on m1/v1 55f168723b (copied below, unchanged), except for an explicit set of inputs that rule 2 (F3) changes on purpose.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";
import { forAll } from "../money/test-support.ts";
import type { Random } from "../money/test-support.ts";
import { convertMinor, exponentsOf, formatRate, marketUnitPrice, parseRate, roundPrice, ROUNDINGS, shopMoneyOf, shopShare, shopSharesInRun, toShopMinor } from "./convert.ts";
import type { Rounding } from "./convert.ts";

// ---- convert.ts at m1/v1 55f168723b, unchanged -------------------------------------------------------------------------------------------
const SCALE = 10_000_000_000n;
const BASIS = 10_000n;
const UNIT = 100n;
function divRound(n: bigint, d: bigint): bigint {
  const half = d / 2n;
  return n >= 0n ? (n + half) / d : -((-n + half) / d);
}
const legacy = {
  convertMinor(amount: bigint, rate: bigint, adjustmentBp = 0): bigint {
    return divRound(amount * rate * (BASIS + BigInt(adjustmentBp)), SCALE * BASIS);
  },
  toShopMinor(amount: bigint, rate: bigint): bigint {
    return divRound(amount * SCALE, rate);
  },
  roundPrice(minor: bigint, rounding: Rounding): bigint {
    if (minor <= 0n || rounding === "none") return minor;
    if (rounding === "whole_unit") return divRound(minor, UNIT) * UNIT;
    const ending = rounding === "ends_99" ? 99n : 95n;
    const steps = divRound(minor - ending, UNIT);
    return (steps < 0n ? 0n : steps) * UNIT + ending;
  },
  marketUnitPrice(shopMinor: bigint, rate: bigint, adjustmentBp: number, rounding: Rounding): bigint {
    return legacy.roundPrice(legacy.convertMinor(shopMinor, rate, adjustmentBp), rounding);
  },
  shopMoneyOf(parts: { subtotal: bigint; discount: bigint; shipping: bigint; tax: bigint }, rate: bigint) {
    const subtotal = legacy.toShopMinor(parts.subtotal, rate);
    const discount = (() => { const d = legacy.toShopMinor(parts.discount, rate); return d > subtotal ? subtotal : d; })();
    const shipping = legacy.toShopMinor(parts.shipping, rate);
    const tax = legacy.toShopMinor(parts.tax, rate);
    return { subtotal, discount, shipping, tax, total: subtotal - discount + shipping + tax };
  },
  shopShare(amount: bigint, total: bigint, shopTotal: bigint, exchangeRate: string): bigint {
    return total === 0n ? legacy.toShopMinor(amount, parseRate(exchangeRate)) : divRound(amount * shopTotal, total);
  },
  shopSharesInRun(amounts: readonly bigint[], total: bigint, shopTotal: bigint, exchangeRate: string): bigint[] {
    let sum = 0n;
    let taken = 0n;
    return amounts.map((a) => {
      sum += a;
      const upTo = legacy.shopShare(sum, total, shopTotal, exchangeRate);
      const share = upTo - taken;
      taken = upTo;
      return share;
    });
  },
};
// ------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The inputs rule 2 (F3) changes on purpose, with what they give now. Everything else gives what it gave before. For the five checkout
 * currencies (two decimals):
 * - roundPrice: a positive price below the first price point is no longer rounded. whole_unit 1..99 (was 0 for 1..49, 100 for 50..99),
 *   ends_99 1..98 (was 99), ends_95 1..94 (was 95) keep their price.
 * - convertMinor: a positive amount that rounded to 0 is 1 (for example 1 at 0.49 was 0).
 */
const FIRST_POINT: Record<Exclude<Rounding, "none">, bigint> = { whole_unit: 100n, ends_99: 99n, ends_95: 95n };
const expected = {
  roundPrice: (minor: bigint, rounding: Rounding): bigint =>
    rounding !== "none" && minor > 0n && minor < FIRST_POINT[rounding] ? minor : legacy.roundPrice(minor, rounding),
  convertMinor: (amount: bigint, rate: bigint, adjustmentBp: number): bigint => {
    const old = legacy.convertMinor(amount, rate, adjustmentBp);
    return amount > 0n && old === 0n ? 1n : old;
  },
};

const pairs = CHECKOUT_CURRENCIES.flatMap((shop) => CHECKOUT_CURRENCIES.filter((c) => c !== shop).map((market) => exponentsOf(shop, market)));

/** A rate as the database holds it (numeric(20,10)): 10^-10 to 10^4, its size spread evenly so small rates come up too. */
const randomRate = (r: Random) => r.big(1n, 10n ** BigInt(r.int(1, 14)));

describe("convert.ts golden test (MKC rule 3)", () => {
  test("the copy of the old code shows the fault: of prices 1..10000, 49 round to zero and 92 move by more than half a step", () => {
    let zero = 0;
    let far = 0;
    for (let x = 1n; x <= 10000n; x++) {
      for (const rounding of ["whole_unit", "ends_99", "ends_95"] as const) {
        const y = legacy.roundPrice(x, rounding);
        if (y === 0n) zero++;
        else if ((y > x ? y - x : x - y) * 2n > UNIT) far++;
      }
    }
    assert.deepEqual({ zero, far }, { zero: 49, far: 92 });
    assert.equal(legacy.convertMinor(1n, parseRate("0.49")), 0n);
  });

  test("every price from 0 to 10000 at every rounding gives the old result outside the listed changes, and the listed changes are 291 prices", () => {
    const changed: Record<string, bigint[]> = { whole_unit: [], ends_99: [], ends_95: [] };
    for (let x = 0n; x <= 10000n; x++) {
      for (const rounding of ROUNDINGS) {
        const now = roundPrice(x, rounding, 2);
        assert.equal(now, expected.roundPrice(x, rounding), `${x} ${rounding}`);
        if (now !== legacy.roundPrice(x, rounding)) changed[rounding].push(x);
      }
    }
    const span = (xs: bigint[]) => [xs.length, xs[0], xs.at(-1)];
    assert.deepEqual({ whole_unit: span(changed.whole_unit), ends_99: span(changed.ends_99), ends_95: span(changed.ends_95) },
      { whole_unit: [99, 1n, 99n], ends_99: [98, 1n, 98n], ends_95: [94, 1n, 94n] });
  });

  test("1e5 random prices, rates and adjustments in the five checkout currencies give the old results outside the listed changes", (t) => {
    const changed = { convertMinor: 0, marketUnitPrice: 0 };
    forAll((r) => {
      const ex = r.pick(pairs);
      const rate = randomRate(r);
      const adjustmentBp = r.chance(0.5) ? 0 : r.int(-9000, 100000);
      const rounding = r.pick(ROUNDINGS);
      const price = r.size(9);
      const converted = expected.convertMinor(price, rate, adjustmentBp);
      assert.equal(convertMinor(price, rate, adjustmentBp, ex), converted, `convertMinor(${price}, ${rate}, ${adjustmentBp})`);
      const unitPrice = marketUnitPrice(price, rate, adjustmentBp, rounding, ex);
      assert.equal(unitPrice, expected.roundPrice(converted, rounding), `marketUnitPrice(${price}, ${rate}, ${adjustmentBp}, ${rounding})`);
      if (converted !== legacy.convertMinor(price, rate, adjustmentBp)) changed.convertMinor++;
      if (unitPrice !== legacy.marketUnitPrice(price, rate, adjustmentBp, rounding)) changed.marketUnitPrice++;
      assert.equal(roundPrice(price, rounding, ex.to), expected.roundPrice(price, rounding));

      const back = { from: ex.to, to: ex.from };
      assert.equal(toShopMinor(price, rate, back), legacy.toShopMinor(price, rate));
      const parts = { subtotal: r.size(7), discount: r.size(7), shipping: r.size(5), tax: r.size(5) };
      assert.deepEqual(shopMoneyOf(parts, rate, back), legacy.shopMoneyOf(parts, rate));
      const total = r.chance(0.1) ? 0n : r.size(8);
      const shopTotal = r.size(8);
      const amounts = Array.from({ length: r.int(1, 4) }, () => r.size(6));
      const text = formatRate(randomRate(r));
      assert.equal(shopShare(price, total, shopTotal, text, back), legacy.shopShare(price, total, shopTotal, text));
      assert.deepEqual(shopSharesInRun(amounts, total, shopTotal, text, back), legacy.shopSharesInRun(amounts, total, shopTotal, text));
    }, 100_000);
    t.diagnostic(`results that differ from the old code, all in the listed set: ${JSON.stringify(changed)}`);
  });

  test("the one other change: a shop in a zero-decimal currency now converts by the exponents, where the old code read yen as cents", () => {
    // A JPY shop is a row that already exists (a shop's currency is limited to CHECKOUT_CURRENCIES now, but this one was made before), and
    // a CAD market on it could check out. The old code treated every amount as two-decimal minor units, so a 1000 yen price became CAD 0.09.
    const rate = parseRate("0.0091"); // CAD per JPY
    assert.equal(legacy.convertMinor(1000n, rate), 9n);
    assert.equal(convertMinor(1000n, rate, 0, exponentsOf("JPY", "CAD")), 910n, "1000 yen is CAD 9.10");
    assert.equal(legacy.toShopMinor(910n, rate), 100_000n);
    assert.equal(toShopMinor(910n, rate, exponentsOf("CAD", "JPY")), 1000n, "CAD 9.10 is 1000 yen");
    // Between two two-decimal currencies (every checkout pair) nothing moves: the random test above covers that.
    assert.deepEqual(exponentsOf("USD", "EUR"), { from: 2, to: 2 });
  });
});
