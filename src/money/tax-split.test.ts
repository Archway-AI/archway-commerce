import assert from "node:assert/strict";
import { test } from "node:test";
import { assessTaxSplit, taxSplitVerified } from "./tax-split.ts";

const ship = (netMinor: bigint, taxMinor: bigint | null) => ({ netMinor, taxMinor });

test("no tax: verified", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 0n, lines: [{ netMinor: 1000n, taxMinor: 0n }], shipping: ship(500n, 0n) }), true);
  assert.deepEqual(
    assessTaxSplit({ orderTaxMinor: 0n, lines: [{ netMinor: 1000n, taxMinor: 0n }], shipping: ship(500n, 0n) }),
    { verified: true, status: "verified", reason: "no_tax" },
  );
});

test("one rate on every line and on shipping: verified, rounding included", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 130n + 65n + 65n, lines: [{ netMinor: 1000n, taxMinor: 130n }, { netMinor: 500n, taxMinor: 65n }], shipping: ship(500n, 65n) }), true);
  assert.equal(taxSplitVerified({ orderTaxMinor: 69n, lines: [{ netMinor: 201n, taxMinor: 26n }, { netMinor: 333n, taxMinor: 43n }], shipping: ship(0n, 0n) }), true);
});

test("two positive rates: estimated / not verified", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 150n, lines: [{ netMinor: 1000n, taxMinor: 100n }, { netMinor: 1000n, taxMinor: 50n }], shipping: ship(0n, 0n) }), false);
  assert.deepEqual(
    assessTaxSplit({ orderTaxMinor: 150n, lines: [{ netMinor: 1000n, taxMinor: 100n }, { netMinor: 1000n, taxMinor: 50n }], shipping: ship(0n, 0n) }),
    { verified: false, status: "estimated", reason: "mixed_tax_rates" },
  );
});

test("taxable $80 ($8 tax) + exempt $20 ($0 tax) is classified as estimated, never falsely verified", () => {
  const mixed = {
    orderTaxMinor: 800n,
    lines: [{ netMinor: 8000n, taxMinor: 800n }, { netMinor: 2000n, taxMinor: 0n }],
    shipping: ship(0n, 0n),
  };
  assert.equal(taxSplitVerified(mixed), false);
  assert.deepEqual(assessTaxSplit(mixed), {
    verified: false,
    status: "estimated",
    reason: "mixed_taxable_and_exempt",
  });
});

test("tiny exempt line alongside a taxed line is still classified as estimated", () => {
  const tinyExempt = {
    orderTaxMinor: 100n,
    lines: [{ netMinor: 1000n, taxMinor: 100n }, { netMinor: 2n, taxMinor: 0n }],
    shipping: ship(0n, 0n),
  };
  assert.equal(taxSplitVerified(tinyExempt), false);
  assert.deepEqual(assessTaxSplit(tinyExempt), {
    verified: false,
    status: "estimated",
    reason: "mixed_taxable_and_exempt",
  });
});

test("shipping at another rate or untaxed shipping beside taxed lines: estimated / not verified", () => {
  assert.deepEqual(
    assessTaxSplit({ orderTaxMinor: 155n, lines: [{ netMinor: 1000n, taxMinor: 130n }], shipping: ship(500n, 25n) }),
    { verified: false, status: "estimated", reason: "mixed_tax_rates" },
  );
  assert.deepEqual(
    assessTaxSplit({ orderTaxMinor: 130n, lines: [{ netMinor: 1000n, taxMinor: 130n }], shipping: ship(500n, 0n) }),
    { verified: false, status: "estimated", reason: "mixed_taxable_and_exempt" },
  );
  assert.deepEqual(
    assessTaxSplit({ orderTaxMinor: 130n, lines: [{ netMinor: 1000n, taxMinor: 130n }], shipping: ship(500n, null) }),
    { verified: false, status: "estimated", reason: "unattributed_tax" },
  );
});

test("mixed taxable and exempt order backed by verified provider per-line reversals is verified only when fully attributed", () => {
  const verifiedMixed = {
    orderTaxMinor: 800n,
    lines: [{ netMinor: 8000n, taxMinor: 800n }, { netMinor: 2000n, taxMinor: 0n }],
    shipping: ship(0n, 0n),
    providerPerLineReversals: true,
  };
  assert.equal(taxSplitVerified(verifiedMixed), true);
  assert.deepEqual(assessTaxSplit(verifiedMixed), {
    verified: true,
    status: "verified",
    reason: "provider_per_line_reversals",
  });

  const unattributed = { ...verifiedMixed, orderTaxMinor: 850n };
  assert.equal(taxSplitVerified(unattributed), false);
  assert.deepEqual(assessTaxSplit(unattributed), {
    verified: false,
    status: "estimated",
    reason: "unattributed_tax",
  });
});

test("tax that no line carries (an order with only the aggregate): not verified", () => {
  assert.deepEqual(
    assessTaxSplit({ orderTaxMinor: 130n, lines: [{ netMinor: 1000n, taxMinor: 0n }], shipping: ship(0n, null) }),
    { verified: false, status: "estimated", reason: "unattributed_tax" },
  );
});

test("unknown shipping tax with $0 shipping and every cent on the lines: verified when the lines agree", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 195n, lines: [{ netMinor: 1000n, taxMinor: 130n }, { netMinor: 500n, taxMinor: 65n }], shipping: ship(0n, null) }), true);
});

test("a line with no price is left out", () => {
  assert.equal(taxSplitVerified({ orderTaxMinor: 130n, lines: [{ netMinor: 1000n, taxMinor: 130n }, { netMinor: 0n, taxMinor: 0n }], shipping: ship(0n, 0n) }), true);
});
