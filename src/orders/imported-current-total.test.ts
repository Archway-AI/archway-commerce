import assert from "node:assert/strict";
import { test } from "node:test";
import { displayCurrentTotal } from "./edit.ts";

test("the imported current total still moves with later edits and attributed refunds", () => {
  const order = { source: "shopify" as const, totalMinor: 8167n, exchangePaidMinor: 0n, shopifyHistory: { currentTotalDeltaMinor: -2999 } };
  const refund = { id: "refund", status: "succeeded", shippingMinor: 399n, taxMinor: 100n };
  const lines = [{ refundId: refund.id, amountMinor: 1100n, subtotalMinor: 1000n, taxMinor: 100n }];
  const edits = [{ priceDifferenceMinor: 200n }];
  assert.equal(displayCurrentTotal(order, [], [], []), 5168n);
  assert.equal(displayCurrentTotal(order, edits, [refund], lines), 3869n);
  assert.equal(displayCurrentTotal(order, edits, [{ ...refund, status: "failed" }], lines), 5368n);
  assert.equal(displayCurrentTotal({ ...order, source: null }, [], [], []), 8167n);
});

test("an imported adjustment applies before the current total is floored at zero", () => {
  const order = { source: "shopify" as const, totalMinor: 500n, exchangePaidMinor: 0n, shopifyHistory: { currentTotalDeltaMinor: 120 } };
  const refund = { id: "refund", status: "succeeded", shippingMinor: 500n, taxMinor: 100n };
  assert.equal(displayCurrentTotal(order, [], [refund], []), 20n);
  assert.equal(displayCurrentTotal(order, [{ priceDifferenceMinor: -30n }], [refund], []), 0n);
});
