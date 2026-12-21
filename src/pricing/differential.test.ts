// Differential test: the Rust engine (through src/cart/pricing.ts) against the TypeScript pricing it replaced (legacy-reference.ts, the
// code at ece633c). Every case in src/cart/pricing.test.ts runs through both, then a few thousand seeded random carts do. Where
// the old code produced an answer, the new code must produce the same one; where it threw, the new code must throw the same error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { priceCart } from "../cart/pricing.ts";
import type { PriceDiscount, PriceLine } from "../cart/pricing.ts";
import { priceCart as legacyPriceCart } from "./legacy-reference.ts";

/** The part of an answer the old code produced. The new answer has more fields (sale prices, automatic discounts, shipping); those are not compared. */
function legacyView(result: ReturnType<typeof priceCart> | ReturnType<typeof legacyPriceCart>) {
  return {
    subtotalMinor: result.subtotalMinor,
    discountMinor: result.discountMinor,
    totalMinor: result.totalMinor,
    checkoutChargeMinor: result.checkoutChargeMinor,
    lines: result.lines.map((l) => ({ id: l.id, subtotalMinor: l.subtotalMinor, totalMinor: l.totalMinor, allocations: [...l.allocations] })),
    discountCodes: result.discountCodes.map((d) =>
      d.applicable
        ? { code: d.code, applicable: true, value: d.value, amountMinor: d.amountMinor }
        : { code: d.code, applicable: false, reason: d.reason }),
  };
}

function outcome(run: () => unknown) {
  try {
    return { ok: run() };
  } catch (error) {
    return { threw: (error as Error).constructor.name === "PricingError" ? "RangeError" : (error as Error).constructor.name, message: (error as Error).message };
  }
}

function same(lines: PriceLine[], discounts: PriceDiscount[], currency: string) {
  const old = outcome(() => legacyView(legacyPriceCart(lines, discounts as Parameters<typeof legacyPriceCart>[1], currency)));
  const now = outcome(() => legacyView(priceCart(lines, discounts, currency)));
  assert.deepEqual(now, old, JSON.stringify({ lines, discounts, currency }, (_, v) => (typeof v === "bigint" ? `${v}n` : v)));
}

const lines: PriceLine[] = [
  { id: "a", quantity: 2, unitMinor: 1001n },
  { id: "b", quantity: 1, unitMinor: 499n },
  { id: "free", quantity: 1, unitMinor: 0n },
];
const percentage: PriceDiscount = { code: "SAVE10", value: { kind: "percentage", basisPoints: 1000 }, minimumMinor: 0n };

test("every case in pricing.test.ts matches the TypeScript reference", () => {
  same(lines, [percentage], "USD");
  same(lines, [percentage, { code: "BIG", value: { kind: "fixed_amount", amountMinor: 10_000n, currency: "USD" }, minimumMinor: 0n }], "USD");
  same(lines, [{ ...percentage, value: { kind: "percentage", basisPoints: 10_001 } }], "USD");
  same(lines, [{ ...percentage, minimumMinor: 2502n }], "USD");
  same(lines, [
    { code: "MISSING", unavailable: "DISCOUNT_NOT_FOUND" },
    percentage,
    { ...percentage, code: "save10" },
    { code: "CAD5", value: { kind: "fixed_amount", amountMinor: 500n, currency: "CAD" }, minimumMinor: 0n },
  ], "USD");
  same([{ id: "a", quantity: 1, unitMinor: 49n }], [{ ...percentage, value: { kind: "percentage", basisPoints: 100 } }], "USD");
  same([{ id: "a", quantity: -1, unitMinor: 49n }], [], "USD");
  same(lines, [{ code: "OLD", unavailable: "DISCOUNT_CURRENTLY_INACTIVE" }, { code: "FULL", unavailable: "DISCOUNT_USAGE_LIMIT_REACHED" }], "USD");
});

test("a few thousand seeded random carts match the TypeScript reference", () => {
  let seed = 20261206;
  const next = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const percents = [1, 49, 100, 333, 999, 1000, 2500, 3333, 5000, 9999, 10_000];
  let refusals = 0;
  let applied = 0;
  for (let i = 0; i < 4000; i++) {
    const cart: PriceLine[] = Array.from({ length: next(7) }, (_, n) => ({ id: `l${n}`, quantity: next(12), unitMinor: BigInt(next(3) === 0 ? 0 : next(20_000)) }));
    const names = ["A", "b", "C", "d", "a", "B"];
    const discounts: PriceDiscount[] = Array.from({ length: next(5) }, () => {
      const code = names[next(names.length)];
      const kind = next(10);
      if (kind === 0) return { code, unavailable: (["DISCOUNT_NOT_FOUND", "DISCOUNT_CURRENTLY_INACTIVE", "DISCOUNT_USAGE_LIMIT_REACHED"] as const)[next(3)] };
      const minimumMinor = BigInt(next(2) ? 0 : next(30_000));
      if (kind < 6) return { code, minimumMinor, value: { kind: "percentage", basisPoints: next(40) === 0 ? 10_001 : percents[next(percents.length)] } };
      return { code, minimumMinor, value: { kind: "fixed_amount", amountMinor: BigInt(next(25_000)), currency: next(6) === 0 ? "CAD" : "USD" } };
    });
    const old = outcome(() => legacyView(legacyPriceCart(cart, discounts as Parameters<typeof legacyPriceCart>[1], "USD")));
    same(cart, discounts, "USD");
    if ("threw" in old) refusals++;
    else if ((old as { ok: { discountMinor: bigint } }).ok.discountMinor > 0n) applied++;
  }
  // The sweep is only worth something if it reaches both the discounts and the refusals.
  assert.ok(applied > 800, `only ${applied} random carts got a discount`);
  assert.ok(refusals > 20, `only ${refusals} random carts were refused`);
});
