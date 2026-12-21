// Property tests for the market conversions (MKC rules 2, 4 and 5), over currencies of 0, 2 and 3 decimals.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { forAll } from "../money/test-support.ts";
import type { Random } from "../money/test-support.ts";
import { convertMinor, formatRate, marketUnitPrice, parseRate, roundPrice, shopMoneyOf, shopShare, shopSharesInRun } from "./convert.ts";
import type { Rounding } from "./convert.ts";

const EXPONENTS = [0, 2, 3] as const;
const unitOf = (exponent: number) => 10n ** BigInt(exponent);
/** The lowest price point of a rounding: one whole unit, or the .99 / .95 of the first unit. */
const firstPoint = (rounding: Exclude<Rounding, "none">, exponent: number) =>
  rounding === "whole_unit" ? unitOf(exponent) : (unitOf(exponent) * (rounding === "ends_99" ? 99n : 95n)) / 100n;
/** The roundings a currency of `exponent` decimals has: .99 and .95 need at least two decimals. */
const roundingsAt = (exponent: number): Exclude<Rounding, "none">[] => (exponent >= 2 ? ["whole_unit", "ends_99", "ends_95"] : ["whole_unit"]);
/** A rate as the database holds it (numeric(20,10)): 10^-10 to 10^4, its size spread evenly so small rates come up too. */
const randomRate = (r: Random) => r.big(1n, 10n ** BigInt(r.int(1, 14)));
const abs = (x: bigint) => (x < 0n ? -x : x);

describe("roundPrice (MKC rule 2)", () => {
  test("zero stays zero, a positive price stays positive, and a price below the first price point is not rounded", () => {
    forAll((r) => {
      const exponent = r.pick(EXPONENTS);
      const rounding = r.pick(roundingsAt(exponent));
      assert.equal(roundPrice(0n, rounding, exponent), 0n);
      const price = r.size(exponent + 3) + 1n;
      const rounded = roundPrice(price, rounding, exponent);
      assert.ok(rounded > 0n, `${price} ${rounding} at ${exponent} gave ${rounded}`);
      if (price < firstPoint(rounding, exponent)) assert.equal(rounded, price, `${price} ${rounding} at ${exponent} is below the first price point`);
    });
  });

  test("from the first price point on, a price goes to the nearest price point and moves by at most half a step", () => {
    forAll((r) => {
      const exponent = r.pick(EXPONENTS);
      const rounding = r.pick(roundingsAt(exponent));
      const unit = unitOf(exponent);
      const price = firstPoint(rounding, exponent) + r.size(exponent + 4);
      const rounded = roundPrice(price, rounding, exponent);
      assert.ok(abs(rounded - price) * 2n <= unit, `${price} ${rounding} at ${exponent} moved to ${rounded}`);
      assert.equal(rounded % unit, firstPoint(rounding, exponent) % unit, `${rounded} is a price point`);
    });
  });

  test("is non-decreasing", () => {
    forAll((r) => {
      const exponent = r.pick(EXPONENTS);
      const rounding = r.pick(roundingsAt(exponent));
      const a = r.size(exponent + 3);
      const b = a + r.size(exponent + 1);
      assert.ok(roundPrice(a, rounding, exponent) <= roundPrice(b, rounding, exponent), `${a} <= ${b} ${rounding} at ${exponent}`);
    });
  });

  test(".99 and .95 price points are refused for a currency with no decimals", () => {
    assert.throws(() => roundPrice(500n, "ends_99", 0), RangeError);
    assert.throws(() => roundPrice(500n, "ends_95", 0), RangeError);
    assert.equal(roundPrice(500n, "whole_unit", 0), 500n);
  });
});

