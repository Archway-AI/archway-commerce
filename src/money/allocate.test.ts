import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { allocate } from "./allocate.ts";
import { CurrencyError } from "./currencies.ts";
import type { CurrencyCode } from "./currencies.ts";
import { money } from "./money.ts";
import { forAll } from "./test-support.ts";

const usd = (minor: bigint) => money(minor, "USD");
const sum = (xs: readonly bigint[]) => xs.reduce((s, x) => s + x, 0n);

describe("allocate", () => {
  test("splits by weight, the leftover units to the largest remainders, then the lower index", () => {
    assert.deepEqual(allocate(usd(201n), [1n, 1n]), [101n, 100n]);
    assert.deepEqual(allocate(usd(100n), [1n, 1n, 1n]), [34n, 33n, 33n]);
    assert.deepEqual(allocate(usd(10n), [1n, 3n]), [3n, 7n], "2.5 and 7.5: equal remainders, so the lower index takes the unit");
    assert.deepEqual(allocate(usd(10n), [3n, 1n, 0n]), [8n, 2n, 0n]);
    assert.deepEqual(allocate(usd(0n), [1n, 2n]), [0n, 0n]);
  });

  test("a part whose share passes its cap takes the cap, and the others share the rest", () => {
    assert.deepEqual(allocate(usd(100n), [1n, 1n], [10n, null]), [10n, 90n]);
    assert.deepEqual(allocate(usd(100n), [1n, 1n, 2n], [null, 5n, null]), [32n, 5n, 63n]);
    assert.deepEqual(allocate(usd(30n), [1n, 1n, 1n], [10n, 10n, 10n]), [10n, 10n, 10n]);
  });

  test("refuses what cannot add up: caps below the amount, no weight, negative amounts or weights, mismatched caps", () => {
    assert.throws(() => allocate(usd(100n), [1n, 1n], [10n, 20n]), RangeError);
    assert.throws(() => allocate(usd(10n), [1n, 0n], [5n, null]), RangeError, "a part of weight 0 takes nothing, so only 5 can be placed");
    assert.throws(() => allocate(usd(1n), [0n, 0n]), RangeError);
    assert.throws(() => allocate(usd(1n), []), RangeError);
    assert.throws(() => allocate(usd(-1n), [1n]), RangeError);
    assert.throws(() => allocate(usd(1n), [-1n, 2n]), RangeError);
    assert.throws(() => allocate(usd(1n), [1n, 2n], [null]), RangeError);
  });

  test("refuses a currency the table does not hold", () => {
    assert.throws(() => allocate({ minor: 10n, currency: "KWD" as CurrencyCode }, [1n]), CurrencyError);
  });

  test("properties: the parts add up, stay within their caps, give weight 0 nothing, and stay within a unit of the fair level", () => {
    forAll((r) => {
      const n = r.int(1, 8);
      const weights = Array.from({ length: n }, () => (r.chance(0.15) ? 0n : r.size(6)));
      const caps = Array.from({ length: n }, () => (r.chance(0.5) ? null : r.size(9)));
      const amount = r.size(10);
      let parts: bigint[];
      try {
        parts = allocate(usd(amount), weights, caps);
      } catch (error) {
        assert.ok(error instanceof RangeError);
        const weighted = weights.flatMap((w, i) => (w > 0n ? [i] : []));
        const room = weighted.some((i) => caps[i] === null) ? null : sum(weighted.map((i) => caps[i] as bigint));
        assert.ok(amount > 0n && (weighted.length === 0 || (room !== null && room < amount)), `refused a feasible split: ${amount} ${weights} ${caps}`);
        return;
      }
      assert.equal(sum(parts), amount);
      parts.forEach((p, i) => {
        assert.ok(p >= 0n && (caps[i] === null || p <= (caps[i] as bigint)), `part ${i} = ${p} within cap ${caps[i]}`);
        if (weights[i] === 0n) assert.equal(p, 0n);
      });
      // Water filling: a part below its cap is within a unit of the common level that every part's share reaches, so it could not take a
      // unit from another part without being further from fair: (p_i + 1) / w_i > (p_j - 1) / w_j.
      parts.forEach((pi, i) => {
        if (weights[i] === 0n || (caps[i] !== null && pi === caps[i])) return;
        parts.forEach((pj, j) => {
          if (weights[j] > 0n) assert.ok((pi + 1n) * weights[j] > (pj - 1n) * weights[i], `${i} and ${j}: ${parts} of ${amount} by ${weights}`);
        });
      });
    });
  });

  test("property: with no caps, each part is its share rounded down or up, and the units go to the largest remainders, then the lower index", () => {
    forAll((r) => {
      const weights = Array.from({ length: r.int(1, 8) }, () => r.size(6) + 1n);
      const amount = r.size(12);
      const total = sum(weights);
      const parts = allocate(usd(amount), weights);
      const floors = weights.map((w) => (amount * w) / total);
      const order = weights.map((w, i) => i).sort((a, b) => {
        const ra = (amount * weights[a]) % total, rb = (amount * weights[b]) % total;
        return ra === rb ? a - b : ra > rb ? -1 : 1;
      });
      const plusOne = new Set(order.slice(0, Number(amount - sum(floors))));
      assert.deepEqual(parts, floors.map((f, i) => f + (plusOne.has(i) ? 1n : 0n)));
    });
  });
});
