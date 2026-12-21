// TAX-02 money helpers (docs/payments-wave3-routing-tax-inclusive-adr.md sections 2.1, 2.2 and P8B step 3): included-tax extraction, the two-row
// split of a non-divisible net unit, the spreads over split rows and the Stored-Net Rebuild Rule, on seeded random lines and on known figures.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { allocate, allocateByWeight } from "./allocate.ts";
import { money } from "./money.ts";
import {
  allocateIncludedTax, extractIncludedTax, rebuildForInclusiveQuote, rebuildForNetCredit, shareOverTakers, splitTaxInclusiveLine, spreadOverRows,
  storedLineGrossMinor, storedLineNetMinor,
} from "./tax-inclusive.ts";
import type { NetRow, StoredOrder } from "./tax-inclusive.ts";
import { forAll } from "./test-support.ts";
import type { Random } from "./test-support.ts";

const sum = (xs: readonly bigint[]) => xs.reduce((s, x) => s + x, 0n);
const abs = (x: bigint) => (x < 0n ? -x : x);
const RATES = [0n, 500n, 700n, 825n, 1000n, 1900n, 2000n, 2100n, 2700n];

/** The importer's split as it was at 5210083a (src/importer/writes.ts orderMoney), kept as the reference the shared helper must match. */
function importerSplit(q: bigint, priceMinor: bigint, discount: bigint, stated: bigint): NetRow[] {
  const net = priceMinor * q - stated;
  const unit = net / q;
  const above = net - unit * q;
  if (above === 0n) return [{ quantity: q, unitPriceMinor: unit, discountMinor: discount, taxMinor: stated }];
  const up = unit + 1n;
  const upTax = above * (priceMinor - up);
  const [upDiscount, restDiscount] = allocateByWeight(discount, [up * above, unit * (q - above)]);
  return [{ quantity: above, unitPriceMinor: up, discountMinor: upDiscount, taxMinor: upTax },
    { quantity: q - above, unitPriceMinor: unit, discountMinor: restDiscount, taxMinor: stated - upTax }];
}

/** A shown unit price, a quantity, a discount within the line and the provider-shaped tax inside the discounted gross. */
function inclusiveLine(r: Random) {
  const quantity = BigInt(r.int(1, 120));
  const unitGross = r.chance(0.1) ? r.big(0n, 3n) : r.size(7);
  const gross = unitGross * quantity;
  const discount = r.chance(0.4) ? 0n : r.big(0n, gross);
  const rate = r.pick(RATES);
  const tax = extractIncludedTax(gross - discount, rate).includedTaxMinor;
  return { quantity, unitGross, gross, discount, rate, tax };
}

function assertRowsAddUp(rows: NetRow[], line: { quantity: bigint; grossMinor: bigint; discountMinor: bigint; taxMinor: bigint }) {
  const net = line.grossMinor - line.taxMinor;
  assert.ok(rows.length === 1 || rows.length === 2);
  assert.equal(sum(rows.map((r) => r.quantity)), line.quantity, "quantities add up");
  assert.equal(sum(rows.map((r) => r.unitPriceMinor * r.quantity)), net, "the rows' units at their prices are the net");
  assert.equal(sum(rows.map((r) => r.discountMinor)), line.discountMinor, "discounts add up");
  assert.equal(sum(rows.map((r) => r.taxMinor)), line.taxMinor, "taxes add up");
  assert.equal(rows.length === 1, net % line.quantity === 0n, "two rows exactly when the net does not divide by the quantity");
  if (rows.length === 2) {
    assert.equal(rows[0].unitPriceMinor - rows[1].unitPriceMinor, 1n, "the remainder's units are one minor unit above the rest");
    assert.ok(rows.every((r) => r.quantity > 0n));
  }
  for (const r of rows) assert.ok(r.unitPriceMinor >= 0n && r.discountMinor >= 0n && r.taxMinor >= 0n, JSON.stringify(rows, (_, v) => `${v}`));
  assert.equal(sum(rows.map(storedLineGrossMinor)), line.grossMinor - line.discountMinor, "the rows rebuild the gross the shopper paid");
}

