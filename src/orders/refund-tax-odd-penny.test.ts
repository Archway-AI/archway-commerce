// A1 (order #1030 of the live dev-store export): how a refund shares a line's tax over its units. The engine shares it cumulatively, half up
// (refund-calc.ts share), so the first units refunded take the odd penny. Shopify left it on the unit that stays in #1030 (refund tax 71.74 of
// 143.49). The repository holds no other recorded Shopify refund of this shape, so the rule is unchanged and pinned here as it is: an owner decision
// (REPORT.md, A1). Flipping it changes these numbers and nothing else.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { calculateRefundMath } from "./refund-calc.ts";

/** One taxed line of `units` at `unitMinor`, `tax` on the line, shipping 15.00 untaxed; `refunded` units already refunded, `quantity` refunded now. */
const lineTaxRefunded = (units: number, unitMinor: bigint, tax: bigint, refunded: number, quantity: number) => calculateRefundMath({
  currency: "USD", subtotalMinor: unitMinor * BigInt(units), discountMinor: 0n, shippingMinor: 1500n, taxMinor: tax, shippingTaxMinor: 0n,
  capturedMinor: unitMinor * BigInt(units) + 1500n + tax, refundedMinor: 0n, pendingRefundsMinor: 0n, alreadyRefundedShippingMinor: 0n,
  alreadyRefundedTaxMinor: 0n, alreadyRefundedLineSubtotalsMinor: 0n, sumOrderLinesTaxMinor: tax,
  lines: [{ lineItemId: "dawn", quantity, restockType: "CANCEL", locationId: null, restockable: true, placedQuantity: units, unitPriceMinor: unitMinor, discountMinor: 0n,
    taxMinor: tax, alreadyRefundedQty: refunded }],
}).lines[0].taxMinor;

describe("A1: a refund's share of a line's tax over its units (current rule, pinned for the owner's decision)", () => {
  test("#1030: 2 Dawn at 699.95, tax 143.49: the first unit refunded takes 71.75 (Shopify: 71.74), the unit left 71.74", () => {
    assert.deepEqual([lineTaxRefunded(2, 69995n, 14349n, 0, 1), lineTaxRefunded(2, 69995n, 14349n, 1, 1)], [7175n, 7174n]);
  });
  test("the mirror: 3 units, tax 215.23, two refunded take 143.49 (the remainder-stays rule: 143.48), the unit left 71.74", () => {
    assert.deepEqual([lineTaxRefunded(3, 69995n, 21523n, 0, 2), lineTaxRefunded(3, 69995n, 21523n, 2, 1)], [14349n, 7174n]);
  });
});
