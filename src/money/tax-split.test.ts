import assert from "node:assert/strict";
import { test } from "node:test";
import { taxSplitVerified } from "./tax-split.ts";

const ship = (netMinor: bigint, taxMinor: bigint | null) => ({ netMinor, taxMinor });

test("no tax: verified", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 0n, lines: [{ netMinor: 1000n, taxMinor: 0n }], shipping: ship(500n, 0n) }), true);
});
test("one rate on every line and on shipping: verified, rounding included", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 130n + 65n + 65n - 0n, lines: [{ netMinor: 1000n, taxMinor: 130n }, { netMinor: 500n, taxMinor: 65n }], shipping: ship(500n, 65n) }), true);
  // 13% of 201 is 26.13, of 333 is 43.29: rounded to 26 and 43.
  assert.equal(taxSplitVerified({ orderTaxMinor: 69n, lines: [{ netMinor: 201n, taxMinor: 26n }, { netMinor: 333n, taxMinor: 43n }], shipping: ship(0n, 0n) }), true);
});
test("two rates: not verified", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 100n + 50n, lines: [{ netMinor: 1000n, taxMinor: 100n }, { netMinor: 1000n, taxMinor: 50n }], shipping: ship(0n, 0n) }), false);
});
test("a line with no tax beside a taxed one: verified (an untaxed line refunds no tax)", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 130n, lines: [{ netMinor: 1000n, taxMinor: 130n }, { netMinor: 1000n, taxMinor: 0n }], shipping: ship(0n, 0n) }), true);
});
test("shipping at another rate: not verified; shipping untaxed while lines are taxed: verified", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 130n + 25n, lines: [{ netMinor: 1000n, taxMinor: 130n }], shipping: ship(500n, 25n) }), false);
  assert.equal(taxSplitVerified({ orderTaxMinor: 130n, lines: [{ netMinor: 1000n, taxMinor: 130n }], shipping: ship(500n, 0n) }), true);
});
test("tax that no line carries (an order with only the aggregate): not verified", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 130n, lines: [{ netMinor: 1000n, taxMinor: 0n }], shipping: ship(0n, null) }), false);
});
test("unknown shipping tax with every cent on the lines: verified when the lines agree", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 195n, lines: [{ netMinor: 1000n, taxMinor: 130n }, { netMinor: 500n, taxMinor: 65n }], shipping: ship(0n, null) }), true);
});
test("a line with no price is left out", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 130n, lines: [{ netMinor: 1000n, taxMinor: 130n }, { netMinor: 0n, taxMinor: 0n }], shipping: ship(0n, 0n) }), true);
});