describe("extractIncludedTax", () => {
  test("known figures: 20% UK VAT, 19% German VAT, 10% GST, whole yen and three-decimal dinar", () => {
    assert.deepEqual(extractIncludedTax(12_000n, 2000n), { netMinor: 10_000n, includedTaxMinor: 2_000n });
    assert.deepEqual(extractIncludedTax(10_800n, 2000n), { netMinor: 9_000n, includedTaxMinor: 1_800n });
    assert.deepEqual(extractIncludedTax(2_497n, 1900n), { netMinor: 2_098n, includedTaxMinor: 399n });
    assert.deepEqual(extractIncludedTax(2_331n, 1000n), { netMinor: 2_119n, includedTaxMinor: 212n });
    assert.deepEqual(extractIncludedTax(2_805n, 1000n), { netMinor: 2_550n, includedTaxMinor: 255n });
    assert.deepEqual(extractIncludedTax(24_690n, 500n), { netMinor: 23_514n, includedTaxMinor: 1_176n });
    assert.deepEqual(extractIncludedTax(0n, 2000n), { netMinor: 0n, includedTaxMinor: 0n });
    assert.deepEqual(extractIncludedTax(999n, 0n), { netMinor: 999n, includedTaxMinor: 0n });
  });

  test("a ratio rate is the same as its basis points, and rounds half up", () => {
    assert.deepEqual(extractIncludedTax(10_800n, { numerator: 1n, denominator: 5n }), extractIncludedTax(10_800n, 2000n));
    assert.deepEqual(extractIncludedTax(5n, { numerator: 1n, denominator: 9n }), { netMinor: 4n, includedTaxMinor: 1n }, "0.5 of a minor unit goes to the tax");
    assert.deepEqual(extractIncludedTax(1n, { numerator: 3n, denominator: 1n }), { netMinor: 0n, includedTaxMinor: 1n });
  });

  test("refuses a negative gross and a negative or empty rate", () => {
    assert.throws(() => extractIncludedTax(-1n, 2000n), RangeError);
    assert.throws(() => extractIncludedTax(1n, -1n), RangeError);
    assert.throws(() => extractIncludedTax(1n, { numerator: 1n, denominator: 0n }), RangeError);
  });

  test("property: net + tax = gross, and the tax is within half a minor unit of the exact G * r / (10000 + r)", () => {
    forAll((r) => {
      const gross = r.size(15);
      const rate = r.chance(0.5) ? r.pick(RATES) : r.big(0n, 100_000n);
      const { netMinor, includedTaxMinor } = extractIncludedTax(gross, rate);
      assert.equal(netMinor + includedTaxMinor, gross);
      assert.ok(includedTaxMinor >= 0n && includedTaxMinor <= gross);
      const whole = 10_000n + rate;
      assert.ok(2n * abs(includedTaxMinor * whole - gross * rate) <= whole, `${gross} at ${rate}bp gave ${includedTaxMinor}`);
      const ratio = { numerator: r.big(0n, 50n), denominator: r.big(1n, 50n) };
      const byRatio = extractIncludedTax(gross, ratio).includedTaxMinor;
      const ratioWhole = ratio.denominator + ratio.numerator;
      assert.ok(2n * abs(byRatio * ratioWhole - gross * ratio.numerator) <= ratioWhole);
    }, 5000);
  });
});