describe("convertMinor (MKC rule 2)", () => {
  test("a positive amount never converts to 0, zero stays zero, and otherwise the result is the nearest minor unit", () => {
    forAll((r) => {
      const ex = { from: r.pick(EXPONENTS), to: r.pick(EXPONENTS) };
      const rate = randomRate(r);
      const adjustmentBp = r.chance(0.5) ? 0 : r.int(-9000, 100000);
      const amount = r.size(10);
      const got = convertMinor(amount, rate, adjustmentBp, ex);
      if (amount === 0n) return assert.equal(got, 0n);
      assert.ok(got >= 1n, `${amount} at ${formatRate(rate)} ${adjustmentBp} ${JSON.stringify(ex)} gave ${got}`);
      // exact = amount * rate * (1 + adj) * 10^to / 10^from, as n / d
      const n = amount * rate * (10_000n + BigInt(adjustmentBp)) * unitOf(ex.to);
      const d = 10_000_000_000n * 10_000n * unitOf(ex.from);
      if (n * 2n >= d) assert.ok(abs(got * d - n) * 2n <= d, `${got} is the nearest unit to ${n}/${d}`);
      else assert.equal(got, 1n, "under half a unit rounds up to the smallest unit");
    });
  });

  test("is non-decreasing in the amount", () => {
    forAll((r) => {
      const ex = { from: r.pick(EXPONENTS), to: r.pick(EXPONENTS) };
      const rate = randomRate(r);
      const a = r.size(9);
      const b = a + r.size(3);
      assert.ok(convertMinor(a, rate, 0, ex) <= convertMinor(b, rate, 0, ex));
    });
  });

  test("refuses an adjustment of -100% or below, which would price a positive amount at nothing", () => {
    assert.throws(() => convertMinor(100n, parseRate("1"), -10000, { from: 2, to: 2 }), RangeError);
  });

  test("a positive shop price gives a positive market price, whatever the rounding", () => {
    forAll((r) => {
      const ex = { from: r.pick(EXPONENTS), to: r.pick(EXPONENTS) };
      const rounding = r.pick<Rounding>(["none", ...roundingsAt(ex.to)]);
      const price = r.size(6) + 1n;
      assert.ok(marketUnitPrice(price, randomRate(r), r.int(-9000, 100000), rounding, ex) > 0n);
    });
  });
});

describe("shop money (MKC rules 4 and 5)", () => {
  test("rule 4: the shop-money parts add up to the shop-money total, and the discount never passes the subtotal", () => {
    forAll((r) => {
      const ex = { from: r.pick(EXPONENTS), to: r.pick(EXPONENTS) };
      const subtotal = r.size(9);
      const parts = { subtotal, discount: r.chance(0.3) ? subtotal : r.big(0n, subtotal), shipping: r.size(6), tax: r.size(6) };
      const m = shopMoneyOf(parts, randomRate(r), ex);
      assert.equal(m.total, m.subtotal - m.discount + m.shipping + m.tax);
      assert.ok(m.discount <= m.subtotal && m.discount >= 0n);
    });
  });

  test("rule 5: any series of partial refunds takes shop-money shares that add up, and refunding all of it takes the shop total exactly", () => {
    forAll((r) => {
      const ex = { from: r.pick(EXPONENTS), to: r.pick(EXPONENTS) };
      const total = r.chance(0.1) ? 0n : r.size(8) + 1n;
      const shopTotal = total === 0n ? 0n : r.size(8);
      const rate = formatRate(randomRate(r));
      const refunds: bigint[] = [];
      let left = total;
      while (left > 0n && refunds.length < 6) { const a = r.chance(0.3) ? left : r.big(0n, left); refunds.push(a); left -= a; }
      if (left > 0n) refunds.push(left);
      if (total === 0n) refunds.push(r.size(4));
      const shares = shopSharesInRun(refunds, total, shopTotal, rate, ex);
      const refunded = refunds.reduce((s, a) => s + a, 0n);
      assert.equal(shares.reduce((s, a) => s + a, 0n), shopShare(refunded, total, shopTotal, rate, ex));
      if (total > 0n) assert.equal(shares.reduce((s, a) => s + a, 0n), shopTotal, "the whole order refunded takes the whole shop total");
    });
  });
});