describe("splitTaxInclusiveLine (OD-B4)", () => {
  test("the importer's example: 100 x 0.03 with 0.50 tax inside is 50 at 0.03 and 50 at 0.02", () => {
    assert.deepEqual(splitTaxInclusiveLine({ quantity: 100n, grossMinor: 300n, discountMinor: 0n, taxMinor: 50n }), [
      { quantity: 50n, unitPriceMinor: 3n, discountMinor: 0n, taxMinor: 0n },
      { quantity: 50n, unitPriceMinor: 2n, discountMinor: 0n, taxMinor: 50n },
    ]);
  });

  test("the ADR's worked example stores one row: 120.00 at 20% with 12.00 off is unit 102.00, discount 12.00, tax 18.00", () => {
    assert.deepEqual(splitTaxInclusiveLine({ quantity: 1n, grossMinor: 12_000n, discountMinor: 1_200n, taxMinor: 1_800n }), [
      { quantity: 1n, unitPriceMinor: 10_200n, discountMinor: 1_200n, taxMinor: 1_800n },
    ]);
  });

  test("7 x 3.33 AUD with 10% GST inside: two rows a minor unit apart, each row's gross its units at the shown price", () => {
    const rows = splitTaxInclusiveLine({ quantity: 7n, grossMinor: 2_331n, discountMinor: 0n, taxMinor: 212n });
    assert.deepEqual(rows, [
      { quantity: 5n, unitPriceMinor: 303n, discountMinor: 0n, taxMinor: 150n },
      { quantity: 2n, unitPriceMinor: 302n, discountMinor: 0n, taxMinor: 62n },
    ]);
    for (const r of rows) assert.equal(r.unitPriceMinor * r.quantity + r.taxMinor, 333n * r.quantity);
  });

  test("refuses a quantity below 1, a negative amount and a tax outside the gross", () => {
    assert.throws(() => splitTaxInclusiveLine({ quantity: 0n, grossMinor: 0n, discountMinor: 0n, taxMinor: 0n }), RangeError);
    assert.throws(() => splitTaxInclusiveLine({ quantity: 1n, grossMinor: -1n, discountMinor: 0n, taxMinor: 0n }), RangeError);
    assert.throws(() => splitTaxInclusiveLine({ quantity: 1n, grossMinor: 1n, discountMinor: -1n, taxMinor: 0n }), RangeError);
    assert.throws(() => splitTaxInclusiveLine({ quantity: 1n, grossMinor: 1n, discountMinor: 0n, taxMinor: 2n }), RangeError);
    assert.throws(() => splitTaxInclusiveLine({ quantity: 1n, grossMinor: 1n, discountMinor: 0n, taxMinor: -1n }), RangeError);
  });

  test("property: random inclusive lines split with no leak, rows a minor unit apart, and each row's gross its share at the shown price", () => {
    let split = 0;
    forAll((r) => {
      const l = inclusiveLine(r);
      const line = { quantity: l.quantity, grossMinor: l.gross, discountMinor: l.discount, taxMinor: l.tax };
      const rows = splitTaxInclusiveLine(line);
      assertRowsAddUp(rows, line);
      for (const row of rows) assert.equal(row.unitPriceMinor * row.quantity + row.taxMinor, l.unitGross * row.quantity, "a row's net and tax are its units at the shown price");
      if (rows.length === 2) split++;
    }, 20_000);
    assert.ok(split > 5_000, `only ${split} lines split into two rows`);
  });

  test("property: a gross that does not divide by the quantity still splits with no leak and no negative row", () => {
    forAll((r) => {
      const quantity = BigInt(r.int(1, 50));
      const grossMinor = r.size(8);
      const taxMinor = r.chance(0.2) ? r.big(0n, grossMinor) : extractIncludedTax(grossMinor, r.pick(RATES)).includedTaxMinor;
      const line = { quantity, grossMinor, discountMinor: r.big(0n, grossMinor), taxMinor };
      assertRowsAddUp(splitTaxInclusiveLine(line), line);
    }, 20_000);
  });

  test("property: the shared split gives the importer's rows exactly", () => {
    forAll((r) => {
      const l = inclusiveLine(r);
      const stated = r.chance(0.3) ? r.big(0n, l.gross) : l.tax;
      const discount = r.chance(0.5) ? l.discount : r.size(6);
      assert.deepEqual(splitTaxInclusiveLine({ quantity: l.quantity, grossMinor: l.gross, discountMinor: discount, taxMinor: stated }),
        importerSplit(l.quantity, l.unitGross, discount, stated));
    }, 20_000);
  });
});

describe("spreads over split rows", () => {
  test("allocateByWeight: largest remainder, lower index on a tie, zeros for a zero total or zero weights, and allocate's answer otherwise", () => {
    assert.deepEqual(allocateByWeight(201n, [1n, 1n]), [101n, 100n]);
    assert.deepEqual(allocateByWeight(5n, [0n, 0n]), [0n, 0n]);
    assert.deepEqual(allocateByWeight(0n, [3n, 1n]), [0n, 0n]);
    forAll((r) => {
      const weights = Array.from({ length: r.int(1, 6) }, () => (r.chance(0.2) ? 0n : r.size(6)));
      const total = r.size(9);
      const parts = allocateByWeight(total, weights);
      if (sum(weights) === 0n) return assert.ok(parts.every((p) => p === 0n));
      assert.equal(sum(parts), total);
      assert.deepEqual(parts, allocate(money(total, "EUR"), weights));
    });
  });

  test("spreadOverRows: each step's shares add up to what it names, and the whole line ends on the rows' weights", () => {
    forAll((r) => {
      const weights = r.chance(0.2) ? [r.size(6)] : [r.size(6), r.size(6)];
      const whole = sum(weights);
      let named = 0n;
      const given = weights.map(() => 0n);
      while (named < whole) {
        const next = named + r.big(1n, whole - named);
        const shares = spreadOverRows(named, next, weights);
        assert.equal(sum(shares), next - named);
        shares.forEach((s, i) => { given[i] += s; });
        named = next;
      }
      if (whole > 0n) assert.deepEqual(given, weights);
    });
  });

  test("shareOverTakers: one taker takes all; two share all of it, and neither passes its room while the other has some", () => {
    assert.deepEqual(shareOverTakers(500n, [{ units: 1n, quantity: 2n, cap: 900n, room: 900n }]), [500n]);
    forAll((r) => {
      const row = () => { const quantity = BigInt(r.int(1, 20)); const cap = r.size(6); return { units: r.big(1n, quantity), quantity, cap, room: r.big(0n, cap) }; };
      const takers = [row(), row()];
      const add = r.big(0n, takers[0].room + takers[1].room);
      const [x, y] = shareOverTakers(add, takers);
      assert.equal(x + y, add);
      assert.ok(x >= 0n && y >= 0n);
      assert.ok(x <= takers[0].room || y >= takers[1].room, "the first row passes its room only when the second is full");
      assert.ok(y <= takers[1].room || x >= takers[0].room, "the second row passes its room only when the first is full");
    });
  });
});

describe("Stored-Net Rebuild Rule (section 2.2)", () => {
  const order: StoredOrder = {
    taxesIncluded: true,
    lines: [
      { quantity: 1, unitPriceMinor: 10_200n, discountMinor: 1_200n, taxMinor: 1_800n },
      { quantity: 5n, unitPriceMinor: 303n, discountMinor: 0n, taxMinor: 150n },
      { quantity: 2n, unitPriceMinor: 302n, discountMinor: 0n, taxMinor: 62n },
    ],
    shippingMinor: 417n,
    shippingTaxMinor: 83n,
  };

  test("(a) a tax-included order is rebuilt gross with inclusive: true; an exclusive one sends its net with inclusive: false, as before", () => {
    assert.deepEqual(rebuildForInclusiveQuote(order), { inclusive: true, lineAmountsMinor: [10_800n, 1_665n, 666n], shippingMinor: 500n });
    assert.deepEqual(rebuildForInclusiveQuote({ ...order, taxesIncluded: false }), { inclusive: false, lineAmountsMinor: [9_000n, 1_515n, 604n], shippingMinor: 417n });
  });

  test("(b) a credit states net and tax apart with inclusive: false, even for a tax-included sale", () => {
    assert.deepEqual(rebuildForNetCredit(order), {
      inclusive: false,
      lines: [{ netMinor: 9_000n, taxMinor: 1_800n }, { netMinor: 1_515n, taxMinor: 150n }, { netMinor: 604n, taxMinor: 62n }],
      shipping: { netMinor: 417n, taxMinor: 83n },
    });
  });

  test("property: placed inclusive orders rebuild to their total under (a) and under (b), whatever the split", () => {
    forAll((r) => {
      const sources = Array.from({ length: r.int(1, 5) }, () => inclusiveLine(r));
      const lines = sources.flatMap((l) => splitTaxInclusiveLine({ quantity: l.quantity, grossMinor: l.gross, discountMinor: l.discount, taxMinor: l.tax }));
      const shippingGross = r.chance(0.3) ? 0n : r.size(5);
      const shipping = extractIncludedTax(shippingGross, r.pick(RATES));
      const stored: StoredOrder = { taxesIncluded: true, lines, shippingMinor: shipping.netMinor, shippingTaxMinor: shipping.includedTaxMinor };
      const subtotal = sum(lines.map((l) => l.unitPriceMinor * l.quantity));
      const discount = sum(lines.map((l) => l.discountMinor));
      const tax = sum(lines.map((l) => l.taxMinor)) + shipping.includedTaxMinor;
      const total = subtotal - discount + shipping.netMinor + tax;
      assert.equal(total, sum(sources.map((l) => l.gross - l.discount)) + shippingGross, "the stored order's total is the gross the shopper paid");

      const quote = rebuildForInclusiveQuote(stored);
      assert.equal(quote.inclusive, true);
      assert.equal(sum(quote.lineAmountsMinor) + quote.shippingMinor, total);
      assert.equal(quote.shippingMinor, shippingGross);
      const credit = rebuildForNetCredit(stored);
      assert.equal(sum(credit.lines.map((l) => l.netMinor + l.taxMinor)) + credit.shipping.netMinor + credit.shipping.taxMinor, total);
      assert.deepEqual(credit.lines.map((l) => l.netMinor), lines.map(storedLineNetMinor));
    }, 3000);
  });
});

describe("allocateIncludedTax", () => {
  test("an order-level included tax goes over the lines by their gross, never above a line's gross", () => {
    assert.deepEqual(allocateIncludedTax(money(1_000n, "GBP"), [6_000n, 3_000n, 1_000n]), [600n, 300n, 100n]);
    assert.throws(() => allocateIncludedTax(money(11n, "GBP"), [6n, 4n]), RangeError);
    forAll((r) => {
      const gross = Array.from({ length: r.int(1, 6) }, () => r.size(6));
      const tax = extractIncludedTax(sum(gross), r.pick(RATES)).includedTaxMinor;
      if (sum(gross) === 0n) return;
      const parts = allocateIncludedTax(money(tax, "EUR"), gross);
      assert.equal(sum(parts), tax);
      parts.forEach((p, i) => assert.ok(p >= 0n && p <= gross[i]));
    });
  });
});
